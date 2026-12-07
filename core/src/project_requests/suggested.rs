//! A delivery's suggested follow-ups (R-72): up to two concrete next steps the
//! deliverer offers beside Confirm done, which the user may pick to start a
//! follow-up of the request in their own words, change, or ignore. A task's
//! result keeps them (task_submit_result `suggestedFollowUps`), named for one
//! request; the front desk's answer keeps them on its note (project_route
//! `suggestedFollowUps`, `suggested` of project_request_notes). Neither is
//! ever carried over to another delivery.
//!
//! Home's Needs you and the request's own page read the same set, from the
//! request's round (progress.rs `round`): each delivery says what it
//! suggests, and the newest delivery's are shown, or none; none while a
//! follow-up takes the round back. So a new delivery replaces them (with its
//! own, or none), a new round never shows the round before's, a direct
//! answer shows its own and never a card's, and a task several requests went
//! to shows each request only what was named for it. Picking one sends
//! nothing and changes nothing here: only the follow-up the user then sends
//! does, as any follow-up.
use super::routes;
use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

/// The requests routed to the task's card, each once as (number, ID), by
/// number: those a result's suggestions may be named for.
pub(crate) fn requests_of_task(db: &Connection, task: &str) -> Result<Vec<(i64, String)>> {
    Ok(db
        .prepare_cached(&format!(
            "SELECT DISTINCT q.n,q.id FROM project_routes r JOIN project_requests q ON q.id=r.request_id
             WHERE r.task_id=?1 AND r.state='{}' AND r.kind IN ('{}','{}') ORDER BY q.n",
            routes::DONE,
            routes::CARD,
            routes::EXISTING
        ))?
        .query_map([task], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}

/// What the task's newest result suggests for `request`: `{task, resultId,
/// note: null, reportedAt, items}`, or null when it named none for it, or
/// came no later than the user's newest follow-up (`followed`): that round's,
/// not this one's.
pub(super) fn of_task(db: &Connection, request: &str, task: &str, key: &str, followed: Option<&str>) -> Result<Value> {
    let row: Option<(Option<String>, Option<String>, Option<String>)> = db
        .query_row(
            "SELECT json_extract(data,'$.result.reportedAt'),json_extract(data,'$.result.id'),
             json_extract(data,'$.result.suggestedFollowUps') FROM collaboration_tasks WHERE id=?1 AND json_type(data,'$.result')='object'",
            [task],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((Some(at), id, Some(raw))) = row else { return Ok(Value::Null) };
    let suggested: Value = serde_json::from_str(&raw)?;
    if suggested["requestId"].as_str() != Some(request) || followed.is_some_and(|followed| followed >= at.as_str()) {
        return Ok(Value::Null);
    }
    Ok(shown(json!(key), json!(id), Value::Null, &at, &suggested["items"]))
}

/// What an answer route that went at `at` suggests: its call's note, the
/// newest kept no later than it (written with it, or the same words said
/// before, project_route `record`).
pub(super) fn of_answer(db: &Connection, request: &str, at: &str) -> Result<Value> {
    let row: Option<(i64, String, Option<String>)> = db
        .query_row(
            "SELECT n,at,suggested FROM project_request_notes WHERE request_id=?1 AND at<=?2 ORDER BY at DESC,n DESC LIMIT 1",
            params![request, at],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    Ok(match row {
        Some((n, at, suggested)) => of_note(n, &at, suggested.as_deref())?,
        None => Value::Null,
    })
}

/// The front desk's newest note answering follow-up #m, when it has one:
/// when it was written, and what it suggests.
pub(super) fn reply_answer(db: &Connection, request: &str, m: i64) -> Result<Option<(String, Value)>> {
    let row: Option<(i64, String, Option<String>)> = db
        .query_row(
            "SELECT n,at,suggested FROM project_request_notes WHERE request_id=?1 AND reply_to IS NOT NULL
               AND EXISTS(SELECT 1 FROM json_each(reply_to) WHERE value=?2) ORDER BY at DESC,n DESC LIMIT 1",
            params![request, m],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    row.map(|(n, at, suggested)| -> Result<(String, Value)> {
        let with = of_note(n, &at, suggested.as_deref())?;
        Ok((at, with))
    })
    .transpose()
}

/// A note's suggestions as kept (a JSON list of its items), as shown.
fn of_note(n: i64, at: &str, kept: Option<&str>) -> Result<Value> {
    let Some(kept) = kept else { return Ok(Value::Null) };
    let items: Value = serde_json::from_str(kept)?;
    Ok(shown(Value::Null, Value::Null, json!(n), at, &items))
}

/// `{task, resultId, note, reportedAt, items}`, or null without items.
fn shown(task: Value, result: Value, note: Value, at: &str, items: &Value) -> Value {
    match items.as_array().filter(|items| !items.is_empty()) {
        Some(items) => json!({"task":task,"resultId":result,"note":note,"reportedAt":at,"items":items}),
        None => Value::Null,
    }
}
