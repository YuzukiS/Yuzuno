//! The requests that wait for the user to accept them (YN-241, R-56 follow-up
//! #1): Home's Needs you lists each once, across Projects, by the same rule as
//! its Project's page (web/src/home/request-blocks.ts `stateOf`, "accept"):
//! settled (every card's task ended, or answered with no card) and not
//! confirmed since its newest change (progress.rs), its words delivered to the
//! front desk, no open Ask of its own tasks or proposal asked under it (that
//! Ask stands in Needs you itself), and no follow-up of the user's still
//! waiting for the front desk's answer. Read each time, never stored: a stage
//! report, an executor's interim result or reading a report changes none of
//! it; confirming it, or following it up, takes it out; anything new after a
//! confirmation (a card's task that ends again, a new route, a note) brings it
//! back.
use super::{delivery, progress, request_row, Request, REQUEST};
use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

/// One request as Needs you lists it.
pub(crate) struct Awaiting {
    pub n: i64,
    /// Its title, once the front desk gave it one.
    pub title: Option<String>,
    /// The first of the user's words, for a request with no title yet (the page's untitled hint).
    pub hint: String,
    /// Its front desk when it was sent, who answers its follow-ups.
    pub front_agent_id: String,
    /// ended (every card's task ended) or answered (the front desk answered it, no card).
    pub state: &'static str,
    /// Since when it waits: its newest change.
    pub since: String,
    /// What it delivered, in a line (`result`), or null.
    pub result: Value,
}

/// The hint's length in characters, as the page's (web/src/home/project-talk.ts `untitledHint`).
const HINT_CHARS: usize = 20;
/// At most this many characters of a note or an answer as its line.
const LINE_CHARS: usize = 300;

fn clip(text: &str, most: usize) -> String {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.chars().count() <= most {
        return text;
    }
    text.chars().take(most - 1).collect::<String>() + "…"
}

/// The requests of `project` that wait for the user to accept them, by number.
pub(crate) fn awaiting(db: &Connection, project: &str) -> Result<Vec<Awaiting>> {
    let mut found = vec![];
    let mut ties: Option<Vec<(Option<String>, Option<i64>)>> = None;
    for request in candidates(db, project)? {
        let standing = progress::standing(db, &request.id, request.confirmed_at.as_deref())?;
        if !matches!(standing.state, "ended" | "answered") {
            continue;
        }
        if !reached(delivery(db, &request.id, &request.front_agent_id, &request.message_id, None)?.as_deref()) {
            continue;
        }
        if follow_up_waits(db, &request.id)? {
            continue;
        }
        // Its own tasks: those its block shows, the lowest request routed to each.
        let mut own = vec![];
        for task in &standing.tasks {
            if progress::shown_under(db, task, request.n)? {
                own.push(task.clone());
            }
        }
        let ties = match &mut ties {
            Some(ties) => ties,
            None => ties.insert(crate::project_brief::open_ask_ties(db, project)?),
        };
        if asked(db, ties, &own, request.n)? {
            continue;
        }
        let result = match standing.state {
            "answered" => answer_line(db, &request.id)?,
            _ => delivered_line(db, project, if own.is_empty() { &standing.tasks } else { &own })?,
        };
        found.push(Awaiting {
            n: request.n,
            title: request.title.clone().filter(|title| !title.trim().is_empty()),
            hint: clip(&request.text, HINT_CHARS),
            front_agent_id: request.front_agent_id.clone(),
            state: standing.state,
            since: standing.changed.unwrap_or_else(|| request.created_at.clone()),
            result,
        });
    }
    Ok(found)
}

/// The project's requests routed somewhere, but those surely confirmed since
/// their newest change: a confirmation (or, for one settled before Core asked
/// for confirmations, `CONFIRM_FROM`) no earlier than every note, follow-up,
/// route, and end of a routed task (its newest write that set it done or
/// cancelled, or its archiving) holds whatever else is true, as
/// progress.rs reads it; the rest are weighed one by one.
fn candidates(db: &Connection, project: &str) -> Result<Vec<Request>> {
    let from: Option<String> =
        db.query_row("SELECT value FROM workspace_meta WHERE key=?1", [progress::CONFIRM_FROM], |r| r.get(0)).optional()?;
    let sql = format!(
        "SELECT {REQUEST} FROM project_requests q WHERE q.project_id=?1
           AND EXISTS(SELECT 1 FROM project_routes r WHERE r.request_id=q.id AND r.state='{done}')
           AND NOT (MAX(COALESCE(q.confirmed_at,''),?2)<>'' AND MAX(COALESCE(q.confirmed_at,''),?2)>=MAX(
             COALESCE((SELECT MAX(at) FROM project_request_notes WHERE request_id=q.id),''),
             COALESCE((SELECT MAX(at) FROM project_request_replies WHERE request_id=q.id),''),
             COALESCE((SELECT MAX(r.at) FROM project_routes r WHERE r.request_id=q.id AND r.state='{done}'),''),
             COALESCE((SELECT MAX(json_extract(t.data,'$.archivedAt')) FROM project_routes r JOIN collaboration_tasks t ON t.id=r.task_id
               WHERE r.request_id=q.id AND r.state='{done}' AND r.kind IN ('{card}','{existing}')),''),
             COALESCE((SELECT MAX(json_extract(a.data,'$.at')) FROM project_routes r JOIN collaboration_task_activity a ON a.task_id=r.task_id
               WHERE r.request_id=q.id AND r.state='{done}' AND r.kind IN ('{card}','{existing}')
               AND json_extract(a.data,'$.changes.status') IN ('done','cancelled')),'')))
         ORDER BY q.n",
        done = super::routes::DONE,
        card = super::routes::CARD,
        existing = super::routes::EXISTING,
    );
    Ok(db
        .prepare_cached(&sql)?
        .query_map(params![project, from.unwrap_or_default()], request_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}

/// As the page's `reached`: a message accepted or queued.
fn reached(delivery: Option<&str>) -> bool {
    matches!(delivery, Some("accepted" | "queued"))
}

/// Whether the user's newest follow-up still waits for the front desk (the
/// page's `followUpsOf`, R-45): no note names it in `replyTo`, and it reached
/// no one, or no note without `replyTo` came after it.
fn follow_up_waits(db: &Connection, request: &str) -> Result<bool> {
    let latest: Option<(i64, String, String, String)> = db
        .query_row(
            "SELECT n,at,message_id,delivered_to FROM project_request_replies WHERE request_id=?1 ORDER BY n DESC LIMIT 1",
            [request],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    let Some((m, at, message, to)) = latest else { return Ok(false) };
    let answered: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM project_request_notes n, json_each(n.reply_to) j WHERE n.request_id=?1 AND n.reply_to IS NOT NULL
           AND j.value=?2)",
        params![request, m],
        |r| r.get(0),
    )?;
    if answered {
        return Ok(false);
    }
    let to: Vec<String> = serde_json::from_str(&to).unwrap_or_default();
    let mut sent = false;
    for agent in &to {
        if reached(delivery(db, request, agent, &message, Some(m))?.as_deref()) {
            sent = true;
            break;
        }
    }
    if !sent {
        return Ok(true);
    }
    let later: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM project_request_notes WHERE request_id=?1 AND reply_to IS NULL AND at>?2)",
        params![request, at],
        |r| r.get(0),
    )?;
    Ok(!later)
}

/// Whether an open Ask is the user's to answer in request `n` first: one of
/// its own tasks', or a lead's proposal asked under it and bound to no task a
/// request went to (the page's `openAsks(own)` and proposals, YN-237 ④).
fn asked(db: &Connection, ties: &[(Option<String>, Option<i64>)], own: &[String], n: i64) -> Result<bool> {
    for (task, proposal) in ties {
        if task.as_ref().is_some_and(|task| own.contains(task)) {
            return Ok(true);
        }
        if *proposal == Some(n) {
            let elsewhere = match task {
                Some(task) => progress::routed(db, task)?,
                None => false,
            };
            if !elsewhere {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

/// A request answered with no card: the front desk's newest note.
fn answer_line(db: &Connection, request: &str) -> Result<Value> {
    let note: Option<String> = db
        .query_row("SELECT note FROM project_request_notes WHERE request_id=?1 ORDER BY n DESC LIMIT 1", [request], |r| r.get(0))
        .optional()?;
    Ok(note.map_or(Value::Null, |note| json!({"kind":"note","text":clip(&note, LINE_CHARS)})))
}

/// What the request's tasks delivered last (YN-208), as the page's newest
/// result (`resultOf`): of their newest results' deliverables, the newest
/// report or answer, else the newest of the rest; within one result, its
/// report, then its answer, then the first it named. Null when none named
/// any: the user opens the request to see its cards.
fn delivered_line(db: &Connection, project: &str, tasks: &[String]) -> Result<Value> {
    let mut best: Option<(bool, String, Value)> = None;
    for task in tasks {
        let Some(delivered) = crate::collaboration_store::deliverables::shown(db, project, task)? else { continue };
        let items = delivered["items"].as_array().cloned().unwrap_or_default();
        let item = items.iter().find(|d| d["kind"] == "report").or_else(|| items.iter().find(|d| d["kind"] == "answer")).or(items.first());
        let Some(item) = item else { continue };
        let read = matches!(item["kind"].as_str(), Some("report" | "answer"));
        let at = delivered["reportedAt"].as_str().unwrap_or_default().to_owned();
        let better = match &best {
            None => true,
            Some((best_read, best_at, _)) => (read && !best_read) || (read == *best_read && at > *best_at),
        };
        if better {
            let mut line = json!({"kind":item["kind"],"task":progress::task_key(db, task),"title":item["title"]});
            match item["kind"].as_str() {
                Some("answer") => line["text"] = json!(clip(item["text"].as_str().unwrap_or_default(), LINE_CHARS)),
                Some("report") => {
                    for field in ["key", "sectionId", "version", "currentVersion"] {
                        line[field] = item[field].clone();
                    }
                }
                _ => line["url"] = item["url"].clone(),
            }
            best = Some((read, at, line));
        }
    }
    Ok(best.map_or(Value::Null, |(_, _, line)| line))
}
