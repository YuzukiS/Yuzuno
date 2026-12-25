//! What routing made of a request (YN-86 §4.3, §4.5; slice S3a-2), read each
//! time from its routes and its cards' tasks, never stored: the cards it
//! went to and who answers for each now, its progress (how many of their
//! tasks ended), its state (done only once the user confirmed it, YN-184),
//! Core's lines for the conversation, and on each card where it came from
//! (`card.handoffs`). None of it carries the user's words: they stay on the
//! request, shown only in the conversation.
use super::routes::{self, RouteRow};
use crate::github::installed::{self, Installed};
use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

/// A route that put the request on a card: a new card, or one it joined.
fn to_card(row: &RouteRow) -> bool {
    row.state == routes::DONE && matches!(row.kind.as_str(), routes::CARD | routes::EXISTING)
}

/// The tasks (internal IDs) of the cards `request` was routed to, each once,
/// in the order of its routes.
pub(super) fn routed_tasks(db: &Connection, request: &str) -> Result<Vec<String>> {
    Ok(tasks(&routes::of_request(db, request)?))
}

fn tasks(rows: &[RouteRow]) -> Vec<String> {
    let mut tasks: Vec<String> = Vec::new();
    for task in rows.iter().filter(|row| to_card(row)).filter_map(|row| row.task_id.clone()) {
        if !tasks.contains(&task) {
            tasks.push(task);
        }
    }
    tasks
}

/// A task as a request's card shows it: its key, status, whether it ended
/// (done, cancelled or archived, as cards.rs ends a card), its newest
/// result, if any (YN-208): which, its status then and when, and the
/// progress and blocker its lead or executor wrote (R-38), "" when unset;
/// and whether that result waits for the user with nobody to review it
/// first (`awaits`, R-86 ①, collaboration_store `unreviewed`).
struct Task {
    key: String,
    status: String,
    archived_at: Option<String>,
    result: Option<Value>,
    progress: String,
    blocker: String,
    awaits: bool,
}

/// At most this many characters of a task's progress or blocker on a request's card (R-38 §4): the card shows its
/// first sentence; the whole stays on the task.
pub(super) const TASK_TEXT_CHARS: usize = 280;

/// `text` as a request's card shows it: trimmed, at most TASK_TEXT_CHARS characters, a longer one ending in "…";
/// null when there is none.
pub(super) fn clipped(text: &str) -> Value {
    let text = text.trim();
    if text.is_empty() {
        return Value::Null;
    }
    if text.chars().count() <= TASK_TEXT_CHARS {
        return json!(text);
    }
    json!(text.chars().take(TASK_TEXT_CHARS - 1).collect::<String>() + "…")
}

impl Task {
    fn ended(&self) -> bool {
        self.archived_at.is_some() || matches!(self.status.as_str(), "done" | "cancelled")
    }

    /// Delivered to the user's requests: it ended, or its result waits for
    /// the user with nobody to review it first (R-86 ①). Every card of a
    /// request delivered is what makes the request the user's to accept.
    fn delivered(&self) -> bool {
        self.ended() || self.awaits
    }

    /// When the result the task waits for the user with was submitted.
    fn awaits_since(&self) -> Option<String> {
        self.result.as_ref().filter(|_| self.awaits && !self.ended())?["reportedAt"].as_str().map(str::to_owned)
    }
}

fn task(db: &Connection, id: &str) -> Result<Option<Task>> {
    type Row = (Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>);
    let row: Option<Row> = db
        .query_row(
            "SELECT json_extract(data,'$.status'),json_extract(data,'$.archivedAt'),
             CASE WHEN json_type(data,'$.result')='object' THEN json_object('id',json_extract(data,'$.result.id'),
             'status',json_extract(data,'$.result.status'),'reportedAt',json_extract(data,'$.result.reportedAt'),
             'reportedBy',data->'$.result.reportedBy') END,
             json_extract(data,'$.progress'),json_extract(data,'$.blocker'),
             json_extract(data,'$.result.notification.state'),json_extract(data,'$.result.notification.reason')
             FROM collaboration_tasks WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
        )
        .optional()?;
    row.map(|(status, archived_at, result, progress, blocker, state, reason)| -> Result<Task> {
        let status = status.unwrap_or_default();
        let result: Option<Value> = result.map(|raw| serde_json::from_str(&raw)).transpose()?;
        let awaits = result.as_ref().is_some_and(|result| {
            let mut weighed = result.clone();
            weighed["notification"] = json!({"state":state,"reason":reason});
            crate::collaboration_store::unreviewed(&status, &weighed)
        });
        Ok(Task {
            key: crate::collaboration_store::task_shown(db, id),
            status,
            archived_at,
            // Who reported it, as its record names them (R-87), or null.
            result: result.map(|mut result| {
                result["reportedBy"] = actor(&result["reportedBy"]);
                result
            }),
            progress: progress.unwrap_or_default(),
            blocker: blocker.unwrap_or_default(),
            awaits,
        })
    })
    .transpose()
}

/// Who did something on a task, as its activity record keeps its actor ({kind, id, name}): {agentId, name, kind}, the
/// name as it was then; null when the record names no one (R-87: never someone else in their place).
pub(crate) fn actor(recorded: &Value) -> Value {
    match (recorded["id"].as_str(), recorded["kind"].as_str()) {
        (Some(id), Some(kind)) if !id.is_empty() => json!({"agentId":id,"name":recorded["name"].as_str().unwrap_or_default(),"kind":kind}),
        _ => Value::Null,
    }
}

/// When the task's progress was last written (R-38 §2.5), and by whom (R-87): the newest of its updates that set
/// `progress`, as its activity record keeps it, with its actor (`actor`). None without a progress, and none when no
/// update set it (unknown, never guessed).
fn progress_written(db: &Connection, id: &str, task: &Task) -> Result<(Option<String>, Value)> {
    if task.progress.trim().is_empty() {
        return Ok((None, Value::Null));
    }
    let row: Option<(Option<String>, Option<String>)> = db
        .query_row(
            "SELECT json_extract(data,'$.at'),data->'$.actor' FROM collaboration_task_activity WHERE task_id=?1
             AND json_extract(data,'$.kind')='updated' AND json_type(data,'$.changes.progress') IS NOT NULL ORDER BY seq DESC LIMIT 1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((at, by)) = row else { return Ok((None, Value::Null)) };
    let by = by.map(|raw| serde_json::from_str::<Value>(&raw)).transpose()?.map(|by| actor(&by)).unwrap_or(Value::Null);
    Ok((at, by))
}

/// When the task ended: when it was set done or cancelled (`set_ended`),
/// else (archived while open) when it was archived.
fn ended_at(db: &Connection, id: &str, task: &Task) -> Result<Option<String>> {
    Ok(set_ended(db, id, task)?.map(|ended| ended.at).or_else(|| task.archived_at.clone()))
}

/// What a request counts as a card's change and delivery time (R-86): for a
/// task that ended, what it delivered by ending (`Ended::delivered`), else
/// when it was archived; for one whose result waits for the user, when that
/// result came; None otherwise.
fn delivered_at(db: &Connection, id: &str, task: &Task) -> Result<Option<String>> {
    if task.ended() {
        return Ok(set_ended(db, id, task)?.map(|ended| ended.delivered).or_else(|| task.archived_at.clone()));
    }
    Ok(task.awaits_since())
}

/// When a task done or cancelled now became so.
struct Ended {
    /// The write that set it so.
    at: String,
    /// The delivery that write stands for: its own time, or, for a write
    /// that accepted a result waiting for the user (`accepts`, R-86 ①: the
    /// user's Confirm done, or its holder setting it done), that result's,
    /// which delivered it already.
    delivered: String,
    /// The write was a request's Confirm done (accept_for_request).
    by_confirm: bool,
}

impl Ended {
    /// What it delivered to a request whose newest follow-up not answered
    /// as a question alone came at `followed`: what it accepted, unless that
    /// follow-up came after the accepted result and before its holder set it
    /// done: work done since the follow-up, so the write itself delivers. A
    /// Confirm done of another request sharing the task accepts the result
    /// alone and delivers nothing to this one.
    fn delivered_to(&self, followed: Option<&str>) -> String {
        match followed {
            Some(followed) if !self.by_confirm && self.delivered.as_str() < followed && followed < self.at.as_str() => self.at.clone(),
            _ => self.delivered.clone(),
        }
    }
}

/// When a task done or cancelled now became so: the first of the writes
/// that set it to that status since the newest that set another, so that
/// setting it to the status it already had (done again, R-86) delivers
/// nothing new; or None (it ended by archiving alone, or its record does
/// not say).
fn set_ended(db: &Connection, id: &str, task: &Task) -> Result<Option<Ended>> {
    if !matches!(task.status.as_str(), "done" | "cancelled") {
        return Ok(None);
    }
    let row: Option<(Option<String>, Option<String>, bool)> = db
        .query_row(
            "SELECT json_extract(data,'$.at'),json_extract(data,'$.accepts.deliveredAt'),
                    COALESCE(json_extract(data,'$.source.via')='requestConfirm',0) FROM collaboration_task_activity
             WHERE task_id=?1 AND json_extract(data,'$.changes.status')=?2 AND seq>COALESCE((SELECT MAX(seq)
               FROM collaboration_task_activity WHERE task_id=?1 AND json_extract(data,'$.changes.status')<>?2),0)
             ORDER BY seq LIMIT 1",
            params![id, task.status],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    Ok(row.and_then(|(at, accepted, by_confirm)| {
        let at = at?;
        Some(Ended { delivered: accepted.unwrap_or_else(|| at.clone()), at, by_confirm })
    }))
}

/// The lowest request number routed to the task's card: the request whose
/// conversation shows Core's lines about it, so each shows once.
fn first_request(db: &Connection, task: &str) -> Result<Option<i64>> {
    Ok(db
        .query_row(
            &format!(
                "SELECT MIN(q.n) FROM project_routes r JOIN project_requests q ON q.id=r.request_id
                 WHERE r.task_id=?1 AND r.state='{}' AND r.kind IN ('{}','{}')",
                routes::DONE,
                routes::CARD,
                routes::EXISTING
            ),
            [task],
            |r| r.get(0),
        )
        .optional()?
        .flatten())
}

/// The `workspace_meta` key of when this Workspace's Core first asked the
/// user to confirm requests (YN-184; project_requests.rs `migrate`).
pub(super) const CONFIRM_FROM: &str = "requests.confirmFrom";

/// What `view` (project_requests.rs) adds to a request once the front desk
/// has seen it (YN-86 §4.5):
/// - `notes`: the front desk's short replies, oldest first, each with the
///   follow-ups it answers (`replyTo`, R-45) or null;
/// - `routes`: its routes and the user's reassignments of its cards, by time;
/// - `cards`: one per task it went to, as Home shows the card and who
///   answers for it now, with its task's newest result (`result`) and what
///   its results named as delivered (`deliverables`, YN-208), each as it
///   stands now; its task's own progress and blocker, clipped (R-38), with
///   who last wrote the progress (`progressBy`, R-87) and who reported the
///   result (`result.reportedBy`), each null where the record names no one,
///   and the
///   pull requests it links (`prs`), each with whether its merge commit is in
///   `installed` as kept (github/installed.rs); its task's
///   `awaitsAcceptance`: its result waits for the user with nobody to
///   review it first (R-86 ①); `progress`: how many of their tasks
///   delivered (ended, or awaiting acceptance);
/// - `state`: waiting (no card yet), doing, ended (every card's task ended
///   or awaits acceptance, YN-184, R-86 ①), answered (no card, the front desk answered it with an answer
///   route, and no follow-up came after its newest note; YN-136), or done:
///   ended or answered, and confirmed (`confirmed_since`) no earlier than its
///   newest change: a note, a follow-up, a route, a card's task that ended;
/// - `confirmedAt`: the user's newest confirmation, or null;
/// - `deliveredAt`: its newest delivery (`round`), or null; `reopenedBy`:
///   the user's newest follow-up, by number, when one written while the
///   request was settled came after it, or null. While such a follow-up
///   stands, the request is not the user's to accept (YN-241, R-61), whatever
///   its state says;
/// - `suggestedFollowUps`: what its newest delivery (`round`) suggests the
///   user may follow up (suggested.rs, R-72), or null, as while `reopenedBy`
///   stands;
/// - `lines`: Core's lines in the conversation, one per fact: each Ask on
///   one of its cards (`ask`, with its state), and each card's task that
///   ended (`done`). A card several requests went to has its lines on the
///   first of them only.
pub(super) fn show(db: &Connection, project: &str, request: &str, n: i64, confirmed: Option<&str>, installed: Option<&Installed>,
    shown: &mut Value) -> Result<()> {
    let notes = notes(db, project, request)?;
    // The request's newest change: a note, a follow-up, a route, a card's task that ended.
    let mut changed: Option<String> = None;
    let mut change = |at: Option<String>| {
        if at.as_deref() > changed.as_deref() {
            changed = at;
        }
    };
    // A follow-up opened as a request of its own, and a note answering only such, change nothing here (YN-248 ③).
    let (note, reply) = super::split::newest_change(db, request)?;
    change(note);
    change(reply);
    shown["notes"] = json!(notes);
    let rows = routes::of_request(db, request)?;
    let tasks = tasks(&rows);
    let mut events: Vec<(String, Value)> = Vec::new();
    for row in &rows {
        events.push((row.at.clone(), routes::json(db, row)?));
        if row.state == routes::DONE {
            change(Some(row.at.clone()));
        }
    }
    for id in &tasks {
        for row in routes::reassignments(db, id)? {
            events.push((row.at.clone(), routes::json(db, &row)?));
        }
    }
    events.sort_by(|a, b| a.0.cmp(&b.0));
    shown["routes"] = json!(events.into_iter().map(|(_, event)| event).collect::<Vec<_>>());
    let (mut cards, mut lines, mut ended) = (vec![], vec![], 0);
    for id in &tasks {
        let Some(task) = task(db, id)? else { continue };
        let end = if task.ended() { ended_at(db, id, &task)? } else { None };
        if task.delivered() {
            ended += 1;
            change(delivered_at(db, id, &task)?);
        }
        // The card: where its newest route to it put it; for a route that put
        // none (YN-212 C3), the section the task's card key holds, bound to
        // the task: none until its first card is written.
        let route = rows.iter().rev().find(|row| to_card(row) && row.task_id.as_deref() == Some(id.as_str()));
        let card = match (route.and_then(|row| row.section_id), route.and_then(|row| row.card_key.as_deref())) {
            (Some(identity), _) => crate::project_brief::card_by_identity(db, project, identity)?,
            (None, Some(key)) => crate::project_brief::bound_card(db, project, key, id)?,
            (None, None) => None,
        };
        let section = route.and_then(|row| row.section_id).or(card.as_ref().map(|c| c.identity));
        let (progress_at, progress_by) = progress_written(db, id, &task)?;
        cards.push(json!({
            "sectionId":section,"key":card.as_ref().map(|c| c.key.clone()),"title":card.as_ref().map(|c| c.title.clone()),
            "live":card.as_ref().is_some_and(|c| c.live),
            "task":{"id":task.key,"status":task.status,"archived":task.archived_at.is_some(),
                "progress":clipped(&task.progress),"progressAt":progress_at,"progressBy":progress_by,"blocker":clipped(&task.blocker),
                "awaitsAcceptance":task.awaits && !task.ended()},
            "responsible":crate::project_brief::responsible_json(db, id)?,
            // Done, readable and confirmed are three facts (YN-208): the task's
            // status above, its result and deliverables here, the request's
            // confirmedAt below; none is read from another.
            "result":task.result,
            "deliverables":crate::collaboration_store::deliverables::shown(db, project, id)?,
            "prs":{"items":installed::task_pulls(db, id, installed)?},
        }));
        if first_request(db, id)? != Some(n) {
            continue;
        }
        for mut ask in crate::project_brief::asks_of(db, project, id)? {
            ask["kind"] = json!("ask");
            ask["task"] = json!(task.key);
            ask["cardSectionId"] = json!(section);
            lines.push(ask);
        }
        if task.ended() {
            let status = if matches!(task.status.as_str(), "done" | "cancelled") { task.status.as_str() } else { "archived" };
            lines.push(json!({"kind":"done","task":task.key,"status":status,"at":end,"cardSectionId":section,
                "title":card.as_ref().map(|c| c.title.clone())}));
        }
    }
    lines.sort_by(|a, b| a["at"].as_str().unwrap_or_default().cmp(b["at"].as_str().unwrap_or_default()));
    let count = cards.len();
    shown["state"] = json!(settle(db, request, &rows, count, ended, changed.as_deref(), confirmed)?);
    shown["confirmedAt"] = json!(confirmed);
    let round = round(db, request, &rows, count)?;
    shown["deliveredAt"] = json!(round.delivered);
    shown["reopenedBy"] = json!(round.reopened_by);
    // What its newest delivery suggests the user may follow up (R-72), as Needs you reads it.
    shown["suggestedFollowUps"] = round.suggested;
    shown["progress"] = json!({"cards":count,"ended":ended});
    shown["cards"] = json!(cards);
    shown["lines"] = json!(lines);
    Ok(())
}

/// A request's state from its cards (`count`, `ended` of them) and its newest
/// change, as `show` says it: waiting, doing, ended, answered, or done.
fn settle(db: &Connection, request: &str, rows: &[RouteRow], count: usize, ended: usize, changed: Option<&str>,
    confirmed: Option<&str>) -> Result<&'static str> {
    let state = match (count, ended) {
        (0, _) if answered(db, request, rows)? => "answered",
        (0, _) => "waiting",
        (count, ended) if ended == count => "ended",
        _ => "doing",
    };
    let confirmed_since = confirmed_since(db, confirmed)?;
    let done = matches!(state, "ended" | "answered") && confirmed_since.is_some() && confirmed_since.as_deref() >= changed;
    Ok(if done { "done" } else { state })
}

/// A request's state as `show` says it, and its newest change, read from the
/// same facts without its cards (YN-241): Home's Needs you weighs a request
/// by it, so Needs you and the request's own page never disagree.
pub(super) struct Standing {
    pub state: &'static str,
    /// Its newest change: a note, a follow-up, a route, a card's task that ended.
    pub changed: Option<String>,
    /// The tasks of its cards, each once, in the order of its routes.
    pub tasks: Vec<String>,
    /// Its newest delivery and the follow-up after it, as `show` says them.
    pub round: Round,
}

pub(super) fn standing(db: &Connection, request: &str, confirmed: Option<&str>) -> Result<Standing> {
    let mut changed: Option<String> = None;
    let mut change = |at: Option<String>| {
        if at.as_deref() > changed.as_deref() {
            changed = at;
        }
    };
    // As `show`: a follow-up opened as a request of its own, and a note answering only such, change nothing (YN-248 ③).
    let (note, reply) = super::split::newest_change(db, request)?;
    change(note);
    change(reply);
    let rows = routes::of_request(db, request)?;
    for row in rows.iter().filter(|row| row.state == routes::DONE) {
        change(Some(row.at.clone()));
    }
    let tasks = tasks(&rows);
    let (mut count, mut ended) = (0, 0);
    for id in &tasks {
        let Some(task) = task(db, id)? else { continue };
        count += 1;
        if task.delivered() {
            ended += 1;
            change(delivered_at(db, id, &task)?);
        }
    }
    let state = settle(db, request, &rows, count, ended, changed.as_deref(), confirmed)?;
    let round = round(db, request, &rows, count)?;
    Ok(Standing { state, changed, tasks, round })
}

/// A request's newest delivery, and the user's follow-up after it (YN-241,
/// R-61). A follow-up the user wrote while the request was settled (`settled`:
/// every card's task ended, or answered with no card, confirmed or not)
/// takes back what was delivered before it, whatever the front desk then
/// replies or a card says, until something new is delivered for it; no Agent
/// has to change a task, deliver or reply for that. One written while its
/// work went on takes nothing back: the request is the user's to accept once
/// it settles, however its tasks end (archived alone, or with no status
/// change on record), and a later follow-up while it waits takes it back
/// again (the Lead on YN-241, 13205). With no card (the direct answer,
/// `answered`, YN-136): its answer routes, and a note of the front desk's
/// that answers the user's newest follow-up (`replyTo` names it, R-45) as
/// the answer to that round; a note naming none, or only earlier follow-ups,
/// is no answer to it (the Lead, 13127). Work to do goes to a card, and the
/// request is then one with cards. With cards, delivered is only what Core
/// records as done: an answer route; of each card whose task ended, when it
/// was set done or cancelled (setting it to the status it already had
/// delivers nothing new, and setting it done from a result waiting for the
/// user counts as that result, R-86) and a result submitted as done; and of
/// each card whose result waits for the user with nobody to review it
/// first, that result (R-86 ①; set done by its holder after a follow-up
/// that came since that result, the write itself delivers). A follow-up
/// the front desk answered as a
/// question alone (`answerOnly`, R-86 ③) takes back nothing: the delivery
/// before it stands as it was, unless another follow-up takes it back. A
/// note or a reply to a follow-up (an "I'll redo it" as much as any), a
/// report, a result in the meantime, a route joining a task that ended
/// before, archiving a task, a message delivered again, or the user's page
/// read again delivers nothing (the Lead on YN-241, 13108).
pub(super) struct Round {
    pub delivered: Option<String>,
    /// The newest follow-up not answered as a question alone, by number,
    /// when one written while the request was settled came after
    /// `delivered` and was not answered so.
    pub reopened_by: Option<i64>,
    /// What the delivery at `delivered` suggests the user may follow up
    /// (suggested.rs, R-72), or null: none while `reopened_by` takes it back.
    pub suggested: Value,
}

fn round(db: &Connection, request: &str, rows: &[RouteRow], count: usize) -> Result<Round> {
    let mut delivered: Option<String> = None;
    // Each delivery with what it suggests: the newest one's are the round's (at the same time, one that suggests some).
    let mut suggested = Value::Null;
    let mut deliver = |at: Option<String>, with: Value| {
        if at.as_deref() > delivered.as_deref() {
            delivered = at;
            suggested = with;
        } else if at.is_some() && at == delivered && suggested.is_null() {
            suggested = with;
        }
    };
    // The user's follow-ups, newest first, each with whether the request was settled when it came, as Core kept it
    // (NULL for one kept before it did). One opened as a request of its own (YN-248 ③) is that request's: it takes
    // back nothing here.
    let replies: Vec<(i64, String, Option<bool>)> = db
        .prepare_cached(&format!("SELECT n,at,settled FROM project_request_replies r WHERE r.request_id=?1 AND NOT {} ORDER BY n DESC",
            super::split::opened("r")))?
        .query_map([request], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let latest = replies.first().map(|(m, _, _)| *m);
    // Those the front desk said it answered as questions alone (R-86 ③) take nothing back: the newest of the rest is
    // the round's.
    let answered = answered_only(db, request)?;
    let open = replies.iter().find(|(m, _, _)| !answered.contains(m));
    let followed = open.map(|(_, at, _)| at.clone());
    let mut answers = rows.iter().filter(|row| row.state == routes::DONE && row.kind == routes::ANSWER).peekable();
    if count == 0 && answers.peek().is_some() {
        if let Some(m) = latest {
            if let Some((at, with)) = super::suggested::reply_answer(db, request, m)? {
                deliver(Some(at), with);
            }
        }
    }
    for row in answers {
        deliver(Some(row.at.clone()), super::suggested::of_answer(db, request, &row.at)?);
    }
    if count > 0 {
        for id in tasks(rows) {
            let Some(task) = task(db, &id)? else { continue };
            if !task.delivered() {
                continue;
            }
            // Its result's, set done then or after: only one written after the user's newest follow-up.
            let with = super::suggested::of_task(db, request, &id, &task.key, followed.as_deref())?;
            // Waiting for the user with nobody to review it first (R-86 ①): its result delivered it.
            if !task.ended() {
                deliver(task.awaits_since(), with);
                continue;
            }
            deliver(set_ended(db, &id, &task)?.map(|ended| ended.delivered_to(followed.as_deref())), with.clone());
            if let Some(result) = task.result.as_ref().filter(|result| result["status"] == "done") {
                deliver(result["reportedAt"].as_str().map(str::to_owned), with);
            }
        }
    }
    // Taken back by the newest follow-up after that delivery that came while the request was settled, but one the
    // front desk answered as a question alone (R-86 ③).
    let mut reopened_by = None;
    for (m, at, settled) in &replies {
        if delivered.as_deref() >= Some(at.as_str()) || answered.contains(m) {
            continue;
        }
        let took = match settled {
            Some(settled) => *settled,
            None => settled_then(db, request, rows, *m, at)?,
        };
        if took {
            reopened_by = open.map(|(m, _, _)| *m);
            break;
        }
    }
    let suggested = if reopened_by.is_some() { Value::Null } else { suggested };
    Ok(Round { delivered, reopened_by, suggested })
}

/// The follow-ups the front desk answered as questions alone (project_route
/// `answerOnly`, R-86 ③), by number: a note so declared names them in
/// `replyTo`. Such a follow-up takes back nothing the request delivered
/// before it; one the front desk answered otherwise, or not yet, still does.
pub(super) fn answered_only(db: &Connection, request: &str) -> Result<Vec<i64>> {
    Ok(db
        .prepare_cached(
            "SELECT DISTINCT j.value FROM project_request_notes n, json_each(n.reply_to) j
             WHERE n.request_id=?1 AND n.answer_only=1 AND n.reply_to IS NOT NULL",
        )?
        .query_map([request], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?)
}

/// Whether the request is settled now, as `show` says it: ended, answered or
/// done. Core keeps it with each follow-up the user writes (`settled`).
pub(super) fn settled(db: &Connection, request: &str, confirmed: Option<&str>) -> Result<bool> {
    Ok(matches!(standing(db, request, confirmed)?.state, "ended" | "answered" | "done"))
}

/// Whether the request was settled when the user wrote follow-up #`m` at
/// `at`, for a follow-up kept before Core recorded it (`settled` NULL), from
/// what the records tell of that time. With a card routed by then, each such
/// card's task had ended: archived by then, or done or cancelled now with no
/// change of its status recorded since (so one set done before its activity
/// recorded it counts as well). With none, it was answered (YN-136): an
/// answer route by then, and the front desk's newest note by then after the
/// follow-up before. What the records cannot tell counts as not settled:
/// such a follow-up takes nothing back, as none did before R-61.
fn settled_then(db: &Connection, request: &str, rows: &[RouteRow], m: i64, at: &str) -> Result<bool> {
    let then: Vec<RouteRow> = rows.iter().filter(|row| row.at.as_str() <= at).cloned().collect();
    let mut cards = 0;
    for id in tasks(&then) {
        let Some(task) = task(db, &id)? else { continue };
        cards += 1;
        let ended = task.archived_at.as_deref().is_some_and(|archived| archived <= at)
            || (matches!(task.status.as_str(), "done" | "cancelled") && !status_set_after(db, &id, at)?);
        if !ended {
            return Ok(false);
        }
    }
    if cards > 0 {
        return Ok(true);
    }
    if !then.iter().any(|row| row.state == routes::DONE && row.kind == routes::ANSWER) {
        return Ok(false);
    }
    let note: Option<String> =
        db.query_row("SELECT MAX(at) FROM project_request_notes WHERE request_id=?1 AND at<=?2", params![request, at], |r| r.get(0))?;
    let before: Option<String> =
        db.query_row("SELECT MAX(at) FROM project_request_replies WHERE request_id=?1 AND n<?2", params![request, m], |r| r.get(0))?;
    Ok(match (note, before) {
        (Some(note), Some(before)) => note > before,
        (Some(_), None) => true,
        (None, _) => false,
    })
}

/// Whether the task's activity records a change of its status after `at`.
fn status_set_after(db: &Connection, id: &str, at: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM collaboration_task_activity WHERE task_id=?1
           AND json_type(data,'$.changes.status') IS NOT NULL AND json_extract(data,'$.at')>?2)",
        params![id, at],
        |r| r.get(0),
    )?)
}

/// Whether the task's card shows under request `n`: the lowest request
/// routed to it (`first_request`), as the page shows each card once.
pub(super) fn shown_under(db: &Connection, task: &str, n: i64) -> Result<bool> {
    Ok(first_request(db, task)? == Some(n))
}

/// Whether any request routed to the task's card: its Asks are then that
/// request's (`first_request`), whatever a proposal names.
pub(super) fn routed(db: &Connection, task: &str) -> Result<bool> {
    Ok(first_request(db, task)?.is_some())
}

/// The task's key as it is shown now (its Project's key and number).
pub(super) fn task_key(db: &Connection, task: &str) -> String {
    crate::collaboration_store::task_shown(db, task)
}

/// Since when a settled request counts as confirmed (YN-184): the user's
/// confirmation, or, for one settled before this Core first asked for
/// confirmations, that time (`CONFIRM_FROM`), whichever is later. All are
/// model::now()'s, compared as text as `lines` are.
pub(super) fn confirmed_since(db: &Connection, confirmed: Option<&str>) -> Result<Option<String>> {
    let from: Option<String> = db.query_row("SELECT value FROM workspace_meta WHERE key=?1", [CONFIRM_FROM], |r| r.get(0)).optional()?;
    Ok(from.into_iter().chain(confirmed.map(str::to_owned)).max())
}

/// A request with no card is answered (YN-136) when the front desk answered
/// it with an answer route and the user said nothing more after its newest
/// note: a follow-up reopens it for the front desk, and the front desk's next
/// note (a new answer, an identical one being no new note) settles it again.
/// Both times are model::now()'s, compared as text as `lines` are.
fn answered(db: &Connection, request: &str, rows: &[RouteRow]) -> Result<bool> {
    if !rows.iter().any(|row| row.kind == routes::ANSWER && row.state == routes::DONE) {
        return Ok(false);
    }
    // A follow-up opened as a request of its own (YN-248 ③) is no word more here, and the note answering only such
    // answers nothing else.
    let (note, reply) = super::split::newest_change(db, request)?;
    Ok(match (note, reply) {
        (Some(note), Some(reply)) => note > reply,
        (Some(_), None) => true,
        (None, _) => false,
    })
}

/// The front desk's notes, oldest first: each by its number, with the
/// follow-ups it answers (`replyTo`, R-45) by theirs, or null for a note
/// that named none (every note from before replyTo), `answerOnly: true`
/// for one that answered them as questions alone (R-86 ③), and `detail`
/// for one with the whole answer under it (R-118, detail.rs `shown`), its
/// Ask's link read as that Ask stands now. Only the request's page (Home)
/// reads these.
fn notes(db: &Connection, project: &str, request: &str) -> Result<Vec<Value>> {
    type Row = (i64, String, String, String, Option<String>, bool, Option<String>);
    let rows = db
        .prepare_cached(
            "SELECT n,note,by_agent_id,at,reply_to,COALESCE(answer_only,0)=1,detail FROM project_request_notes WHERE request_id=?1 ORDER BY n",
        )?
        .query_map([request], |r| Ok::<Row, _>((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    // The request's Asks, read once, and only for a note that links one.
    let mut asks: Option<Vec<Value>> = None;
    let mut read_asks = || -> Result<Vec<Value>> {
        if asks.is_none() {
            asks = Some(super::detail::asks(db, project, request)?);
        }
        Ok(asks.clone().unwrap_or_default())
    };
    rows.into_iter()
        .map(|(n, note, by, at, reply_to, answer_only, detail)| {
            let reply_to: Value = reply_to.map(|raw| serde_json::from_str(&raw)).transpose()?.unwrap_or(Value::Null);
            let mut shown = json!({"n":n,"note":note,"by":routes::agent(db, &by)?,"at":at,"replyTo":reply_to});
            if answer_only {
                shown["answerOnly"] = json!(true);
            }
            if let Some(detail) = detail.map(|raw| super::detail::shown(&raw, &mut read_asks)).transpose()?.flatten() {
                shown["detail"] = detail;
            }
            Ok(shown)
        })
        .collect()
}

/// `card.handoffs` (YN-86 §4.3, §4.5) of the task's card: the requests
/// routed to it (`merged`: joined to it by an existing route), each once by
/// number, and what happened to it, oldest first: its routes and the user's
/// reassignments. None when no route came to it. Never the user's words:
/// `messageId` is the request's own, for the page to find them.
pub(crate) fn handoffs(db: &Connection, task: &str) -> Result<Option<Value>> {
    let rows = routes::of_task(db, task)?;
    if rows.is_empty() {
        return Ok(None);
    }
    let events = rows.iter().map(|row| routes::json(db, row)).collect::<Result<Vec<_>>>()?;
    Ok(Some(json!({"requests":routed_requests(db, &rows)?,"events":events})))
}

/// The requests `rows` (a task's routes) put on its card, each once by
/// number, oldest first: {n, title, at, merged, messageId}.
fn routed_requests(db: &Connection, rows: &[RouteRow]) -> Result<Vec<Value>> {
    let mut requests: Vec<Value> = Vec::new();
    for row in rows {
        let Some(request) = row.request_id.as_deref().filter(|_| to_card(row)) else { continue };
        let found: Option<(i64, Option<String>, String, String)> = db
            .query_row(
                "SELECT n,title,created_at,message_id FROM project_requests WHERE id=?1",
                params![request],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        let Some((n, title, at, message)) = found else { continue };
        if requests.iter().any(|shown| shown["n"] == n) {
            continue;
        }
        requests.push(json!({"n":n,"title":title,"at":at,"merged":row.kind == routes::EXISTING,"messageId":message}));
    }
    Ok(requests)
}

/// The requests routed to a task's card (YN-248 ④), as task_get's current
/// view lists them: {n, title} each once, oldest first; [] when none came
/// to it. The same as its card's handoffs, without what happened to them.
pub(crate) fn task_requests(db: &Connection, task: &str) -> Result<Vec<Value>> {
    let requests = routed_requests(db, &routes::of_task(db, task)?)?;
    Ok(requests.into_iter().map(|r| json!({"n":r["n"],"title":r["title"]})).collect())
}

/// One card's task as a task write's receipt names what a request waits on
/// (R-86 ②, receipt.rs): its key and status, whether it delivered (ended,
/// or awaits the user), and, for one whose result went to an Agent to
/// review first (a lead's executor, or a member the front desk routed it
/// to), that Agent, as the result's notification names it.
pub(super) struct CardState {
    pub id: String,
    pub key: String,
    pub status: String,
    pub delivered: bool,
    pub reviewer: Option<Value>,
}

/// The cards' tasks `tasks` (internal IDs) as `CardState`s, in order.
pub(super) fn card_states(db: &Connection, tasks: &[String]) -> Result<Vec<CardState>> {
    let mut states = vec![];
    for id in tasks {
        let Some(task) = task(db, id)? else { continue };
        let reviewer = if task.status == "review" && !task.awaits {
            db.query_row(
                "SELECT json_extract(data,'$.result.notification.recipient') FROM collaboration_tasks
                 WHERE id=?1 AND json_extract(data,'$.result.status')='review'",
                [id],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten()
            .map(|raw| serde_json::from_str::<Value>(&raw))
            .transpose()?
        } else {
            None
        };
        states.push(CardState { id: id.clone(), delivered: task.delivered(), key: task.key, status: task.status, reviewer });
    }
    Ok(states)
}

/// A card's task as a request's closing weighs it (R-124, closing.rs): None
/// when Core has no such task; else when it delivered, as `standing` counts
/// it (`delivered_at`), or None while it has not.
pub(super) fn delivered_of(db: &Connection, id: &str) -> Result<Option<Option<String>>> {
    let Some(task) = task(db, id)? else { return Ok(None) };
    if !task.delivered() {
        return Ok(Some(None));
    }
    Ok(Some(delivered_at(db, id, &task)?))
}
