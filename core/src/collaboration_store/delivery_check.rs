//! The delivery check (R-112 M6, YN-294): when a result is handed in on a
//! dispatch made from an executor template, Core compares what the task
//! shows with how that template delivers, as the dispatch froze it
//! (`deliveryMode`), and says a difference nobody explained in the result's
//! `deliveryCheck`, its receipt and its executor's Overview. It never
//! refuses, blocks or changes anything for it.
//!
//! - `none`: a PR linked to the task since the dispatch, or tracked files
//!   changed since then in its executor's folder on this Core's host, differ.
//! - `pr`: a result that ends the work (not `doing`) with no PR for the
//!   dispatch differs: none linked since it, and none of the task's open.
//! - `direct-commit` is not checked.
//!
//! What was there when the dispatch was made is not its doing: the task's
//! PRs then, and the tracked files its folder had changed then, are kept
//! when it is made (`dispatch_baselines`), each file by a digest of its path
//! only. Evidence files (`results/` and `.tmp/` at the top of the checkout,
//! docs/workspace-cleanup.md) never count. Its executor's folder is read by
//! the runtime (crate::delivery_check), outside the write, within a time and
//! size limit; the check names no file or folder. A part not read is
//! unknown, never a match. A difference the result explains (`deliveryNote`:
//! the user deferred the PR, or another reason) is explained, not shown as a
//! notice.
use super::{dispatch_materials, result_dispatch::TaskDispatch, SharedTask};
use crate::model::now;
use anyhow::{ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashSet;

pub(super) const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS dispatch_baselines(
    dispatch_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, agent_id TEXT NOT NULL,
    data TEXT NOT NULL, created_at TEXT NOT NULL);";

/// A deliveryNote's reason, at most this many bytes.
const NOTE_BYTES: usize = 600;
/// Its kinds: the user deferred the PR, or another reason.
const NOTE_KINDS: [&str; 2] = ["deferred_pr", "exception"];

/// The template delivery a dispatch froze: its materials' template, else
/// the template its executor was made from (a later dispatch to the same
/// executor gives none). None: no template, so nothing to compare with.
pub(crate) fn delivery_mode(db: &Connection, task: &str, dispatch: &str, agent: &str) -> Result<Option<String>> {
    let given = dispatch_materials::read(db, task, dispatch).ok()
        .and_then(|m| m["template"]["deliveryMode"].as_str().map(str::to_owned));
    if given.is_some() {
        return Ok(given);
    }
    executor_mode(db, agent)
}

/// The delivery of the template `agent` was made from, if it is an executor.
pub(crate) fn executor_mode(db: &Connection, agent: &str) -> Result<Option<String>> {
    let kept: Option<String> = db.query_row(
        "SELECT template_json FROM executor_dispatches WHERE agent_id=?1 AND template_json IS NOT NULL ORDER BY rowid DESC LIMIT 1",
        [agent], |r| r.get(0)).optional()?;
    let Some(kept) = kept else { return Ok(None) };
    let template: Value = serde_json::from_str(&kept)?;
    // A template saved before delivery modes delivers by PR (YN-23).
    Ok(Some(template["deliveryMode"].as_str().unwrap_or("pr").to_owned()))
}

/// The PRs linked to `task`: (linkId, number, state as last read).
fn linked_pulls(db: &Connection, task: &str) -> Result<Vec<(String, i64, String)>> {
    let mut query = db.prepare(
        "SELECT o.id, o.number, COALESCE(json_extract(o.data,'$.snapshot.state'),'')
         FROM github_task_links l JOIN github_objects o ON o.id=l.object_id
         WHERE l.task_id=?1 AND o.kind='pull' ORDER BY o.number, o.id",
    )?;
    let rows = query.query_map([task], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// What a dispatch to an executor starts from, kept as it is made: the
/// task's PRs then and what the runtime read of its folder (`worktree`, from
/// `observed.dispatch` when it is this executor's). Nothing for a dispatch to
/// another Agent.
pub(super) fn record_baseline(db: &Connection, task: &SharedTask, dispatch: &TaskDispatch, observed: &Value) -> Result<()> {
    let agent = &dispatch.executor.id;
    if crate::agent_roles::kind(db, agent)? != crate::agent_roles::EXECUTOR {
        return Ok(());
    }
    let pulls: Vec<String> = linked_pulls(db, &task.id)?.into_iter().map(|(id, _, _)| id).collect();
    let seen = &observed["dispatch"];
    let worktree = if seen["agentId"].as_str() == Some(agent.as_str()) && seen["worktree"].is_object() {
        seen["worktree"].clone()
    } else {
        json!({"state":"unknown","reason":"not_read"})
    };
    db.execute(
        "INSERT OR IGNORE INTO dispatch_baselines(dispatch_id,task_id,agent_id,data,created_at) VALUES(?1,?2,?3,?4,?5)",
        params![dispatch.id, task.id, agent, json!({"pullRequests":pulls,"worktree":worktree}).to_string(), now()],
    )?;
    Ok(())
}

/// The baseline kept for `dispatch`, if any.
pub(crate) fn baseline(db: &Connection, dispatch: &str) -> Result<Option<Value>> {
    let raw: Option<String> = db.query_row("SELECT data FROM dispatch_baselines WHERE dispatch_id=?1", [dispatch], |r| r.get(0)).optional()?;
    raw.map(|raw| serde_json::from_str(&raw).map_err(Into::into)).transpose()
}

/// A result's deliveryNote, checked: {kind, text}.
pub(super) fn validate_note(note: Option<&Value>) -> Result<Option<Value>> {
    let Some(note) = note.filter(|n| !n.is_null()) else { return Ok(None) };
    let object = note.as_object().context("invalid_input: deliveryNote is an object {kind, text}")?;
    ensure!(object.keys().all(|k| k == "kind" || k == "text"), "invalid_input: deliveryNote has only kind and text");
    let kind = note["kind"].as_str().filter(|k| NOTE_KINDS.contains(k))
        .context("invalid_input: deliveryNote kind is deferred_pr (the user deferred the PR) or exception")?;
    let text = note["text"].as_str().map(str::trim).filter(|t| !t.is_empty())
        .context("invalid_input: deliveryNote text says why this delivery differs from its template's")?;
    ensure!(text.len() <= NOTE_BYTES, "invalid_input: deliveryNote text is at most {NOTE_BYTES} UTF-8 bytes");
    Ok(Some(json!({"kind":kind,"text":text})))
}

pub(crate) fn note_schema() -> Value {
    json!({"type":"object","properties":{"kind":{"type":"string","enum":NOTE_KINDS},
        "text":{"type":"string","description":format!("Why, at most {NOTE_BYTES} UTF-8 bytes.")}},"required":["kind","text"],"additionalProperties":false,
        "description":"Why this result's delivery differs from its dispatch template's on purpose: deferred_pr, the user deferred the PR; exception, another reason. Core then reports the difference as explained."})
}

/// The check of a result on `dispatch`, its status `status` and its note,
/// with what the runtime read of its executor's folder (`observed.result`,
/// used only when it is this dispatch's). None: the result is on no
/// template dispatch.
pub(super) fn check(db: &Connection, task: &SharedTask, dispatch: Option<&TaskDispatch>, status: &str, note: Option<&Value>,
    observed: &Value) -> Result<Option<Value>> {
    let Some(dispatch) = dispatch else { return Ok(None) };
    let agent = dispatch.executor.id.as_str();
    let Some(mode) = delivery_mode(db, &task.id, &dispatch.id, agent)? else { return Ok(None) };
    let mut out = json!({"deliveryMode":mode,"checkedAt":now()});
    if mode != "none" && mode != "pr" {
        out["state"] = json!("not_checked");
        return Ok(Some(out));
    }
    let pulls = linked_pulls(db, &task.id)?;
    let base = baseline(db, &dispatch.id)?;
    // The PRs linked since the dispatch; None when it kept no baseline (one
    // made before this check), so those of earlier work can't be told apart.
    let since: Option<Vec<&(String, i64, String)>> = base.as_ref().map(|b| {
        let before: HashSet<&str> = b["pullRequests"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
        pulls.iter().filter(|(id, _, _)| !before.contains(id.as_str())).collect()
    });
    let named = |pulls: &[&(String, i64, String)]| json!({"state":"linked","numbers":pulls.iter().map(|p| p.1).collect::<Vec<_>>(),
        "linkIds":pulls.iter().map(|p| p.0.as_str()).collect::<Vec<_>>()});
    let (mut differences, mut unknown): (Vec<&str>, bool) = (Vec::new(), false);
    if mode == "none" {
        out["pullRequests"] = match &since {
            Some(since) if !since.is_empty() => {
                differences.push("pr_linked");
                named(since)
            }
            Some(_) => json!({"state":"none"}),
            None if pulls.is_empty() => json!({"state":"none"}),
            None => {
                unknown = true;
                json!({"state":"unknown","reason":"no_baseline"})
            }
        };
        let seen = &observed["result"];
        let worktree = if seen["dispatchId"].as_str() == Some(dispatch.id.as_str()) && seen["agentId"].as_str() == Some(agent)
            && seen["worktree"].is_object() {
            seen["worktree"].clone()
        } else {
            json!({"state":"unknown","reason":"not_read"})
        };
        match worktree["state"].as_str() {
            Some("read") if worktree["changedFiles"].as_u64().unwrap_or(0) > 0 => differences.push("worktree_changed"),
            Some("read" | "not_checked") => {}
            _ => unknown = true,
        }
        out["worktree"] = worktree;
    } else {
        let open: Vec<&(String, i64, String)> = pulls.iter().filter(|p| matches!(p.2.as_str(), "open" | "draft")).collect();
        let mut its: Vec<&(String, i64, String)> = since.clone().unwrap_or_default();
        for pull in open {
            if !its.contains(&pull) {
                its.push(pull);
            }
        }
        out["pullRequests"] = if !its.is_empty() {
            named(&its)
        } else if status == "doing" {
            // An intermediate result: its PR may come later.
            json!({"state":"not_yet"})
        } else if since.is_none() && !pulls.is_empty() {
            unknown = true;
            json!({"state":"unknown","reason":"no_baseline"})
        } else {
            differences.push("no_pr");
            json!({"state":"none"})
        };
    }
    let state = match (differences.is_empty(), note.is_some(), unknown) {
        (false, true, _) => "explained",
        (false, false, _) => "differs",
        (true, _, true) => "unknown",
        (true, _, false) => "matches",
    };
    out["state"] = json!(state);
    out["differences"] = json!(differences);
    if let Some(note) = note {
        out["note"] = note.clone();
    }
    if state == "differs" {
        out["notice"] = json!(notice(&mode, &differences, &out));
    }
    Ok(Some(out))
}

/// The one line a difference nobody explained adds to the receipt and the
/// Overview: what differs, that nothing was refused, and what may follow.
fn notice(mode: &str, differences: &[&str], check: &Value) -> String {
    if mode == "pr" {
        return "This dispatch's template delivers a pull request (deliveryMode pr), but no PR is linked to the task for it. \
            Nothing was refused or changed. Link the PR with github_links, or say why there is none with deliveryNote \
            (for example, the user deferred it).".into();
    }
    let mut parts = Vec::new();
    if differences.contains(&"pr_linked") {
        let numbers: Vec<String> = check["pullRequests"]["numbers"].as_array().into_iter().flatten().map(|n| format!("#{n}")).collect();
        parts.push(format!("PR {} was linked to the task after it was dispatched", numbers.join(", ")));
    }
    if differences.contains(&"worktree_changed") {
        let n = check["worktree"]["changedFiles"].as_u64().unwrap_or(0);
        parts.push(format!("{n} tracked {} changed since then in the folder its executor works in, which others may share",
            if n == 1 { "file" } else { "files" }));
    }
    format!("This dispatch's template delivers no repository change (deliveryMode none), but {}. Nothing was refused or changed. \
        A lead may check whether a pr template fits this work; if the difference is meant, say why with deliveryNote.", parts.join(", and "))
}

/// Where the runtime reads a result's executor folder (crate::delivery_check):
/// the executor's own folder as Core made it, never a path the caller gave.
pub(crate) struct ResultTarget {
    pub dispatch_id: String,
    pub agent_id: String,
    /// None: it runs on another machine, whose folder Core does not read.
    pub folder: Option<String>,
    /// The baseline's folder read, if the dispatch kept one.
    pub baseline: Option<Value>,
}

/// The folder to read for a result `input` gives, when its dispatch's
/// template delivers no repository change; None otherwise, or when the input
/// names no dispatch of the task (the store then decides what it is).
pub(crate) fn result_target(store: &crate::store::Store, db: &Connection, input: &Value) -> Result<Option<ResultTarget>> {
    let (Some(task), Some(dispatch)) = (input["taskId"].as_str(), input["dispatchId"].as_str()) else { return Ok(None) };
    let Ok((task, _)) = super::task_key(db, task) else { return Ok(None) };
    let shared = super::load_task(db, &task)?;
    let Some(given) = shared.dispatch.as_ref().filter(|d| d.id == dispatch) else { return Ok(None) };
    let agent = given.executor.id.clone();
    if delivery_mode(db, &task, dispatch, &agent)?.as_deref() != Some("none") {
        return Ok(None);
    }
    let Some(brief) = store.brief_in(db, &agent)? else { return Ok(None) };
    let folder = brief.agent.remote.is_none().then(|| brief.agent.cwd.clone());
    Ok(Some(ResultTarget { dispatch_id: dispatch.to_owned(), agent_id: agent, folder, baseline: baseline(db, dispatch)? }))
}

/// The folder to read when `agent` is dispatched work: its own, when it is
/// an executor whose template delivers no repository change. Some(None): it
/// runs on another machine.
pub(crate) fn dispatch_target(store: &crate::store::Store, db: &Connection, agent: &str) -> Result<Option<Option<String>>> {
    if crate::agent_roles::kind(db, agent)? != crate::agent_roles::EXECUTOR || executor_mode(db, agent)?.as_deref() != Some("none") {
        return Ok(None);
    }
    let Some(brief) = store.brief_in(db, agent)? else { return Ok(None) };
    Ok(Some(brief.agent.remote.is_none().then(|| brief.agent.cwd.clone())))
}

#[cfg(test)]
#[path = "delivery_check_tests.rs"]
mod tests;
