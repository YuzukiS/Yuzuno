//! What a task write did to the requests routed to its card (R-86 ②). The
//! receipt of task_update and task_submit_result, as an Agent's MCP answer
//! and the user's page read it, names each such request by number: whether
//! this write delivered something new to it, whether it is now the user's
//! to confirm, or else what it waits on and who acts next. All of it is read
//! from the code that decides acceptance (progress.rs `standing`,
//! acceptance.rs `hold`), before and after the write in its transaction,
//! never stored apart: Needs you and the receipt never disagree. Whether the
//! write mailed anyone is said apart from it (collaboration_store
//! `notified`). project_route's answer to a note declared an answer only
//! (R-86 ③) says the same of its request.
use super::{acceptance::{self, Hold}, progress, request_row, routes, Request, REQUEST};
use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

/// The requests routed to a task's card, each with its newest delivery
/// before a write: what tells a new delivery from none.
pub(crate) struct Before(Vec<(String, Option<String>)>);

/// Before a write to `task`: each request routed to its card, by its ID,
/// with its newest delivery then.
pub(crate) fn before(db: &Connection, task: &str) -> Result<Before> {
    let mut found = vec![];
    for (_, id) in super::suggested::requests_of_task(db, task)? {
        let Some((request, _)) = request(db, &id)? else { continue };
        let standing = progress::standing(db, &id, request.confirmed_at.as_deref())?;
        found.push((id, standing.round.delivered));
    }
    Ok(Before(found))
}

/// After the write to `task`: one entry per request routed to its card, by
/// number (`entry`); none when no request went to it.
pub(crate) fn after(db: &Connection, task: &str, before: &Before) -> Result<Vec<Value>> {
    let mut entries = vec![];
    for (_, id) in super::suggested::requests_of_task(db, task)? {
        let was = before.0.iter().find(|(request, _)| *request == id).map(|(_, delivered)| delivered.clone());
        if let Some(entry) = entry(db, &id, was)? {
            entries.push(entry);
        }
    }
    Ok(entries)
}

/// The request with this ID and its Project.
fn request(db: &Connection, id: &str) -> Result<Option<(Request, String)>> {
    let Some(request) = db
        .query_row(&format!("SELECT {REQUEST} FROM project_requests WHERE id=?1"), [id], request_row)
        .optional()?
    else {
        return Ok(None);
    };
    let project: String = db.query_row("SELECT project_id FROM project_requests WHERE id=?1", [id], |r| r.get(0))?;
    Ok(Some((request, project)))
}

/// Request `id` as a receipt says it now:
/// - `n`;
/// - `delivered`: this write delivered something new to it (its newest
///   delivery moved; `was` is the one before it, None when no write is
///   weighed);
/// - `acceptable`: it waits for the user's Confirm done, as Needs you
///   lists it; `confirmed`: the user confirmed it and nothing new came since;
///   `closed`: it closed on its own (closing.rs), never the user's
///   confirmation, with `autoClosed` saying how (`{at, kind, task?, setting?}`);
/// - `deliveredAt`: its newest delivery, or null;
/// - `waitingOn`: what it waits on when neither, each `{kind, ...}`:
///   `card` (a card's task not delivered: `task`, `status`, and who acts,
///   `agent`, with `review: true` when that is the Agent its result went to
///   for review), `followUp` (the user's follow-up `followUp` after its
///   delivery, for its front desk), `ask` (an open Ask of its card, the
///   user's to answer first), `unsent` (its words not with its front desk),
///   `frontDesk` (no card or answer yet), `archived` (its Project is);
/// - `next`: who acts next, `{kind: "user"}` or `{kind: "agent", agentId,
///   name}`, or null;
/// - `text`: all of it in a line.
pub(crate) fn entry(db: &Connection, id: &str, was: Option<Option<String>>) -> Result<Option<Value>> {
    let Some((request, project)) = request(db, id)? else { return Ok(None) };
    let n = request.n;
    let standing = progress::standing(db, id, request.confirmed_at.as_deref())?;
    let delivered_at = standing.round.delivered.clone();
    let delivered = was.is_some_and(|was| delivered_at.is_some() && delivered_at != was);
    let front = routes::agent(db, &request.front_agent_id)?;
    let desk = front["name"].as_str().filter(|name| !name.is_empty()).unwrap_or("its front desk").to_owned();
    let at = delivered_at.as_deref().unwrap_or("-");
    let newly = if delivered { "this write delivered something new; " } else { "" };
    let mut entry = json!({"n":n,"delivered":delivered,"acceptable":false,"confirmed":false,"closed":false,"deliveredAt":delivered_at,
        "waitingOn":[],"next":null});
    if standing.state == "done" {
        entry["confirmed"] = json!(true);
        entry["text"] = json!(format!("R-{n}: the user confirmed it at {}; this write is no new delivery, so it stays confirmed.",
            request.confirmed_at.as_deref().unwrap_or("-")));
        return Ok(Some(entry));
    }
    if crate::projects::is_archived(db, &project)? {
        entry["waitingOn"] = json!([{"kind":"archived"}]);
        entry["text"] = json!(format!("R-{n}: its Project is archived, so nothing is asked of the user."));
        return Ok(Some(entry));
    }
    // Closed on its own (R-124, closing.rs): done as its page shows it, never as the user's confirmation.
    if let Some(closed) = super::closing::closed(db, &project, &request, &standing, &mut None)? {
        entry["closed"] = json!(true);
        entry["autoClosed"] = closed.json();
        entry["text"] = json!(format!("R-{n}: {newly}it closed on its own, as {}: nothing is asked of the user, and a follow-up of \
            theirs reopens it.", closed.said()));
        return Ok(Some(entry));
    }
    let (hold, _) = acceptance::hold(db, &project, &request, &standing, &mut None)?;
    let (waiting, next, why): (Vec<Value>, Value, String) = match hold {
        None => {
            entry["acceptable"] = json!(true);
            entry["next"] = json!({"kind":"user"});
            entry["text"] = json!(format!("R-{n}: {newly}it waits for the user's Confirm done (delivered {at})."));
            return Ok(Some(entry));
        }
        Some(Hold::FollowedUp(m)) => (
            vec![json!({"kind":"followUp","followUp":m,"agent":front})],
            json!({"kind":"agent","agentId":request.front_agent_id,"name":desk}),
            format!("the user followed it up (#{m}) after its last delivery, for {desk} to answer. A follow-up that only asks a \
                question can be answered with project_route answerOnly, which restores that delivery; work it asks for delivers anew"),
        ),
        Some(Hold::Asked) => (vec![json!({"kind":"ask"})], json!({"kind":"user"}),
            "an open Ask of its card is the user's to answer first".to_owned()),
        Some(Hold::Unsent) => (vec![json!({"kind":"unsent","agent":front})], json!({"kind":"user"}),
            format!("its words have not reached {desk}; the user can send them again from the request")),
        Some(Hold::Unsettled) => unsettled(db, &standing.tasks, &front, &desk)?,
    };
    entry["waitingOn"] = json!(waiting);
    entry["next"] = next;
    entry["text"] = json!(format!("R-{n}: {newly}not the user's to confirm yet: {why}."));
    Ok(Some(entry))
}

/// What a request with cards not all delivered waits on: each such card's
/// task, with who acts on it (the Agent its result went to for review, or
/// who answers for its card), and who acts first.
fn unsettled(db: &Connection, tasks: &[String], front: &Value, desk: &str) -> Result<(Vec<Value>, Value, String)> {
    let mut waiting = vec![];
    let mut words = vec![];
    let mut next = Value::Null;
    for card in progress::card_states(db, tasks)?.into_iter().filter(|card| !card.delivered) {
        let (agent, review) = match &card.reviewer {
            Some(reviewer) if reviewer["id"].is_string() => (json!({"agentId":reviewer["id"],"name":reviewer["name"]}), true),
            _ => match crate::project_brief::responsible_json(db, &card.id)? {
                Some(who) => (json!({"agentId":who["agentId"],"name":who["name"]}), false),
                None => (Value::Null, false),
            },
        };
        let name = agent["name"].as_str().filter(|name| !name.is_empty()).unwrap_or("nobody yet").to_owned();
        words.push(if review {
            format!("{} waits for {name}'s review (its result went to them); it delivers once they set it done", card.key)
        } else {
            format!("{} is {} ({name})", card.key, card.status)
        });
        if next.is_null() && agent["agentId"].is_string() {
            next = json!({"kind":"agent","agentId":agent["agentId"],"name":agent["name"]});
        }
        waiting.push(json!({"kind":"card","task":card.key,"status":card.status,"agent":agent,"review":review}));
    }
    if waiting.is_empty() {
        let next = json!({"kind":"agent","agentId":front["agentId"],"name":desk});
        return Ok((vec![json!({"kind":"frontDesk","agent":front})], next, format!("no card or answer yet from {desk}")));
    }
    Ok((waiting, next, words.join("; ")))
}

/// Request R-`n` of `project` as `entry` says it, weighed against no write.
pub(super) fn of_number(db: &Connection, project: &str, n: i64) -> Result<Option<Value>> {
    let id: Option<String> = db
        .query_row("SELECT id FROM project_requests WHERE project_id=?1 AND n=?2", params![project, n], |r| r.get(0))
        .optional()?;
    match id {
        Some(id) => entry(db, &id, None),
        None => Ok(None),
    }
}
