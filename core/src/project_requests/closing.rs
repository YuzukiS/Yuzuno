//! A request that closes on its own (R-124 ②): what was delivered since the
//! user last accepted it needs nothing of theirs, so it is done without their
//! Confirm done, and Home shows it once, with the rest of what is done. Core
//! alone decides it, here, each time a request is read (never stored), from
//! what it records; the user's confirmation is never written for it
//! (`confirmed_at` stays theirs), and their next follow-up reopens it as any
//! follow-up does. Only two kinds of delivery need nothing of theirs:
//!
//! - an answer, with no card: each answer route since the user last accepted
//!   the request, and each follow-up since, answered as a question alone
//!   (project_route `answerOnly`, R-86 ③). A reply to a follow-up not so
//!   declared is the user's to accept, and stays so whatever comes after it;
//!   a request whose words went into a Turn that did work Core records (a
//!   template or handover save, a Job, a task write; settings.rs
//!   `worked_for`) asked for more than an answer, so an answer never closes
//!   it;
//! - a setting: the request's one card is a task set done by a result whose
//!   setting Core checked for this request (settings.rs: a card that went
//!   to that request alone then), its deliverables one answer, no pull
//!   request linked, and nothing changed its status since. A later save, of
//!   that template or another, never reopens it, nor another request joining
//!   the card: what was checked is the result's, for this request.
//!
//! Neither closes while its newest delivery suggests follow-ups (R-72): they
//! are the user's to pick beside Confirm done.
//!
//! Only deliveries from this Core on count (`AUTO_FROM`): a request settled
//! before waits for the user as it did. Whatever else holds a request from
//! the user (an Ask of its own, its words not with its front desk, a
//! follow-up waiting) holds it open here as well (acceptance.rs `hold`).
use super::{acceptance, progress, routes, settings, split, Request};
use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

/// The `workspace_meta` key of when this Workspace's Core first closed
/// requests on its own (R-124; project_requests.rs `migrate`): what came
/// before it waits for the user, as it did.
pub(super) const AUTO_FROM: &str = "requests.autoCloseFrom";

/// How a request closed on its own.
pub(crate) struct Closed {
    /// Its newest delivery (progress.rs `round`).
    pub at: Option<String>,
    /// `answer` or `setting`.
    pub kind: &'static str,
    /// The card's task whose setting closed it, by key.
    pub task: Option<String>,
    /// That setting, as little as says which (settings.rs): `{kind, version, template}`.
    pub setting: Option<Value>,
}

impl Closed {
    /// As a request's view and a receipt carry it (`autoClosed`).
    pub(crate) fn json(&self) -> Value {
        let mut shown = json!({"at":self.at,"kind":self.kind});
        if let (Some(task), Some(setting)) = (&self.task, &self.setting) {
            shown["task"] = json!(task);
            shown["setting"] = setting.clone();
        }
        shown
    }

    /// In a line, for a receipt.
    pub(super) fn said(&self) -> String {
        match &self.task {
            Some(task) => format!("{task} saved the setting it asked for, which Core read back"),
            None => "it was answered as a question alone".to_owned(),
        }
    }
}

/// Whether `request`, standing as `standing` says, closed on its own: it
/// would wait for the user's Confirm done (acceptance.rs `hold`), and what
/// was delivered since they last accepted it needs nothing of theirs
/// (`closable`). `ties` as `hold`'s.
pub(super) fn closed(db: &Connection, project: &str, request: &Request, standing: &progress::Standing,
    ties: &mut Option<Vec<(Option<String>, Option<i64>)>>) -> Result<Option<Closed>> {
    let Some(closed) = closable(db, request, standing)? else { return Ok(None) };
    if acceptance::hold(db, project, request, standing, ties)?.0.is_some() {
        return Ok(None);
    }
    Ok(Some(closed))
}

/// Idempotent, on every open: the index that finds the task writes of a Turn
/// (settings.rs `worked_for`), which every read of an answered request asks.
pub(super) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE INDEX IF NOT EXISTS collaboration_activity_turn ON collaboration_task_activity(json_extract(data,'$.source.turnId'))",
    )?;
    Ok(())
}

/// What was delivered since the user last accepted `request` needs nothing
/// of theirs, as the module says; None otherwise, or while it is not settled
/// or a follow-up takes it back.
pub(super) fn closable(db: &Connection, request: &Request, standing: &progress::Standing) -> Result<Option<Closed>> {
    // Follow-ups it suggests are the user's to pick (R-72): beside Confirm done, never closed over.
    if !matches!(standing.state, "ended" | "answered") || standing.round.reopened_by.is_some() || !standing.round.suggested.is_null() {
        return Ok(None);
    }
    let from: Option<String> = db.query_row("SELECT value FROM workspace_meta WHERE key=?1", [AUTO_FROM], |r| r.get(0)).optional()?;
    let Some(from) = from else { return Ok(None) };
    let since = progress::confirmed_since(db, request.confirmed_at.as_deref())?.unwrap_or_default();
    let found = if standing.state == "answered" {
        answered(db, request, &since, &from)?.then(|| Closed { at: None, kind: "answer", task: None, setting: None })
    } else {
        cards(db, request, &standing.tasks, &since)?
    };
    Ok(found.map(|closed| Closed { at: standing.round.delivered.clone(), ..closed }))
}

/// A request with no card: each answer since `since` from this Core on
/// (`from`), each follow-up since answered as a question alone, no other
/// reply since, something delivered since, and no setting written for it.
fn answered(db: &Connection, request: &Request, since: &str, from: &str) -> Result<bool> {
    let rows = routes::of_request(db, &request.id)?;
    let answers: Vec<&routes::RouteRow> =
        rows.iter().filter(|row| row.state == routes::DONE && row.kind == routes::ANSWER && row.at.as_str() > since).collect();
    if answers.iter().any(|row| row.at.as_str() < from) {
        return Ok(false);
    }
    let follow_ups: Vec<i64> = db
        .prepare_cached(&format!(
            "SELECT r.n FROM project_request_replies r WHERE r.request_id=?1 AND r.at>?2 AND NOT {}",
            split::opened("r")
        ))?
        .query_map(params![request.id, since], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    if answers.is_empty() && follow_ups.is_empty() {
        return Ok(false);
    }
    let only = progress::answered_only(db, &request.id)?;
    for m in &follow_ups {
        if !only.contains(m) {
            return Ok(false);
        }
        let at: Option<String> = db.query_row(
            "SELECT MAX(n.at) FROM project_request_notes n, json_each(n.reply_to) j
             WHERE n.request_id=?1 AND n.answer_only=1 AND j.value=?2",
            params![request.id, m],
            |r| r.get(0),
        )?;
        if at.as_deref().is_none_or(|at| at < from) {
            return Ok(false);
        }
    }
    // A reply since that was not declared a question's answer is the user's to accept (R-86 ③).
    let replied: bool = db.query_row(
        &format!(
            "SELECT EXISTS(SELECT 1 FROM project_request_notes n WHERE n.request_id=?1 AND n.at>?2 AND n.reply_to IS NOT NULL
               AND COALESCE(n.answer_only,0)<>1 AND NOT {})",
            split::only_opened("n")
        ),
        params![request.id, since],
        |r| r.get(0),
    )?;
    Ok(!replied && !settings::worked_for(db, &request.id)?)
}

/// A request with cards: its one card delivered since `since` by a setting
/// for this request (`setting`).
fn cards(db: &Connection, request: &Request, tasks: &[String], since: &str) -> Result<Option<Closed>> {
    let [task] = tasks else { return Ok(None) };
    let Some(Some(at)) = progress::delivered_of(db, task)? else { return Ok(None) };
    if at.as_str() <= since {
        return Ok(None);
    }
    let Some(setting) = setting(db, task, &request.id)? else { return Ok(None) };
    Ok(Some(Closed { at: None, kind: "setting", task: Some(progress::task_key(db, task)), setting: Some(setting) }))
}

/// The setting of `task`'s newest result, when it closes request `request`:
/// the task is done by that result, whose setting Core checked for this
/// request; its deliverables are one answer; it links no pull request; and
/// nothing changed its status since. None otherwise.
fn setting(db: &Connection, task: &str, request: &str) -> Result<Option<Value>> {
    type Row = (Option<String>, Option<String>, Option<String>, Option<String>, Option<String>);
    let row: Option<Row> = db
        .query_row(
            "SELECT json_extract(data,'$.status'),json_extract(data,'$.result.status'),json_extract(data,'$.result.setting.requestId'),
             json_extract(data,'$.result.reportedAt'),json_extract(data,'$.result.setting') FROM collaboration_tasks WHERE id=?1",
            [task],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()?;
    let Some((Some(status), Some(result), Some(for_request), Some(at), Some(setting))) = row else { return Ok(None) };
    if status != "done" || result != "done" || for_request != request {
        return Ok(None);
    }
    let one_answer: bool = db.query_row(
        "SELECT json_array_length(d)=1 AND json_extract(d,'$[0].kind')='answer' FROM (SELECT json_extract(data,'$.result.deliverables') d
           FROM collaboration_task_activity WHERE task_id=?1 AND json_extract(data,'$.kind')='result'
           AND json_type(data,'$.result.deliverables')='array' ORDER BY seq DESC LIMIT 1)",
        [task],
        |r| r.get::<_, Option<bool>>(0),
    ).optional()?.flatten().unwrap_or(false);
    if !one_answer || crate::github::store::task_links(db, task)?.iter().any(|link| link["kind"] == "pull") {
        return Ok(None);
    }
    let changed: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM collaboration_task_activity WHERE task_id=?1 AND json_extract(data,'$.kind')<>'result'
           AND json_type(data,'$.changes.status') IS NOT NULL AND json_extract(data,'$.at')>?2)",
        params![task, at],
        |r| r.get(0),
    )?;
    if changed {
        return Ok(None);
    }
    let setting: Value = serde_json::from_str(&setting)?;
    Ok(Some(json!({"kind":setting["kind"],"version":setting["version"],"template":setting["template"]})))
}
