//! What a request's tasks said and delivered on the way (R-87 §3.3, YN-273
//! C), for its conversation: read when the user opens it, from the records
//! Core keeps anyway, never kept apart. Each entry names who did it as the
//! record keeps it, or no one (`by` null) where the record names no one,
//! never someone else in their place:
//! - `progress`: each write of a task's progress, as its activity keeps it
//!   (clearing it is none);
//! - `status`: each version of the task's status card Home keeps, with its
//!   lead (live, and earlier versions for HISTORY_DAYS);
//! - `result`: each result submitted on the task, with what it named as
//!   delivered (none when it named none, keeping an earlier list);
//! - `state`: each time the task became done or cancelled, and each time it
//!   went on again after.
//!
//! Only the tasks shown under this request (progress.rs `first_request`; a
//! task several requests share is said once, under the first), and only
//! what came after this request was first routed to it. CI, Jobs, reviews,
//! merges, dispatches, assignment, mail and slots are never entries: they
//! are live states, which the request's Details show as they are now.
use super::{progress, routes};
use anyhow::{Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

/// At most this many entries of each kind per task, the newest, as a task's
/// card lists its earlier versions (project_brief REVISIONS_SHOWN): a progress
/// written every hour would list 720 in a month. The rest stay on the task.
pub(super) const SHOWN: usize = 20;

const ENDED: [&str; 2] = ["done", "cancelled"];

/// `GET /api/projects/{id}/requests/{n}/updates`: {items, more}. `items`,
/// oldest first (by time, then by record), each {kind, task, seq, at, by}
/// and what its kind says; `seq` is its activity record's (none for a
/// status), so entries one record wrote are known as one. `more` names each
/// task and kind with more than SHOWN, whose older ones are on the task.
pub(crate) fn updates(db: &Connection, project: &str, n: i64) -> Result<Value> {
    crate::projects::ensure_exists(db, project)?;
    let request: Option<String> = db
        .query_row("SELECT id FROM project_requests WHERE project_id=?1 AND n=?2", params![project, n], |r| r.get(0))
        .optional()?;
    let request = request.with_context(|| format!("request_not_found: this Project has no request R-{n}"))?;
    let rows = routes::of_request(db, &request)?;
    let (mut items, mut more) = (Vec::new(), Vec::new());
    for task in progress::routed_tasks(db, &request)? {
        if !progress::shown_under(db, &task, n)? {
            continue;
        }
        let key = progress::task_key(db, &task);
        // From when this request first went to it: what it said before is another request's, or no one's.
        let since = rows
            .iter()
            .filter(|row| row.task_id.as_deref() == Some(task.as_str()) && row.state == routes::DONE)
            .map(|row| row.at.as_str())
            .min()
            .unwrap_or_default()
            .to_owned();
        let mut kinds: Vec<(&str, Vec<Value>)> = activity(db, &task, &key, &since)?;
        let statuses = crate::project_brief::status_versions(db, project, &task)?
            .into_iter()
            .filter(|version| version["at"].as_str().unwrap_or_default() >= since.as_str())
            .map(|mut version| {
                version["kind"] = json!("status");
                version["task"] = json!(key);
                version
            })
            .rev()
            .collect();
        kinds.push(("status", statuses));
        for (kind, mut entries) in kinds {
            if entries.len() > SHOWN {
                entries.drain(..entries.len() - SHOWN);
                more.push(json!({"task":key,"kind":kind}));
            }
            items.extend(entries);
        }
    }
    let at = |item: &Value| item["at"].as_str().unwrap_or_default().to_owned();
    items.sort_by(|a, b| at(a).cmp(&at(b)).then(a["seq"].as_i64().unwrap_or(i64::MAX).cmp(&b["seq"].as_i64().unwrap_or(i64::MAX))));
    Ok(json!({"items":items,"more":more}))
}

/// The task's progress, results and state changes after `since`, each kind
/// oldest first, read from its activity record field by field (a result's
/// summary is never read here).
fn activity(db: &Connection, task: &str, key: &str, since: &str) -> Result<Vec<(&'static str, Vec<Value>)>> {
    type Row = (i64, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>,
        Option<String>, Option<String>);
    let rows: Vec<Row> = db
        .prepare_cached(
            "SELECT seq,json_extract(data,'$.kind'),json_extract(data,'$.at'),data->'$.actor',json_extract(data,'$.changes.status'),
                    CASE WHEN json_type(data,'$.changes.progress')='text' THEN json_extract(data,'$.changes.progress') END,
                    json_extract(data,'$.result.id'),json_extract(data,'$.result.reportedAt'),data->'$.result.reportedBy',
                    data->'$.result.deliverables'
             FROM collaboration_task_activity WHERE task_id=?1 AND (json_type(data,'$.changes.status') IS NOT NULL
               OR json_type(data,'$.changes.progress') IS NOT NULL OR json_extract(data,'$.kind')='result')
             ORDER BY seq",
        )?
        .query_map([task], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?, r.get(9)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    let parse = |raw: Option<String>| -> Result<Value> { Ok(raw.map(|raw| serde_json::from_str(&raw)).transpose()?.unwrap_or(Value::Null)) };
    let (mut progressed, mut results, mut states) = (Vec::new(), Vec::new(), Vec::new());
    let mut status: Option<String> = None;
    for (seq, kind, at, actor, changed, progress_text, result, reported_at, reported_by, deliverables) in rows {
        let at = at.unwrap_or_default();
        let by = progress::actor(&parse(actor)?);
        let shown = at.as_str() >= since;
        if let Some(to) = changed.as_deref() {
            let ended_before = status.as_deref().is_some_and(|was| ENDED.contains(&was));
            if shown && ENDED.contains(&to) != ended_before {
                states.push(json!({"kind":"state","task":key,"seq":seq,"at":at,"by":by,"from":status,"to":to}));
            }
            status = Some(to.to_owned());
        }
        if !shown {
            continue;
        }
        if let Some(text) = progress_text.filter(|text| !text.trim().is_empty()) {
            progressed.push(json!({"kind":"progress","task":key,"seq":seq,"at":at,"by":by,"text":progress::clipped(&text),"status":changed}));
        }
        if kind.as_deref() == Some("result") {
            let mut deliverables = parse(deliverables)?;
            for item in deliverables.as_array_mut().into_iter().flatten() {
                if let Some(fields) = item.as_object_mut() {
                    fields.remove("repositoryId");
                }
            }
            let reported = progress::actor(&parse(reported_by)?);
            results.push(json!({"kind":"result","task":key,"seq":seq,"at":reported_at.unwrap_or(at),
                "by":if reported.is_null() { by } else { reported },"resultId":result,"status":changed,
                "deliverables":if deliverables.is_array() { deliverables } else { Value::Null }}));
        }
    }
    Ok(vec![("progress", progressed), ("result", results), ("state", states)])
}
