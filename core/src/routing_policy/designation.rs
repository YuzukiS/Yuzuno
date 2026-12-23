//! One dispatch's designated routing candidate (R-112 M9; docs/executor-routing.md,
//! "A designated candidate"): the executor of one dispatch is given one candidate of
//! the Workspace's routing policy, one model, in one of two modes:
//!
//! - `preferred`: that candidate if it can be given now; else routing as it chooses
//!   without one, its record saying where the executor went and why;
//! - `required`: that candidate or none. A dispatch it can't be given now is refused
//!   with why, and an executor queued for it that can't be given it any more stops
//!   (its start is refused, so Core's rebuild tries it once more, then blocks the
//!   task): never another candidate, never a wait without end.
//!
//! The user names one in their own dispatch. A lead names one only as the user
//! approved it on Home, once per dispatch: the lead's Ask with `ask.designation`
//! (checked as it is written, `check_proposal`) names the task, the candidate with
//! its harness and model at the policy's version, the mode, why and until when; the
//! user's reply choosing `approve` on that very version is the approval, which Core
//! reads itself from the Ask's row. Nothing else approves one: not a message, a
//! comment, a reply's words or an Agent. The dispatch checks it all again in its own
//! transaction and uses it there (`routing_designation_uses`): it gives one executor
//! at most. A retry of that request replays its answer, any other request is
//! refused, and two at once are ordered by the write lock. Only the rebuild of the
//! executor it gave, which repeats that request, takes it again. A designation that
//! doesn't check (its approval missing, declined, for another task or candidate,
//! changed, expired or used, or its candidate changed or gone) refuses the dispatch
//! in either mode: falling back is only for a candidate that can't be given now.
//!
//! Where routing is off or a template is `fixed`, there is nothing to designate.
//! Permissions, quotas, machines and every other check of the candidate are the
//! evaluator's, as for any dispatch: a designation only narrows routing to one
//! candidate.
use super::Stored;
use crate::collaboration_store::TaskActor;
use anyhow::{bail, ensure, Context, Result};
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

pub(crate) const MODES: [&str; 2] = ["preferred", "required"];
/// The ids of a proposal's two replies: only `approve` approves it.
pub(crate) const APPROVE: &str = "approve";
pub(crate) const DECLINE: &str = "decline";
/// How long a proposal may be approved and used for at most, from when it is written.
pub(crate) const MAX_HOURS: i64 = 72;

/// Runs on every open, with the collaboration tables. One row per approved
/// proposal used, keyed by the Ask's version: a second use finds it.
pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS routing_designation_uses(
            project_id TEXT NOT NULL, ask_key TEXT NOT NULL, ask_version INTEGER NOT NULL,
            task_id TEXT NOT NULL, candidate_id TEXT NOT NULL, mode TEXT NOT NULL,
            -- The dispatch that used it: its dispatcher (agent:<id>) and request.
            actor TEXT NOT NULL, request_id TEXT NOT NULL, used_at TEXT NOT NULL,
            PRIMARY KEY(project_id, ask_key, ask_version));",
    )?;
    Ok(())
}

/// What a dispatch's `executor.designation` names.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Named {
    pub candidate: String,
    pub mode: String,
    /// The lead's Ask the user approved: a lead's dispatch names it, the user's doesn't.
    pub ask_key: Option<String>,
}

/// `executor.designation`, as a dispatch names it: None for none.
pub(crate) fn named(executor: &Value) -> Result<Option<Named>> {
    let designation = match executor.get("designation") {
        None | Some(Value::Null) => return Ok(None),
        Some(designation) => designation,
    };
    let shape = "invalid_input: executor.designation is {candidateId, mode: preferred or required, askKey?}: askKey names the \
        lead's Ask the user approved, and the user's own dispatch gives none";
    let Some(object) = designation.as_object() else { bail!("{shape}") };
    if let Some(field) = object.keys().find(|k| !matches!(k.as_str(), "candidateId" | "mode" | "askKey")) {
        bail!("{shape}; {field} is none of these");
    }
    let candidate = object.get("candidateId").and_then(Value::as_str).map(str::trim).filter(|c| !c.is_empty() && c.len() <= 64);
    let mode = object.get("mode").and_then(Value::as_str).filter(|m| MODES.contains(m));
    let ask_key = match object.get("askKey") {
        None | Some(Value::Null) => None,
        Some(Value::String(key)) if !key.trim().is_empty() && key.len() <= 97 => Some(key.trim().to_owned()),
        Some(_) => bail!("{shape}; askKey is the Ask's key, such as yn-3/model"),
    };
    let (Some(candidate), Some(mode)) = (candidate, mode) else { bail!("{shape}") };
    Ok(Some(Named { candidate: candidate.to_owned(), mode: mode.to_owned(), ask_key }))
}

/// A designation a dispatch gives its executor, checked: what its route keeps.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Designation {
    pub candidate: String,
    pub harness: String,
    pub model: Option<String>,
    pub mode: String,
    /// `user`: the user's own; `lead`: a lead's, as the user approved it.
    pub by: String,
    /// A lead's: the Ask and its approval, as Core read them.
    pub approval: Option<Value>,
}

impl Designation {
    pub(crate) fn required(&self) -> bool {
        self.mode == "required"
    }

    /// As a route record keeps it, under `designation`, with `outcome` (designated,
    /// fellBack or stopped) once routing has read it.
    pub(crate) fn record(&self) -> Value {
        json!({"candidate": self.candidate, "harness": self.harness, "model": self.model, "mode": self.mode, "by": self.by,
            "approval": self.approval})
    }

    /// The one a route record keeps, if any.
    pub(crate) fn of(route: &Value) -> Option<Designation> {
        let d = &route["designation"];
        Some(Designation {
            candidate: d["candidate"].as_str()?.to_owned(),
            harness: d["harness"].as_str()?.to_owned(),
            model: d["model"].as_str().map(str::to_owned),
            mode: d["mode"].as_str().filter(|m| MODES.contains(m))?.to_owned(),
            by: d["by"].as_str()?.to_owned(),
            approval: Some(d["approval"].clone()).filter(|a| !a.is_null()),
        })
    }

    /// Whether `policy` still has its candidate as it was given: the same id, harness and model.
    pub(crate) fn unchanged_in(&self, policy: &Value) -> bool {
        candidate(policy, &self.candidate).is_some_and(|c| identity(c) == (self.harness.clone(), self.model.clone()))
    }
}

fn candidate<'a>(policy: &'a Value, id: &str) -> Option<&'a Value> {
    policy["candidates"].as_array().into_iter().flatten().find(|c| c["id"] == id)
}

/// A candidate's harness and model, as a designation names them (no model: its harness's own).
fn identity(candidate: &Value) -> (String, Option<String>) {
    (candidate["harness"].as_str().unwrap_or_default().to_owned(),
        candidate["model"].as_str().filter(|m| !m.is_empty()).map(str::to_owned))
}

/// `policy` with `id` its only candidate: what routing evaluates first for a designation.
pub(crate) fn only(policy: &Value, id: &str) -> Value {
    let mut only = policy.clone();
    only["candidates"] = json!(candidate(policy, id).into_iter().cloned().collect::<Vec<_>>());
    only
}

/// Why an evaluation of `only(policy, id)` gave nothing, in a sentence: its row's state and reasons.
pub(crate) fn why_not(record: &Value) -> String {
    let row = &record["candidates"][0];
    let reasons: Vec<&str> = row["reasons"].as_array().into_iter().flatten().filter_map(|r| r["message"].as_str()).collect();
    match (row["state"].as_str(), reasons.is_empty()) {
        (Some("off"), _) => "it is turned off".into(),
        (Some(state), true) => format!("it is {state}"),
        (_, false) => reasons.join("; "),
        (None, true) => "it is not in the routing policy".into(),
    }
}

fn time(at: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(at).ok().map(|t| t.with_timezone(&Utc))
}

/// What the Ask a designation names holds, as its live row has it.
struct Asked {
    version: i64,
    owner: String,
    data: Value,
    state: Option<String>,
    replied_at: Option<String>,
    snapshot: Option<Value>,
    updated_at: String,
}

/// The designation a dispatch by `author` (`actor`, as receipts key it) of `task` (in
/// `project`) under `request_id` gives its executor, in the dispatch's transaction `tx`:
/// checked against `stored`, the policy as that transaction reads it, and a lead's used
/// there. Each refusal says why; the transaction rolls back with it, using nothing.
#[allow(clippy::too_many_arguments)]
pub(crate) fn take(tx: &Connection, author: &TaskActor, actor: &str, request_id: &str, task: &str, project: Option<&str>,
    named: &Named, stored: &Stored) -> Result<Designation> {
    let Some(found) = candidate(&stored.policy, &named.candidate) else {
        bail!("designation_candidate_unknown: the routing policy has no candidate {}; Settings → Routing lists them", named.candidate);
    };
    ensure!(found["enabled"] == true, "designation_candidate_off: the routing candidate {} is turned off, so it can be designated for no executor", named.candidate);
    let (harness, model) = identity(found);
    if author.kind != "agent" {
        ensure!(named.ask_key.is_none(), "invalid_input: executor.designation.askKey names a lead's Ask the user approved; your own dispatch needs none");
        return Ok(Designation { candidate: named.candidate.clone(), harness, model, mode: named.mode.clone(), by: "user".into(), approval: None });
    }
    // The rebuild of the executor a designation gave repeats that dispatch's request: it takes the designation
    // that dispatch used (executor_start.rs), never one used by another, and the Ask may be resolved by now.
    // Only while Core rebuilds that executor, for that dispatcher and that task.
    if let Some(from) = request_id.strip_prefix("rebuild:") {
        if let Some(given) = rebuilding(tx, from, actor, task)? {
            ensure!(given.candidate == named.candidate && given.mode == named.mode
                && given.approval.as_ref().map(|a| &a["askKey"]) == named.ask_key.as_ref().map(|k| json!(k)).as_ref(),
                "designation_mismatch: this rebuild names another designation than the dispatch it repeats");
            return Ok(given);
        }
    }
    let Some(key) = &named.ask_key else {
        bail!("designation_ask_required: a lead designates a candidate only as the user approved it: put an Ask with ask.designation \
            under the task's card, and once the user chose approve on Home, dispatch with executor.designation.askKey naming it \
            (brief_guide ask). 负责人只能按用户在 Home 上批准的提议指定候选");
    };
    let project = project.context("designation_ask_missing: the task is in no Project, so no Project's Home holds an approval for it")?;
    let asked: Option<Asked> = tx.query_row(
        "SELECT version,owner_id,data,ask_state,replied_at,reply_snapshot,updated_at FROM project_brief_sections
         WHERE project_id=?1 AND key=?2 AND live=1 AND kind='ask'",
        params![project, key],
        |r| Ok(Asked { version: r.get(0)?, owner: r.get(1)?, data: serde_json::from_str(&r.get::<_, String>(2)?).unwrap_or(Value::Null),
            state: r.get(3)?, replied_at: r.get(4)?,
            snapshot: r.get::<_, Option<String>>(5)?.and_then(|raw| serde_json::from_str(&raw).ok()), updated_at: r.get(6)? }),
    ).optional()?;
    let proposal = asked.as_ref().map(|a| &a.data["ask"]["designation"]).filter(|d| d.is_object());
    let (Some(asked), Some(proposal)) = (asked.as_ref(), proposal) else {
        bail!("designation_ask_missing: the task's Project has no live Ask {key} with ask.designation");
    };
    ensure!(asked.owner == author.id, "designation_not_yours: the Ask {key} is another's: only the lead that proposed it dispatches with its approval");
    let named_task = proposal["taskId"].as_str().and_then(|t| crate::collaboration_store::find_task_key(tx, t.trim()).ok().flatten());
    ensure!(named_task.is_some_and(|(id, _)| id == task), "designation_other_task: the Ask {key} proposes the designation for another task");
    ensure!(proposal["candidateId"] == named.candidate.as_str() && proposal["mode"] == named.mode.as_str(),
        "designation_mismatch: the Ask {key} proposes candidate {} as {}, and this dispatch names {} as {}",
        proposal["candidateId"].as_str().unwrap_or_default(), proposal["mode"].as_str().unwrap_or_default(), named.candidate, named.mode);
    let choice = asked.snapshot.as_ref().and_then(|s| s["choice"]["id"].as_str());
    match (asked.state.as_deref(), choice) {
        (Some("replied"), Some(APPROVE)) => {}
        (Some("replied"), Some(DECLINE)) => bail!("designation_declined: the user declined the Ask {key}"),
        (Some("replied"), _) => bail!("designation_not_approved: the user answered the Ask {key} without choosing approve: only that choice approves it, not their words"),
        (Some("resolved"), _) => bail!("designation_not_approved: the Ask {key} is resolved; an approval is used by its dispatch before the Ask is resolved. Ask again"),
        _ => bail!("designation_not_approved: the user has not answered the Ask {key}"),
    }
    let (replied, written) = (asked.replied_at.as_deref().and_then(time), time(&asked.updated_at));
    // A version written after the reply (an edit keeps the reply) was never answered.
    ensure!(matches!((replied, written), (Some(r), Some(w)) if r > w),
        "designation_ask_changed: the Ask {key} changed after the user answered it; ask again");
    let expires = proposal["expiresAt"].as_str().and_then(time);
    ensure!(matches!((expires, replied), (Some(e), Some(r)) if Utc::now() < e && r < e),
        "designation_expired: the approval of the Ask {key} expired at {}; ask again", proposal["expiresAt"].as_str().unwrap_or("its expiresAt"));
    ensure!(proposal["policyVersion"] == stored.version,
        "designation_policy_changed: the routing policy changed after the Ask {key} was written (version {} then, {} now); ask again",
        proposal["policyVersion"], stored.version);
    ensure!(proposal["harness"] == harness.as_str() && proposal["model"].as_str().filter(|m| !m.is_empty()) == model.as_deref(),
        "designation_candidate_changed: the candidate {} is not what the Ask {key} proposed; ask again", named.candidate);
    let at = crate::model::now();
    let used = tx.execute(
        "INSERT INTO routing_designation_uses(project_id,ask_key,ask_version,task_id,candidate_id,mode,actor,request_id,used_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9) ON CONFLICT DO NOTHING",
        params![project, key, asked.version, task, named.candidate, named.mode, actor, request_id, at],
    )?;
    if used == 0 {
        let by: String = tx.query_row(
            "SELECT used_at FROM routing_designation_uses WHERE project_id=?1 AND ask_key=?2 AND ask_version=?3",
            params![project, key, asked.version], |r| r.get(0))?;
        bail!("designation_used: the approval of the Ask {key} was used by a dispatch at {by}: one approval gives one executor. Ask again");
    }
    let approval = json!({"askKey": key, "askVersion": asked.version, "repliedAt": asked.replied_at, "expiresAt": proposal["expiresAt"],
        "policyVersion": stored.version, "proposedBy": asked.owner, "reason": proposal["reason"], "usedAt": at});
    Ok(Designation { candidate: named.candidate.clone(), harness, model, mode: named.mode.clone(), by: "lead".into(), approval: Some(approval) })
}

/// The designation the dispatch of `from` used, when Core is rebuilding that executor of `task` for `actor` now.
fn rebuilding(tx: &Connection, from: &str, actor: &str, task: &str) -> Result<Option<Designation>> {
    let pending: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM executor_rebuilds WHERE from_agent=?1 AND actor=?2 AND task_id=?3 AND state='pending')",
        params![from, actor, task], |r| r.get(0))?;
    if !pending {
        return Ok(None);
    }
    let route: Option<Option<String>> = tx.query_row("SELECT route_json FROM executor_dispatches WHERE agent_id=?1 AND actor=?2",
        params![from, actor], |r| r.get(0)).optional()?;
    Ok(route.flatten().and_then(|raw| serde_json::from_str::<Value>(&raw).ok()).as_ref().and_then(Designation::of))
}

/// The words a question says a mode with, in English or Chinese.
fn mode_words(mode: &str) -> [&'static str; 2] {
    if mode == "required" { ["required", "必须"] } else { ["preferred", "优先"] }
}

/// What is wrong with a lead's Ask `ask` (with its `designation`) in `project` now, against
/// the routing policy as `db` has it: its problem's code, the field of `ask.designation` it
/// is at (`question`: the ask's own), and why. None when nothing is.
pub(crate) fn check_proposal(db: &Connection, project: &str, ask: &Value, now: DateTime<Utc>) -> Result<Option<(&'static str, &'static str, String)>> {
    let proposal = &ask["designation"];
    let task = proposal["taskId"].as_str().unwrap_or_default().trim();
    let in_project = match crate::collaboration_store::find_task_key(db, task).ok().flatten() {
        Some((id, _)) => db.query_row("SELECT EXISTS(SELECT 1 FROM project_tasks WHERE task_id=?1 AND project_id=?2)", params![id, project], |r| r.get(0))?,
        None => false,
    };
    if !in_project {
        return Ok(Some(("designation_task_unknown", "taskId", format!("This Project has no task {task}. Name the task whose executor it is for."))));
    }
    let stored = super::stored_in(db)?;
    if stored.policy["enabled"] != true {
        return Ok(Some(("designation_routing_off", "candidateId", "Routing is off, so there is nothing to designate: routing gives no candidate to any executor now.".into())));
    }
    let id = proposal["candidateId"].as_str().unwrap_or_default();
    let Some(found) = candidate(&stored.policy, id).filter(|c| c["enabled"] == true) else {
        return Ok(Some(("designation_candidate_unknown", "candidateId", format!("The routing policy has no enabled candidate {id}."))));
    };
    if proposal["policyVersion"] != stored.version {
        return Ok(Some(("designation_policy_changed", "policyVersion", format!("The routing policy is at version {} now: name its candidate as it is in that version.", stored.version))));
    }
    let (harness, model) = identity(found);
    if proposal["harness"] != harness.as_str() || proposal["model"].as_str().filter(|m| !m.is_empty()) != model.as_deref() {
        let named = match &model { Some(model) => format!("harness {harness} and model {model}"), None => format!("harness {harness} and no model") };
        return Ok(Some(("designation_candidate_changed", "model", format!("The candidate {id} has {named}: the Ask names what the user would approve."))));
    }
    let expires = proposal["expiresAt"].as_str().and_then(time);
    if !expires.is_some_and(|e| e > now && e <= now + chrono::Duration::hours(MAX_HOURS)) {
        return Ok(Some(("designation_expiry", "expiresAt", format!("expiresAt is a time after now and at most {MAX_HOURS} hours from now."))));
    }
    // The user approves what the question says: it names the model (or, with none, the harness) and the mode.
    let question = ask["question"].as_str().unwrap_or_default().to_lowercase();
    let shown = model.as_deref().unwrap_or(harness.as_str()).to_lowercase();
    let mode = proposal["mode"].as_str().unwrap_or_default();
    if !question.contains(&shown) || !mode_words(mode).iter().any(|word| question.contains(word)) {
        let [en, zh] = mode_words(mode);
        return Ok(Some(("designation_question", "question", format!(
            "The question is what the user approves: name the model {shown} and the mode ({en} or {zh}) in it, with what happens if the \
             candidate can't be given now."))));
    }
    Ok(None)
}

#[cfg(test)]
#[path = "designation_tests.rs"]
mod tests;
