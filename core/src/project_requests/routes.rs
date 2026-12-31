//! `project_route` (YN-86 §4.2, §4.3; slice S3a-2): the front desk routes
//! the user's request R-n to cards, or answers it in its note with no card
//! (YN-136), as one recorded step. Only the Project's
//! front desk calls it (front_desk.rs: the lead the user chose, else the
//! only lead), and it does nothing the front desk could not do itself: each
//! route is the front desk's own task_create, task_dispatch, brief_update and
//! peer_send, so every check of those applies as it would to the front desk
//! (a dispatch from a template is a lead's; the user's templates and routing
//! choose the executor; the Brief's rules decide the card). Core adds only
//! what it copies from the record: the user's words, byte for byte.
//!
//! Each route is kept by (request, index): the same route again is the same
//! route, done once; one that failed is tried again where it stopped; a
//! different one at a recorded index is refused. One route failing never
//! undoes another.
use super::{files_refused, front_desk, images_refused, message, request_row, send, Request, ORIGIN, REQUEST};
use crate::{commit_sha::{self, Form}, model::MessageInput, store::Store, workspace::Workspace};
use anyhow::{bail, ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::sync::Arc;

pub(crate) const TOOL: &str = "project_route";

/// Route kinds: a new card, an existing card, the front desk's answer with
/// no card (YN-136), and the user's reassignment of a card (reassign.rs).
pub(super) const CARD: &str = "card";
pub(super) const EXISTING: &str = "existing";
pub(super) const ANSWER: &str = "answer";
pub(super) const REASSIGN: &str = "reassign";

/// Route states: recorded and not finished, finished, and stopped by an
/// error (tried again by the same route).
pub(super) const PENDING: &str = "pending";
pub(super) const DONE: &str = "done";
pub(super) const FAILED: &str = "failed";

/// Routes in one request: routes [Route, …1..6] (YN-86 §4.2).
const MAX_ROUTES: usize = 6;

/// title, note and why, in characters as the Brief's validator counts a
/// section's title (UTF-16 units): a card's title is a section's title
/// (project_brief/mod.rs, maxLength 120), and note and why are one short line
/// each beside it (YN-86 §4.1, §4.3).
pub(super) const MAX_LINE: usize = 120;

/// Runs on every open, after project_requests' tables: idempotent.
pub(super) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS project_routes(
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            request_id TEXT REFERENCES project_requests(id) ON DELETE CASCADE,
            idx INTEGER,
            client_id TEXT,
            kind TEXT NOT NULL,
            input TEXT NOT NULL,
            task_id TEXT,
            section_id INTEGER,
            card_key TEXT,
            target_agent_id TEXT,
            from_agent_id TEXT,
            why TEXT NOT NULL,
            by_agent_id TEXT,
            at TEXT NOT NULL,
            state TEXT NOT NULL,
            error TEXT,
            UNIQUE(request_id, idx),
            UNIQUE(project_id, client_id));
        CREATE INDEX IF NOT EXISTS project_routes_task ON project_routes(task_id);
        CREATE TABLE IF NOT EXISTS project_request_notes(
            request_id TEXT NOT NULL REFERENCES project_requests(id) ON DELETE CASCADE,
            n INTEGER NOT NULL,
            note TEXT NOT NULL,
            by_agent_id TEXT NOT NULL,
            at TEXT NOT NULL,
            PRIMARY KEY(request_id, n));
        DELETE FROM project_routes WHERE project_id NOT IN (SELECT id FROM projects)
            OR (request_id IS NOT NULL AND request_id NOT IN (SELECT id FROM project_requests));
        DELETE FROM project_request_notes WHERE request_id NOT IN (SELECT id FROM project_requests);",
    )?;
    // attachments: the request's images and files a route owes the Agent
    // answering for its card, which had not started when it was routed
    // (YN-173, owed.rs): NULL when nothing is owed, else owed, sent, gone or
    // failed; attachments_note is its tries, last try and error, as JSON.
    // Older Cores ignore both columns.
    for column in ["attachments", "attachments_note"] {
        let has: bool = db.query_row(
            &format!("SELECT EXISTS(SELECT 1 FROM pragma_table_info('project_routes') WHERE name='{column}')"), [], |r| r.get(0))?;
        if !has {
            db.execute_batch(&format!("ALTER TABLE project_routes ADD COLUMN {column} TEXT"))?;
        }
    }
    db.execute_batch("CREATE INDEX IF NOT EXISTS project_routes_owed ON project_routes(at) WHERE attachments='owed';")?;
    // reply_to (R-45): the follow-ups a note answers, by their numbers, as a
    // JSON array; NULL for a note that named none, as every note before it
    // did. Older Cores ignore it.
    let has: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('project_request_notes') WHERE name='reply_to')", [], |r| r.get(0))?;
    if !has {
        db.execute_batch("ALTER TABLE project_request_notes ADD COLUMN reply_to TEXT")?;
    }
    // suggested (R-72): what an answer's note suggests the user may follow up,
    // as a JSON list of its items (suggested.rs); NULL for none, as every note
    // before it. Older Cores ignore it.
    let has: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('project_request_notes') WHERE name='suggested')", [], |r| r.get(0))?;
    if !has {
        db.execute_batch("ALTER TABLE project_request_notes ADD COLUMN suggested TEXT")?;
    }
    // answer_only (R-86 ③): 1 for a note the front desk declared answers its
    // follow-ups (reply_to) as questions alone, so they take back nothing
    // the request delivered (progress.rs `round`); NULL for any other, as
    // every note before it. Older Cores ignore it.
    let has: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('project_request_notes') WHERE name='answer_only')", [], |r| r.get(0))?;
    if !has {
        db.execute_batch("ALTER TABLE project_request_notes ADD COLUMN answer_only INTEGER")?;
    }
    // detail (R-118, detail.rs): the whole answer under a note, as JSON;
    // NULL for a note without one, as every note before it. Older Cores
    // ignore it.
    let has: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('project_request_notes') WHERE name='detail')", [], |r| r.get(0))?;
    if !has {
        db.execute_batch("ALTER TABLE project_request_notes ADD COLUMN detail TEXT")?;
    }
    Ok(())
}

pub(crate) fn tool_definition() -> Value {
    let line = |what: &str| json!({"type":"string","minLength":1,"maxLength":MAX_LINE,"description":what});
    json!({
        "name":TOOL,
        "description":"For your Project's front desk only: route the user's request R-n to cards, or answer it, as one recorded step. Core copies the user's words byte for byte into each new task and hand-off message; you add only title, note and why. Each route is done once per (request, index): sent again, none is done twice (a failed one resumes), so a repeat only changes the title. To answer follow-ups only: request, note, replyTo. A follow-up the user wants as its own request: request, note, splitFollowUp. Routes, in order, one failing undoing none:\n- card + executor {templateId, tier?, machineId?}, materials?, body?: a new task, dispatched to a new executor as your own task_create and task_dispatch would (the user's templates and routing apply; materials and body go to that dispatch only, checked before the route is recorded), then its card key: the task's key in lowercase, where its executor writes the card. For code, give materials.worktree (made inside the Project's folder), a full baseSha and repositoryId, else it starts in the Project's folder (yuzuno_guide topic delivery);\n- card + agentId: a new task and card for an open member of the Project (yourself: no message);\n- existing + cardKey: the request joins that task's card, live or not written yet; its words go to the Agent answering for it;\n- answer: no task, no card: your note is the whole answer, and the request closes itself. Only for a question you answer now in one or two sentences from what you already know (a state, a result, where something is). Never for work (code, a fix, a setting, research, design, a review, a release) or a choice the user must make: route those to cards. When unsure, make a card.\nWhere: development coordination (code, merges, releases, across cards) to the standing lead's card (existing, or card + agentId); research, design, comparison or audit to card + executor (templates investigation, design, decision-memo); the same matter as an existing card: existing, saying why. Do not research or design yourself; routing to yourself is recorded too.",
        "inputSchema":{"type":"object","additionalProperties":false,"required":["request","note"],"properties":{
            "request":{"type":"string","description":"R-12, as Core's message names the request."},
            "title":line("With routes: a short phrase, like a task title, saying what the request is; not the user's words, not where it goes. \
                The user knows the request by it. Left out with replyTo alone: the title stays."),
            "note":line("Your reply in the user's conversation, one or two short sentences."),
            "replyTo":{"type":"array","minItems":1,"uniqueItems":true,"items":{"type":"integer","minimum":1},
                "description":"The user's follow-ups your note answers, by number, as Core's message names each (follow-up #m): every one must be \
                    this request's, or nothing is done. The user's page shows your note as their answer. With replyTo, title and routes may be \
                    left out: the call then only adds your answer, and no route is done, sent again or retried. Leave replyTo out for a note \
                    that answers none; a card, result or report is no answer. A follow-up after the request's work ended takes back what it delivered: \
                    only something new delivered (a task of it set done or cancelled, or a result nobody reviews first, or an answer \
                    route) makes it the user's to accept again, never your reply or a route joining a task that ended before, unless \
                    answerOnly; with no card, a reply naming the newest follow-up is its answer."},
            "answerOnly":{"type":"boolean","description":"With replyTo alone: true when your note fully answers those follow-ups as \
                questions (why, how, where) that ask for no change. They then take back nothing: the delivery before them stands as \
                it was, same result and time (the user's to accept, or closed on its own if it was), unless another follow-up still \
                waits for work. Never for a \
                follow-up asking for a change or redo, or for \"I'll fix it\": leave it out, and the work's next delivery brings the \
                request back. The user's page shows your note was declared an answer only."},
            "splitFollowUp":{"type":"integer","minimum":1,"description":"Only when the user asks, in follow-up #m of this request, for it \
                to be a request of its own: its number m. Core opens the Project's next request with that follow-up's words, images and \
                files as the user wrote them, links the two both ways (on the user's page too), sends it to you as a request to route or \
                answer, and keeps your note here as the reply to #m. #m then takes back nothing this request delivered. Goes with request \
                and note alone; the same follow-up again finds the request it opened, never a second."},
            "detail":detail_schema(),
            "suggestedFollowUps":crate::collaboration_store::suggested_follow_ups::answer_schema(),
            "routes":{"type":"array","minItems":1,"maxItems":MAX_ROUTES,"description":"Required, with title, unless replyTo answers \
                follow-ups alone, or splitFollowUp opens one as its own request.","items":{"type":"object","additionalProperties":false,"required":["kind","why"],"properties":{
                "kind":{"type":"string","enum":[CARD,EXISTING,ANSWER]},
                "why":line("Why this route: shown with it to the user and sent to who takes it."),
                "title":line("card: the new task's and card's title; at most 300 bytes in UTF-8, as a task's title."),
                "shortName":{"type":"string","minLength":1,"maxLength":crate::collaboration_store::SHORT_NAME_CHARS,"description":"card: the task's short name, as task_create's."},
                "executor":{"type":"object","additionalProperties":false,"required":["templateId"],"properties":{
                    "templateId":{"type":"string"},"tier":{"type":"string","enum":crate::executor_templates::TIERS},"machineId":{"type":"string"}}},
                "materials":materials_schema(),
                "body":{"type":"string","description":"card + executor: its dispatch's additional instructions, as task_dispatch's body; at most 16384 bytes in UTF-8."},
                "agentId":{"type":"string","description":"card: an open member of the Project, not an executor."},
                "cardKey":{"type":"string","description":"existing: the card's section key, its task's key in lowercase."}}}}}}
    })
}

/// A note's detail (R-118, detail.rs). Its rules are said here, not in the
/// tool's description, which has no room left.
fn detail_schema() -> Value {
    use super::detail::{DISPLAY, MAX_CHARS, MAX_NUMBER, MAX_POINTS, MAX_UI_BYTES, MAX_UI_COMPONENTS};
    let markdown = |what: &str| json!({"type":"string","minLength":1,"description":what});
    json!({"type":"object","additionalProperties":false,
        "description":format!("Optional: only when one or two sentences cannot carry the answer. The whole answer under your note, which \
            the user opens in place on the request's card; only Home reads it (no receipt, task, message or mail repeats it), so your \
            chat needs a sentence only. note still states the conclusion, and with points the numbers you recommend. At least one of \
            text, points and ui; text and the points' titles and texts at most {MAX_CHARS} characters together. Research or data to \
            keep, anything the user acts in, or more is a report. A choice or approval is an Ask: open it under a card of this \
            request first, then name it in ask. Sent again with the same note (and replyTo), the note recorded first keeps its detail."),
        "properties":{
            "text":markdown("Markdown, shown first."),
            "points":{"type":"array","minItems":1,"maxItems":MAX_POINTS,"description":"What the user decides by, each by the number \
                they answer with: keep the numbers an earlier reply gave the same items. Shown in the order of n.",
                "items":{"type":"object","additionalProperties":false,"required":["n","title","text"],"properties":{
                    "n":{"type":"integer","minimum":1,"maximum":MAX_NUMBER},
                    "title":{"type":"string","minLength":1,"maxLength":MAX_LINE},
                    "verdict":{"type":"string","enum":["yes","later","no"],"description":"What you recommend: do it, later, or not."},
                    "text":markdown("Markdown: what it is for and what it costs.")}}},
            "ui":{"type":"object","description":format!("One small display-only yuzuno-ui spec {{root, elements}}, as a reply's block \
                (yuzuno_guide topic results): {}; at most {MAX_UI_COMPONENTS} components and {MAX_UI_BYTES} bytes. Checked by the \
                result validator; one it cannot check is left out, the reply kept.", DISPLAY.join(", "))},
            "ask":{"type":"string","description":"The key of an open Ask on one of this request's cards where the decision is made, \
                linked to its current round. One Core cannot link is left out, the reply kept."}}})
}

/// A card route's materials (YN-135): task_dispatch's, except that baseSha
/// and headSha are full SHAs (`materials`).
fn materials_schema() -> Value {
    let mut schema = crate::collaboration_store::materials_schema();
    for (key, purpose) in [("baseSha", "The commit the work starts from."), ("headSha", "The commit to deliver or review.")] {
        schema["properties"][key] = commit_sha::schema(Form::Any, true, &format!("{purpose} Core asks GitHub in repositoryId \
            before the route is recorded: one that is no commit there refuses the call."));
    }
    schema
}

/// The longest additional instructions of a dispatch, in UTF-8 bytes, as
/// its materials take task_dispatch's body (dispatch_materials.rs).
const MAX_BODY: usize = 16_384;

/// A route as kept.
#[derive(Clone, Debug)]
pub(super) struct RouteRow {
    pub id: String,
    pub request_id: Option<String>,
    pub idx: Option<i64>,
    pub kind: String,
    /// The route as given, checked (`route`): what a repeat must equal.
    pub input: Value,
    pub task_id: Option<String>,
    pub section_id: Option<i64>,
    pub card_key: Option<String>,
    pub target_agent_id: Option<String>,
    /// A reassignment's earlier responsible Agent.
    pub from_agent_id: Option<String>,
    pub why: String,
    /// The front desk that routed it; None for the user.
    pub by_agent_id: Option<String>,
    pub at: String,
    pub state: String,
    pub error: Option<String>,
    /// What it owes of the request's images and files (YN-173, owed.rs):
    /// none, or owed, sent, gone or failed.
    pub attachments: Option<String>,
    /// Its tries, last try and error, while owed or once it failed.
    pub attachments_note: Option<Value>,
}

const ROUTE: &str = "id,request_id,idx,kind,input,task_id,section_id,card_key,target_agent_id,from_agent_id,why,by_agent_id,at,state,error,\
    attachments,attachments_note";

fn route_row(r: &rusqlite::Row) -> rusqlite::Result<RouteRow> {
    Ok(RouteRow {
        id: r.get(0)?,
        request_id: r.get(1)?,
        idx: r.get(2)?,
        kind: r.get(3)?,
        input: serde_json::from_str(&r.get::<_, String>(4)?).unwrap_or(Value::Null),
        task_id: r.get(5)?,
        section_id: r.get(6)?,
        card_key: r.get(7)?,
        target_agent_id: r.get(8)?,
        from_agent_id: r.get(9)?,
        why: r.get(10)?,
        by_agent_id: r.get(11)?,
        at: r.get(12)?,
        state: r.get(13)?,
        error: r.get(14)?,
        attachments: r.get(15)?,
        attachments_note: r.get::<_, Option<String>>(16)?.and_then(|raw| serde_json::from_str(&raw).ok()),
    })
}

pub(super) fn rows(db: &Connection, condition: &str, values: impl rusqlite::Params) -> Result<Vec<RouteRow>> {
    Ok(db
        .prepare_cached(&format!("SELECT {ROUTE} FROM project_routes WHERE {condition}"))?
        .query_map(values, route_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}

/// A request's routes, by index.
pub(super) fn of_request(db: &Connection, request: &str) -> Result<Vec<RouteRow>> {
    rows(db, "request_id=?1 ORDER BY idx", [request])
}

/// What came to a task's card, oldest first: the routes that put requests
/// on it and the user's reassignments of it, finished.
pub(super) fn of_task(db: &Connection, task: &str) -> Result<Vec<RouteRow>> {
    rows(db, "task_id=?1 AND state='done' ORDER BY at, rowid", [task])
}

/// The user's finished reassignments of a task's card, oldest first.
pub(super) fn reassignments(db: &Connection, task: &str) -> Result<Vec<RouteRow>> {
    rows(db, "task_id=?1 AND kind='reassign' AND state='done' ORDER BY at, rowid", [task])
}

/// An Agent as a route names it: its ID and name (empty once deleted).
pub(super) fn agent(db: &Connection, id: &str) -> Result<Value> {
    let name: Option<String> = db
        .query_row("SELECT json_extract(data,'$.agent.name') FROM agents WHERE id=?1", [id], |r| r.get(0))
        .optional()?
        .flatten();
    Ok(json!({"agentId":id,"name":name.unwrap_or_default()}))
}

/// A route as the Project's page and a card's handoffs show it: what kind,
/// who made it (null: the user) and who it went to, why, its card and task,
/// and how it stands. Never the user's words.
pub(super) fn json(db: &Connection, row: &RouteRow) -> Result<Value> {
    let request: Option<i64> = match &row.request_id {
        Some(id) => db.query_row("SELECT n FROM project_requests WHERE id=?1", [id], |r| r.get(0)).optional()?,
        None => None,
    };
    let who = |id: &Option<String>| -> Result<Value> { id.as_deref().map(|id| agent(db, id)).transpose().map(|v| v.unwrap_or(Value::Null)) };
    let mut shown = json!({
        "kind":row.kind,"index":row.idx,"request":request,"at":row.at,"state":row.state,"why":row.why,
        "by":who(&row.by_agent_id)?,"to":who(&row.target_agent_id)?,
        "task":row.task_id.as_deref().map(|id| crate::collaboration_store::task_shown(db, id)),
        "cardKey":row.card_key,"sectionId":row.section_id,
    });
    if row.kind == CARD {
        shown["title"] = row.input["title"].clone();
    }
    if row.kind == REASSIGN {
        shown["from"] = who(&row.from_agent_id)?;
    }
    if let Some(error) = &row.error {
        shown["error"] = json!(error);
    }
    // Only a route that owed the request's images and files says how that
    // stands (YN-173): every other route is shown as before.
    if let Some(state) = &row.attachments {
        let mut attachments = json!({"state":state});
        if let Some(note) = &row.attachments_note {
            for key in ["tries", "error", "unsent"] {
                if !note[key].is_null() {
                    attachments[key] = note[key].clone();
                }
            }
        }
        shown["attachments"] = attachments;
    }
    Ok(shown)
}

/// One call, checked before anything is read or written.
#[derive(Clone, Debug)]
struct Call {
    n: i64,
    /// None for an answer alone (R-45): the request keeps its title.
    title: Option<String>,
    note: String,
    /// The follow-ups the note answers (R-45), by number, ascending, each
    /// once; None when it names none.
    reply_to: Option<Vec<i64>>,
    /// Each route as `route` checked it: what is kept and compared. Empty
    /// for an answer alone, which records no route and does none.
    routes: Vec<Value>,
    /// The follow-up the user asked to be a request of its own (YN-248 ③,
    /// split.rs), whose answer the note is (`reply_to` names it alone).
    split: Option<i64>,
    /// What this answer suggests the user may follow up (R-72), each item as
    /// kept; None for none. Only with an answer route, or as the answer to
    /// the newest follow-up of a request answered with no card (`record`).
    suggested: Option<Vec<String>>,
    /// The note answers its follow-ups (`reply_to`) as questions alone
    /// (R-86 ③): they take back nothing the request delivered. Only with
    /// replyTo alone.
    answer_only: bool,
    /// The whole answer under the note (R-118, detail.rs), as checked so far;
    /// None for a note alone. Never with a split.
    detail: Option<super::detail::Detail>,
}

/// A short line: not only blank, at most MAX_LINE characters once its
/// spaces at either end are gone, as it is kept.
fn line(input: &Value, field: &str, at: &str) -> Result<String> {
    let text = input.get(field).and_then(Value::as_str).with_context(|| format!("invalid_input: {at}{field} is required, as text"))?;
    let text = text.trim();
    ensure!(!text.is_empty(), "invalid_input: {at}{field} is empty; write it in a few words");
    let length = text.encode_utf16().count();
    ensure!(length <= MAX_LINE, "invalid_input: {at}{field} is {length} characters; at most {MAX_LINE}");
    Ok(text.to_owned())
}

/// R-12 (as Core's message names it), or its number.
fn request_number(value: Option<&Value>) -> Result<i64> {
    let number = match value {
        Some(Value::Number(n)) => n.as_i64(),
        Some(Value::String(text)) => {
            let text = text.trim();
            text.strip_prefix("R-").or_else(|| text.strip_prefix("r-")).unwrap_or(text).parse().ok()
        }
        _ => None,
    };
    number.filter(|n| *n > 0).context("invalid_input: request is a request's number as Core's message names it, e.g. R-12")
}

fn parse(input: &Value) -> Result<Call> {
    let object = input.as_object().context("invalid_input: expected an object")?;
    if let Some(key) = object.keys().find(|key| {
        !matches!(key.as_str(), "request" | "title" | "note" | "routes" | "replyTo" | "splitFollowUp" | "suggestedFollowUps" | "answerOnly" | "detail")
    }) {
        bail!("invalid_input: unknown argument {key}");
    }
    let n = request_number(input.get("request"))?;
    let suggested = match crate::collaboration_store::suggested_follow_ups::given(input.get("suggestedFollowUps"), "this answer")? {
        None => None,
        Some((request, items)) => {
            if let Some(m) = request.filter(|m| *m != n) {
                bail!("suggested_follow_ups_invalid: suggestedFollowUps.request is R-{m}; an answer's are for its own request, R-{n}: \
                    leave request out. Nothing was routed");
            }
            (!items.is_empty()).then_some(items)
        }
    };
    let answer_only = match input.get("answerOnly") {
        None => false,
        Some(given) => given.as_bool().with_context(|| format!("invalid_input: answerOnly is {given}; it is true or false"))?,
    };
    // A note answering follow-ups as questions alone (R-86 ③): with replyTo alone, never with routes or a split.
    if answer_only {
        ensure!(input.get("replyTo").is_some(),
            "invalid_input: answerOnly says which follow-ups your note answered as questions alone: name them in replyTo. Nothing was routed");
        if let Some(key) = ["title", "routes", "splitFollowUp", "suggestedFollowUps"].into_iter().find(|key| input.get(*key).is_some()) {
            bail!("invalid_input: answerOnly goes with request, note and replyTo alone, not {key}: a follow-up that asks for work is no \
                question alone, so route that work without answerOnly. Nothing was routed");
        }
    }
    // A follow-up opened as a request of its own (YN-248 ③): request, note
    // and splitFollowUp alone. The note answers that follow-up.
    if let Some(given) = input.get("splitFollowUp") {
        let m = given.as_i64().filter(|m| *m > 0)
            .with_context(|| format!("invalid_input: splitFollowUp is {given}; a follow-up's number is a whole number from 1"))?;
        if let Some(key) = ["title", "routes", "replyTo", "suggestedFollowUps", "detail"].into_iter().find(|key| input.get(*key).is_some()) {
            bail!("invalid_input: splitFollowUp goes with request and note alone, not {key}: route the new request with its own call once \
                it is open. Nothing was opened");
        }
        let note = line(input, "note", "")?;
        return Ok(Call { n, title: None, note, reply_to: Some(vec![m]), routes: vec![], split: Some(m), suggested: None, answer_only,
            detail: None });
    }
    let reply_to = reply_to(input.get("replyTo"))?;
    let detail = super::detail::parse(input.get("detail"))?;
    // An answer to follow-ups alone (R-45): request, note and replyTo, no
    // title or routes. Anything else is a routing call, as before.
    if reply_to.is_some() && input.get("routes").is_none() {
        ensure!(input.get("title").is_none(),
            "invalid_input: an answer alone (replyTo without routes) keeps the request's title; leave title out, or send it with the routes");
        let note = line(input, "note", "")?;
        return Ok(Call { n, title: None, note, reply_to, routes: vec![], split: None, suggested, answer_only, detail });
    }
    let title = line(input, "title", "")?;
    let note = line(input, "note", "")?;
    let given = input.get("routes").and_then(Value::as_array).context("invalid_input: routes is a list of routes")?;
    ensure!((1..=MAX_ROUTES).contains(&given.len()), "invalid_input: routes has 1 to {MAX_ROUTES} routes, not {}", given.len());
    let routes = given.iter().enumerate().map(|(index, given)| route(index, given)).collect::<Result<Vec<_>>>()?;
    // A card's task delivers with its result, which takes its own (task_submit_result); a call delivers only by an answer.
    if suggested.is_some() && !routes.iter().any(|route| route["kind"] == ANSWER) {
        bail!("suggested_follow_ups_invalid: these routes deliver nothing now, so no acceptance would show them: a card's task \
            delivers with its result, which takes them (task_submit_result suggestedFollowUps). Here they go only with an answer \
            route, or with replyTo naming the newest follow-up of a request answered with no card. Nothing was routed");
    }
    Ok(Call { n, title: Some(title), note, reply_to, routes, split: None, suggested, answer_only, detail })
}

/// replyTo (R-45): absent, or one or more follow-up numbers, each a whole
/// number from 1; kept ascending, each once. Whether the request has them is
/// `record`'s to check.
fn reply_to(value: Option<&Value>) -> Result<Option<Vec<i64>>> {
    let Some(value) = value else { return Ok(None) };
    let given = value.as_array().context("invalid_input: replyTo is a list of follow-up numbers, e.g. [2]")?;
    ensure!(!given.is_empty(), "invalid_input: replyTo names at least one follow-up; leave it out for a note that answers none");
    let mut numbers = given
        .iter()
        .map(|m| m.as_i64().filter(|m| *m > 0).with_context(|| format!("invalid_input: replyTo has {m}; a follow-up's number is a whole number from 1")))
        .collect::<Result<Vec<_>>>()?;
    numbers.sort_unstable();
    numbers.dedup();
    Ok(Some(numbers))
}

/// One route, checked and written as it is kept: its text without spaces
/// at either end, and only the fields its kind has.
fn route(index: usize, given: &Value) -> Result<Value> {
    let at = format!("routes[{index}].");
    let object = given.as_object().with_context(|| format!("invalid_input: {at} is not an object"))?;
    let kind = object.get("kind").and_then(Value::as_str).unwrap_or_default();
    let fields: &[&str] = match kind {
        CARD => &["kind", "why", "title", "shortName", "executor", "agentId", "materials", "body"],
        EXISTING => &["kind", "why", "cardKey"],
        ANSWER => &["kind", "why"],
        _ => bail!("invalid_input: {at}kind is card, existing or answer"),
    };
    if let Some(key) = object.keys().find(|key| !fields.contains(&key.as_str())) {
        bail!("invalid_input: {at}{key} is not a field of a {kind} route");
    }
    // Required of every route: a new card says why it was made, and a
    // request joined to a card says why it is the same matter (§4.4).
    let why = line(given, "why", &at)?;
    // An answer is the call's note (YN-136); why says why it needs no card.
    if kind == ANSWER {
        return Ok(json!({"kind":kind,"why":why}));
    }
    if kind == EXISTING {
        let key = given.get("cardKey").and_then(Value::as_str).map(str::trim).filter(|key| !key.is_empty())
            .with_context(|| format!("invalid_input: {at}cardKey names the card, its section's key"))?;
        return Ok(json!({"kind":kind,"cardKey":key,"why":why}));
    }
    let title = line(given, "title", &at)?;
    // A card's title is its task's too, which holds at most MAX_TITLE bytes.
    let bytes = title.len();
    ensure!(bytes <= crate::collaboration_store::MAX_TITLE,
        "invalid_input: {at}title is {bytes} bytes in UTF-8; a task's title is at most {} (a Chinese character is 3)",
        crate::collaboration_store::MAX_TITLE);
    let short = given.get("shortName").and_then(Value::as_str).map(str::trim).filter(|short| !short.is_empty())
        .with_context(|| format!("invalid_input: {at}shortName is required: what the task is about in a few words"))?;
    let mut card = json!({"kind":kind,"title":title,"shortName":short,"why":why});
    let (materials, body) = (self::materials(&at, object.get("materials"))?, self::body(&at, object.get("body"))?);
    match (object.get("executor"), object.get("agentId")) {
        (Some(executor), None) => {
            card["executor"] = self::executor(&at, executor)?;
            if let Some(materials) = materials {
                card["materials"] = materials;
            }
            if let Some(body) = body {
                card["body"] = json!(body);
            }
        }
        (None, Some(Value::String(agent))) if !agent.trim().is_empty() => {
            // A new executor starts from its dispatch's materials; an Agent
            // already here works in its own folder.
            for (field, given) in [("materials", materials.is_some()), ("body", body.is_some())] {
                ensure!(!given, "invalid_input: {at}{field} goes with executor: a new executor starts from its dispatch's materials, \
                    and an Agent already here works where it is. Nothing was routed");
            }
            card["agentId"] = json!(agent.trim());
        }
        _ => bail!("invalid_input: {at} a card route gives executor for a new executor, or agentId for an Agent already here; one of them"),
    }
    Ok(card)
}

/// A card route's materials (YN-135), as kept: an object, as task_dispatch's,
/// none when it is null or says nothing. Core's shaCheck is no part of it,
/// and its baseSha and headSha are full SHAs: a recorded route never
/// changes, and only GitHub can make one of an abbreviation. The rest is
/// checked before the route is recorded (`record`).
fn materials(at: &str, given: Option<&Value>) -> Result<Option<Value>> {
    let mut materials = match given {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::Object(materials)) => materials.clone(),
        Some(_) => bail!("invalid_input: {at}materials is an object, as task_dispatch's materials"),
    };
    materials.remove("shaCheck");
    if materials.is_empty() {
        return Ok(None);
    }
    for key in ["baseSha", "headSha"] {
        match materials.get(key) {
            None | Some(Value::Null) => {}
            Some(Value::String(sha)) if Form::Any.accepts(sha) => {}
            Some(sha) => bail!("invalid_input: {at}materials.{}", commit_sha::problem(key, sha.as_str().unwrap_or_default(), Form::Any)),
        }
    }
    Ok(Some(Value::Object(materials)))
}

/// A card route's body (YN-135): its dispatch's additional instructions,
/// without spaces at either end; none when that leaves nothing.
fn body(at: &str, given: Option<&Value>) -> Result<Option<String>> {
    let body = match given {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::String(body)) => body.trim(),
        Some(_) => bail!("invalid_input: {at}body is text, its dispatch's additional instructions"),
    };
    ensure!(body.len() <= MAX_BODY, "invalid_input: {at}body is {} bytes in UTF-8; a dispatch's additional instructions are at most {MAX_BODY}",
        body.len());
    Ok(Some(body.to_owned()).filter(|body| !body.is_empty()))
}

pub(super) fn executor(at: &str, given: &Value) -> Result<Value> {
    let object = given.as_object().with_context(|| format!("invalid_input: {at}executor is {{templateId, tier?, machineId?}}"))?;
    if let Some(key) = object.keys().find(|key| !matches!(key.as_str(), "templateId" | "tier" | "machineId")) {
        bail!("invalid_input: {at}executor.{key} is not a field; executor is {{templateId, tier?, machineId?}}");
    }
    let template = object.get("templateId").and_then(Value::as_str).map(str::trim).filter(|id| !id.is_empty())
        .with_context(|| format!("invalid_input: {at}executor.templateId names one of the Workspace's executor templates"))?;
    let mut executor = json!({"templateId":template});
    match object.get("tier") {
        None | Some(Value::Null) => {}
        Some(Value::String(tier)) if crate::executor_templates::TIERS.contains(&tier.as_str()) => executor["tier"] = json!(tier),
        Some(_) => bail!("invalid_input: {at}executor.tier is strong or fast; leave it out for the template's own"),
    }
    match object.get("machineId") {
        None | Some(Value::Null) => {}
        Some(Value::String(machine)) if !machine.trim().is_empty() => executor["machineId"] = json!(machine.trim()),
        Some(_) => bail!("invalid_input: {at}executor.machineId names a machine, as machines_list lists them"),
    }
    Ok(executor)
}

/// The Project whose front desk `actor` is now, or why it routes nothing.
pub(super) fn desk(db: &Connection, actor: &str) -> Result<String> {
    const WHO: &str = "only a Project's front desk routes its requests: the lead the user chose for it in the Project's settings, \
        or its only lead. Nothing was routed";
    let project = crate::projects::agent_project(db, actor)?.with_context(|| format!("not_front_desk: you are in no Project; {WHO}"))?;
    let desk = front_desk::in_project(db, &project)?.effective_agent_id;
    ensure!(desk.as_deref() == Some(actor), "not_front_desk: you are not your Project's front desk now; {WHO}");
    Ok(project)
}

/// What a call's routes run with: where, the request and who routes it.
pub(super) struct Ctx {
    pub workspace: String,
    pub project: String,
    pub name: String,
    pub front: String,
    pub request: Request,
    /// The routes of this call still to do, by index.
    pub todo: Vec<RouteRow>,
    /// The indices this call gave.
    pub given: usize,
}

/// What a route that is done ran with, read again for what it still owes
/// (owed.rs): its request, Project and Workspace, and the front desk that
/// routed it; no routes to do.
pub(super) fn ctx_of(db: &Connection, row: &RouteRow) -> Result<Ctx> {
    let request = row.request_id.as_deref().context("a route of the user's has no request")?;
    let project: String = db.query_row("SELECT project_id FROM project_requests WHERE id=?1", [request], |r| r.get(0))?;
    let request = db.query_row(&format!("SELECT {REQUEST} FROM project_requests WHERE id=?1"), [request], request_row)?;
    let workspace: String = db.query_row("SELECT value FROM workspace_meta WHERE key='workspaceId'", [], |r| r.get(0))?;
    let name = crate::projects::project_labels(db)?.remove(&project).map(|(name, _)| name).unwrap_or_default();
    let front = row.by_agent_id.as_deref().map(|id| agent_name(db, id)).unwrap_or_default();
    Ok(Ctx { workspace, project, name, front, request, todo: vec![], given: 0 })
}

/// Checks the call against the request's recorded routes and records it, in
/// one transaction under the request's gate: its title, its note when it
/// says something new, and the routes not recorded before. A route given
/// again must be the one recorded at its index. With it, what the answer
/// tells of the note's detail (R-118): a part left out, or the detail of the
/// same note recorded before kept.
fn record(store: &Store, actor: &str, call: &Call) -> Result<(Ctx, Vec<String>)> {
    let mut writer = store.db.write()?;
    let tx = writer.transaction()?;
    let project = desk(&tx, actor)?;
    let workspace: String = tx.query_row("SELECT value FROM workspace_meta WHERE key='workspaceId'", [], |r| r.get(0))?;
    let (name, archived) = crate::projects::project_labels(&tx)?.remove(&project).context("project_not_found: no Project has this ID")?;
    ensure!(!archived, "project_archived: {name} is archived, and its requests are routed no more. Nothing was routed");
    let request = tx
        .query_row(&format!("SELECT {REQUEST} FROM project_requests WHERE project_id=?1 AND n=?2"), params![project, call.n], request_row)
        .optional()?
        .with_context(|| format!("request_not_found: {name} has no request R-{}. Nothing was routed", call.n))?;
    // Every follow-up the note answers is one of this request's (R-45): one it
    // does not have refuses the call before anything is written.
    if let Some(reply_to) = &call.reply_to {
        let mut has = tx.prepare_cached("SELECT EXISTS(SELECT 1 FROM project_request_replies WHERE request_id=?1 AND n=?2)")?;
        for m in reply_to {
            ensure!(
                has.query_row(params![request.id, m], |r| r.get::<_, bool>(0))?,
                "invalid_input: replyTo names follow-up #{m}, which R-{} does not have; name only its own follow-ups, by the number \
                 Core's message gave each. Nothing was routed",
                call.n
            );
        }
    }
    let known = of_request(&tx, &request.id)?;
    let new_answer = suggested_here(&tx, call, &request.id, &known)?;
    let at = crate::model::now();
    for (index, route) in call.routes.iter().enumerate() {
        match known.iter().find(|row| row.idx == Some(index as i64)) {
            Some(row) => ensure!(
                row.input == *route,
                "route_conflict: routes[{index}] is not the route R-{} has at index {index} ({}, {}), and a recorded route never \
                 changes. Send the recorded routes as they were, and put a new one after them. Nothing was routed",
                call.n, row.kind, row.state
            ),
            None => {
                // Its materials, checked as its dispatch will check them
                // (YN-135): a call they would fail records and makes nothing.
                if let Some(materials) = route.get("materials") {
                    worktree_here(&tx, index, &route["executor"], materials)?;
                    crate::collaboration_store::executor_dispatch::route_materials(&tx, &project, materials)
                        .map_err(|error| anyhow::anyhow!("{error:#} (routes[{index}].materials). Nothing was routed"))?;
                }
                tx.execute(
                    "INSERT INTO project_routes(id,project_id,request_id,idx,kind,input,why,by_agent_id,at,state)
                     VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
                    params![uuid::Uuid::new_v4().to_string(), project, request.id, index as i64, route["kind"].as_str(),
                        route.to_string(), route["why"].as_str(), actor, at, PENDING],
                )?;
            }
        }
    }
    if let Some(title) = &call.title {
        tx.execute("UPDATE project_requests SET title=?2 WHERE id=?1", params![request.id, title])?;
    }
    // A note that names no follow-up said again as the newest is no new note,
    // as before. One that answers follow-ups (R-45), kept with them ascending
    // and each once, is the same answer as any of this request's from the
    // same author with the same words and the same follow-ups, whenever it
    // was written; the same words for other follow-ups are a new answer.
    // No earlier note is changed: one written before replyTo stays one that
    // names none.
    // An answer's suggestions (R-72) are its note's: the same words with other suggestions are a new note for a new answer
    // route, and refused for an answer recorded before, which never changes; left out, a call sent again is the same as
    // before.
    // A note's detail (R-118) is no part of what makes it the same: said
    // again with another detail, it is the same note, which keeps the detail
    // it was recorded with, as the answer's notice says.
    let last: Option<(i64, String, Option<String>, Option<String>)> = tx
        .query_row("SELECT n,note,suggested,detail FROM project_request_notes WHERE request_id=?1 ORDER BY n DESC LIMIT 1", [&request.id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        .optional()?;
    let reply_to = call.reply_to.as_ref().map(serde_json::to_string).transpose()?;
    let suggested = call.suggested.as_ref().map(serde_json::to_string).transpose()?;
    let same = |kept: &Option<String>| *kept == suggested || (suggested.is_none() && !new_answer);
    // The note this one is the same as, by its number, and the detail it keeps.
    let said: Option<(i64, Option<String>)> = match &reply_to {
        None => last.as_ref().filter(|(_, note, kept, _)| *note == call.note && same(kept)).map(|(n, .., detail)| (*n, detail.clone())),
        Some(reply_to) => {
            let matching_note: Option<(i64, Option<String>, Option<String>)> = tx
                .query_row(
                    "SELECT n,suggested,detail FROM project_request_notes WHERE request_id=?1 AND by_agent_id=?2 AND note=?3 AND reply_to=?4
                     AND COALESCE(answer_only,0)=?5 ORDER BY n DESC LIMIT 1",
                    params![request.id, actor, call.note, reply_to, call.answer_only],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?;
            match matching_note {
                // A new answer route reads the latest note at its timestamp. Reuse a match
                // only if that route would read it; other calls can deduplicate older replies.
                Some((n, kept, detail)) if same(&kept) => {
                    (!new_answer || last.as_ref().is_some_and(|(latest, ..)| *latest == n)).then_some((n, detail))
                }
                None => None,
                Some(_) if new_answer => None,
                Some((_, kept, _)) => bail!(
                    "suggested_follow_ups_invalid: this answer to R-{} was recorded with {}, and a recorded answer never changes: \
                     send it again as it was, or write a new answer. Nothing was routed",
                    call.n,
                    kept.map_or_else(|| "no suggestions".to_owned(), |kept| format!("the suggestions {kept}"))
                ),
            }
        }
    };
    let mut notices = vec![];
    let mut linking = vec![];
    let detail = call.detail.as_ref().map(|detail| detail.kept(&tx, &project, &request.id, call.n, &mut linking)).transpose()?;
    match said {
        Some((same_n, kept)) => {
            let kept: Option<Value> = kept.map(|raw| serde_json::from_str(&raw)).transpose()?;
            if detail.is_some() && detail != kept {
                notices.push(format!("detail: note #{same_n} says the same and was recorded first with {}, and a recorded note never \
                    changes, so it keeps that; write a new note to answer anew", if kept.is_some() { "its own detail" } else { "none" }));
            }
        }
        None => {
            notices.extend(linking);
            tx.execute(
                "INSERT INTO project_request_notes(request_id,n,note,by_agent_id,at,reply_to,suggested,answer_only,detail)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                params![request.id, last.map_or(1, |(n, ..)| n + 1), call.note, actor, at, reply_to, suggested,
                    call.answer_only.then_some(1), detail.as_ref().map(Value::to_string)],
            )?;
        }
    }
    let todo = of_request(&tx, &request.id)?
        .into_iter()
        .filter(|row| row.idx.is_some_and(|idx| (idx as usize) < call.routes.len()) && row.state != DONE)
        .collect();
    let front = store.brief_in(&tx, actor)?.map(|brief| brief.agent.name).unwrap_or_default();
    tx.commit()?;
    Ok((Ctx { workspace, project, name, front, request, todo, given: call.routes.len() }, notices))
}

/// Where a call's suggested follow-ups (R-72) may go, checked before anything
/// is written: with an answer route, which delivers; or, as an answer alone,
/// with replyTo naming the newest follow-up of a request answered with no
/// card, its answer for that round (progress.rs `round`). An answer route
/// recorded before keeps what its note suggested: sent again, the same.
/// Whether the call makes a new answer route.
fn suggested_here(db: &Connection, call: &Call, request: &str, known: &[RouteRow]) -> Result<bool> {
    let recorded = |index: usize| known.iter().find(|row| row.idx == Some(index as i64));
    let new_answer = call.routes.iter().enumerate().any(|(index, route)| route["kind"] == ANSWER && recorded(index).is_none());
    let Some(items) = &call.suggested else { return Ok(new_answer) };
    if call.routes.is_empty() {
        let cards = !super::progress::routed_tasks(db, request)?.is_empty();
        let answered = known.iter().any(|row| row.state == DONE && row.kind == ANSWER);
        let newest: Option<i64> = db.query_row(
            &format!("SELECT MAX(n) FROM project_request_replies r WHERE r.request_id=?1 AND NOT {}", super::split::opened("r")),
            [request],
            |r| r.get(0),
        )?;
        let names = newest.is_some_and(|m| call.reply_to.as_ref().is_some_and(|given| given.contains(&m)));
        ensure!(
            !cards && answered && names,
            "suggested_follow_ups_invalid: this note delivers nothing, so no acceptance would show them: {}. Nothing was routed",
            if cards {
                format!("R-{} has cards, whose tasks deliver with their results (task_submit_result suggestedFollowUps)", call.n)
            } else if !answered {
                format!("R-{} has no answer route yet; give them with the answer route that answers it", call.n)
            } else {
                match newest {
                    Some(m) => format!("only an answer naming the newest follow-up, #{m}, is the answer to this round"),
                    None => "the request has no follow-up for it to answer".to_owned(),
                }
            }
        );
        return Ok(false);
    }
    for (index, route) in call.routes.iter().enumerate().filter(|(_, route)| route["kind"] == ANSWER) {
        let Some(row) = recorded(index) else { continue };
        let kept = super::suggested::of_answer(db, request, &row.at)?;
        ensure!(
            kept["items"] == json!(items),
            "suggested_follow_ups_invalid: R-{}'s answer (routes[{index}]) was recorded with {}, and a recorded answer never changes: \
             send it again as it was, or answer anew. Nothing was routed",
            call.n,
            if kept.is_null() { "no suggestions".to_owned() } else { format!("the suggestions {}", kept["items"]) }
        );
    }
    Ok(new_answer)
}

/// A route's worktree is a path on this Core host (YN-135, R1 a18614c4): it
/// goes only with an executor that runs here, as its dispatch takes its
/// machine: the route's executor.machineId, else its template's, else this
/// Core host; `auto` chooses this host for a worktree (executor_choice.rs),
/// and routing moves an executor to no other machine (routing_policy/
/// dispatch.rs). An executor on another machine works in its Project's
/// folder there, and its dispatch is refused a worktree (executor_dispatch.rs).
fn worktree_here(db: &Connection, index: usize, executor: &Value, materials: &Value) -> Result<()> {
    if !materials["worktree"].as_str().is_some_and(|worktree| !worktree.trim().is_empty()) {
        return Ok(());
    }
    let (machine, whose) = match executor["machineId"].as_str() {
        Some(machine) => (machine.to_owned(), "its executor.machineId"),
        None => {
            let template = crate::executor_templates::template(db, executor["templateId"].as_str().unwrap_or_default())?;
            match template.and_then(|template| template.machine_id).filter(|machine| !machine.is_empty()) {
                Some(machine) => (machine, "its template's machine"),
                None => ("local".to_owned(), "this Core host"),
            }
        }
    };
    ensure!(
        matches!(machine.as_str(), "local" | crate::collaboration_store::executor_choice::AUTO),
        "folder_not_allowed: routes[{index}].materials.worktree is a path on this Core host, and this executor runs on {machine} \
         ({whose}), where an executor works in its Project's folder there; leave worktree out, or give executor.machineId local. \
         Nothing was routed"
    );
    Ok(())
}

/// `project_route` for the Agent `actor`. Refused whole, nothing done, when
/// the call is malformed, `actor` is not the front desk, or a route differs
/// from the one recorded at its index. Otherwise each route not done yet is
/// done in order, and the answer says how each stands.
pub(crate) async fn call(ws: Arc<Workspace>, actor: Option<String>, input: Value) -> Result<Value> {
    let actor = actor.context("agent_only: project_route is the front desk's; the user acts on the Project's page")?;
    let mut call = parse(&input)?;
    let (who, n) = (actor.clone(), call.n);
    let request: String = ws
        .stored(move |store| {
            let db = store.db.read()?;
            let project = desk(&db, &who)?;
            db.query_row("SELECT id FROM project_requests WHERE project_id=?1 AND n=?2", params![project, n], |r| r.get(0))
                .optional()?
                .with_context(|| format!("request_not_found: your Project has no request R-{n}. Nothing was routed"))
        })
        .await?;
    // A detail's ui is checked by the result validator before anything is
    // recorded, outside every database lock and the request's gate (R-118):
    // a note without one waits for no validator.
    let mut notices = vec![];
    if let Some(detail) = call.detail.take() {
        call.detail = detail.check_ui(&ws.results, &mut notices).await?;
    }
    // One call at a time per request: a route is never done twice at once.
    let gate = ws.gate(&format!("project-route:{request}")).await;
    let _held = gate.lock().await;
    if let Some(m) = call.split {
        return split(&ws, &actor, call, m).await;
    }
    // Each SHA a route not recorded yet gives is asked of GitHub first, as
    // its dispatch will ask (YN-135): one GitHub says is no commit there
    // refuses the call before anything is recorded; one it can't answer for
    // goes on, and its dispatch asks again. A recorded route is not asked.
    let id = request.clone();
    let recorded: Vec<i64> = ws
        .stored(move |store| Ok(of_request(&*store.db.read()?, &id)?.into_iter().filter_map(|row| row.idx).collect()))
        .await?;
    for (index, route) in call.routes.iter().enumerate() {
        let Some(materials) = route.get("materials").filter(|m| !m["baseSha"].is_null() || !m["headSha"].is_null()) else {
            continue;
        };
        if !recorded.contains(&(index as i64)) {
            commit_sha::resolve_materials(&ws, Some(&actor), "task_create", json!({"materials":materials}))
                .await
                .map_err(|error| anyhow::anyhow!("{error:#} (routes[{index}].materials). Nothing was routed"))?;
        }
    }
    let (who, given) = (actor.clone(), call.clone());
    let (ctx, recorded) = ws.stored(move |store| record(store, &who, &given)).await?;
    notices.extend(recorded);
    for row in &ctx.todo {
        let outcome = match row.kind.as_str() {
            CARD => card(&ws, &actor, &ctx, row).await,
            // Recorded is answered: no task, card, Brief write or message.
            ANSWER => Ok(()),
            _ => existing(&ws, &actor, &ctx, row).await,
        };
        let (id, error) = (row.id.clone(), outcome.err().map(|error| format!("{error:#}")));
        ws.stored(move |store| {
            let state = if error.is_some() { FAILED } else { DONE };
            store.db.write()?.execute("UPDATE project_routes SET state=?2,error=?3 WHERE id=?1", params![id, state, error])?;
            Ok(())
        })
        .await?;
    }
    super::announce(&ws, &ctx.project);
    crate::project_brief::announce(&ws, Some(&ctx.project));
    let (id, given, answer_only) = (ctx.request.id.clone(), ctx.given, call.answer_only);
    ws.stored(move |store| {
        let db = store.db.read()?;
        let routes = of_request(&db, &id)?
            .iter()
            .filter(|row| row.idx.is_some_and(|idx| (idx as usize) < given))
            .map(|row| json(&db, row))
            .collect::<Result<Vec<_>>>()?;
        let title: Option<String> = db.query_row("SELECT title FROM project_requests WHERE id=?1", [&id], |r| r.get(0))?;
        let mut answer = json!({"request":format!("R-{}", n),"title":title,"routes":routes});
        // An answer only (R-86 ③): whether that restored the delivery, as a task write's receipt says it; an answer route
        // (R-124): whether it closed the request on its own.
        if answer_only || routes.iter().any(|route| route["kind"] == ANSWER) {
            answer["acceptance"] = super::receipt::entry(&db, &id, None)?.unwrap_or(Value::Null);
        }
        // What became of the note's detail, when something of it was not kept as sent (R-118); never the detail itself.
        if !notices.is_empty() {
            answer["notices"] = json!(notices);
        }
        // The front desk replying, answering or routing: brief chat replies' reminder, while the user keeps them on (R-134).
        crate::project_brief::add_chat_hint(store, &db, &actor, &mut answer);
        Ok(answer)
    })
    .await
}

/// project_route splitFollowUp (YN-248 ③, split.rs): opens follow-up #m of
/// the request as the Project's next request (or finds the one it opened),
/// sends it to the front desk, then keeps the note as the reply to #m, so a
/// call refused on the way keeps no note for a request that was not opened.
async fn split(ws: &Arc<Workspace>, actor: &str, call: Call, m: i64) -> Result<Value> {
    let opened = super::split::open(ws, actor, call.n, m).await?;
    let to = opened.n();
    let receipt = super::split::deliver(ws, opened).await?;
    let (who, n) = (actor.to_owned(), call.n);
    let (ctx, _) = ws.stored(move |store| record(store, &who, &call)).await?;
    super::announce(ws, &ctx.project);
    let mut answer = json!({"request":format!("R-{n}"),"title":ctx.request.title,"splitFollowUp":m,
        "opened":{"request":format!("R-{to}"),"delivery":receipt.status},
        "next":format!("R-{to} is the Project's request now, in the user's words; route or answer it with project_route request R-{to}.")});
    let who = actor.to_owned();
    ws.stored(move |store| {
        crate::project_brief::add_chat_hint(store, &*store.db.read()?, &who, &mut answer);
        Ok(answer)
    })
    .await
}

/// The front desk's own call of a task or mail tool, as collaboration_call
/// makes it for the front desk (collaboration_runtime.rs): its materials'
/// SHAs asked of GitHub, then a template dispatch through
/// `executor_dispatch`, anything else through the store, with every check
/// either applies to an Agent's call.
async fn own_call(ws: &Arc<Workspace>, actor: &str, operation: &str, input: Value) -> Result<Value> {
    let input = if matches!(operation, "task_create" | "task_update" | "task_dispatch") {
        commit_sha::resolve_materials(ws, Some(actor), operation, input).await?
    } else {
        input
    };
    if operation == "task_dispatch" && input.get("executor").is_some() {
        return ws.executor_dispatch(Some(actor), input).await;
    }
    let permit = ws.admission.enter_completion()?;
    ws.collaboration_stored(permit, Some(actor), operation, input).await
}

/// A step's result on the route, as soon as it is done, so a retry goes on
/// from the next step.
async fn save(ws: &Arc<Workspace>, id: &str, column: &'static str, value: Value) -> Result<()> {
    debug_assert!(matches!(column, "task_id" | "target_agent_id" | "card_key"));
    let id = id.to_owned();
    ws.stored(move |store| {
        let value: rusqlite::types::Value = match value {
            Value::String(text) => text.into(),
            _ => rusqlite::types::Value::Null,
        };
        store.db.write()?.execute(&format!("UPDATE project_routes SET {column}=?2 WHERE id=?1"), params![id, value])?;
        Ok(())
    })
    .await
}

/// A card route's new executor, and, when `owes`, that the request's images
/// and files are owed to its card (YN-173): one write. Never over what an
/// earlier try recorded of them.
async fn save_executor(ws: &Arc<Workspace>, id: &str, agent: &str, owes: bool) -> Result<()> {
    let (id, agent) = (id.to_owned(), agent.to_owned());
    ws.stored(move |store| {
        store.db.write()?.execute(
            "UPDATE project_routes SET target_agent_id=?2,
                attachments=CASE WHEN ?3 THEN COALESCE(attachments,'owed') ELSE attachments END WHERE id=?1",
            params![id, agent, owes],
        )?;
        Ok(())
    })
    .await
}

/// A request ID of the front desk's own call for one step of a route: the
/// same for every try of it, so a step done before is answered as it was.
fn step(row: &RouteRow, name: &str) -> String {
    format!("project-route:{}:{name}", row.id)
}

/// Whether `agent` may take a new card: an open member of `project`, not an
/// executor (one works on its own task only).
pub(super) fn may_take(db: &Connection, store: &Store, project: &str, agent: &str) -> Result<()> {
    let open = store.brief_in(db, agent)?.is_some_and(|brief| brief.agent.closed_at.is_none());
    let member = crate::projects::agent_project(db, agent)?.as_deref() == Some(project);
    ensure!(open && member, "not_member: {agent} is not an open Agent of this Project; a card goes to one of its open members");
    ensure!(
        crate::agent_roles::kind(db, agent)? != crate::agent_roles::EXECUTOR,
        "not_member: {agent} is an executor, which works on its own task only; give the card an executor of its own (executor) or a standing member"
    );
    Ok(())
}

/// The longest task description (collaboration_store.rs).
const MAX_DESCRIPTION: usize = crate::collaboration_store::MAX_DESCRIPTION;

/// What a new card's task description says before the user's words.
fn description_head(ctx: &Ctx) -> String {
    format!(
        "Request R-{} from the user to the project {}, routed to this task's card by the front desk {}. \
         The user's words, exactly as written:",
        ctx.request.n, ctx.name, ctx.front
    )
}

/// What follows the user's words in a task description: the front desk's why.
const WHY_PREFIX: &str = "\n\nWhy, in the front desk's words (not the user's): ";

/// The room a task description keeps after the words for the longest why:
/// MAX_LINE UTF-16 units, each at most 3 bytes of UTF-8.
const WHY_ROOM: usize = WHY_PREFIX.len() + 3 * MAX_LINE;

/// Whether a new card's task description holds the user's words whole
/// (Dev Lead 2, seq 12103): Core's head, a blank line and the words, in
/// bytes, within a task description's limit less the room for why.
fn words_fit(ctx: &Ctx) -> bool {
    description_head(ctx).len() + 2 + ctx.request.text.len() + attachments_left(ctx, Carrier::Description).len() <= MAX_DESCRIPTION - WHY_ROOM
}

/// "2 images", "1 file", "2 images and 1 file": what a line counts.
pub(super) fn counted(images: usize, files: usize) -> String {
    let one = |n: usize, noun: &str| format!("{n} {noun}{}", if n == 1 { "" } else { "s" });
    match (images, files) {
        (images, 0) => one(images, "image"),
        (0, files) => one(files, "file"),
        (images, files) => format!("{} and {}", one(images, "image"), one(files, "file")),
    }
}

/// Where the user's words go when the request's images and files do not
/// go with them.
#[derive(Clone, Copy)]
pub(super) enum Carrier {
    /// The new card's task description.
    Description,
    /// The front desk's mail to a card's executor still waiting for its slot.
    Mail,
}

/// What a task description or a mail says of the images and files the user
/// attached to the request (YN-134, YN-145), which neither can carry: who
/// gets them, and how (owed.rs for an executor that had not started).
/// Empty without any.
fn attachments_left(ctx: &Ctx, carrier: Carrier) -> String {
    let (images, files) = (ctx.request.images.len(), ctx.request.files.len());
    if images + files == 0 {
        return String::new();
    }
    let what = counted(images, files);
    match carrier {
        Carrier::Description => format!("\n\nThe user also attached {what} to R-{} on Home; whoever answers for this card gets them as a \
            message from Home (an executor once it has started).", ctx.request.n),
        Carrier::Mail => format!("\n\nThe user also attached {what} to R-{} on Home; they come to you as a message from Home once you \
            have started.", ctx.request.n),
    }
}

/// A new card's task description (§4.2): Core's head, a blank line, the
/// user's words byte for byte, then the front desk's why. When the words
/// do not fit (`words_fit`): Core's head says they went to the task's
/// assignee as a message from Home, then why (`whole` false).
fn description(ctx: &Ctx, why: &str) -> (String, bool) {
    let head = description_head(ctx);
    if words_fit(ctx) {
        return (format!("{head}\n\n{}{}{WHY_PREFIX}{why}", ctx.request.text, attachments_left(ctx, Carrier::Description)), true);
    }
    let request = &ctx.request;
    (
        format!(
            "Request R-{} from the user to the project {}, routed to this task's card by the front desk {}. The user's words are \
             {} bytes, more than a task description holds; Core sent them, byte for byte, to this task's assignee as a message \
             from Home.{WHY_PREFIX}{why}",
            request.n, ctx.name, ctx.front, request.text.len()
        ),
        false,
    )
}

/// What the Agent a request is handed to reads before its words, in the
/// message Core sends it from Home (§4.2, §4.3). Only Core's words and what
/// the user named (the Project, the front desk) are in it, never an Agent's
/// (Dev Lead 2, seq 12103): the card is named by its task's key, and the
/// front desk's why goes by its own mail (`tell_why`).
pub(super) fn hand_off_head(ctx: &Ctx, task: &str) -> String {
    format!(
        "Request R-{} from the user (project {}), routed by the front desk {} to task {task}, whose card you answer for. \
         The user's words, verbatim:",
        ctx.request.n, ctx.name, ctx.front
    )
}

/// How a hand-off's message opens.
#[derive(Clone, Copy)]
pub(super) enum Opening<'a> {
    /// Core's head (`hand_off_head`), then the user's words, byte for byte.
    Words(&'a str),
    /// The words went elsewhere (`Carrier`): only the line naming what is
    /// attached and where the words are (`attachments_head`), and, for an
    /// Agent that has had no Turn yet (`first`), where its dispatch is.
    Attachments { task: &'a str, words: Carrier, first: bool },
}

/// Sends the request to `agent` as one message from Home (as a follow-up is
/// sent), with its images and files: with `Opening::Words`, Core's head and
/// the user's words with their pasted blocks; with `Opening::Attachments`,
/// only that line, the words being in the task's description or the front
/// desk's mail. An image or file `agent` can't be given (it takes none, or it
/// could not be copied to it: YN-134, YN-145) never holds the hand-off up: the
/// message goes without it, a line saying why before the opening (Dev Lead
/// 2, seq 13370), the opening kept (YN-173). `unsent`: why none of them can
/// go (owed.rs, once its tries are spent): the message goes without any.
pub(super) async fn hand_off(ws: &Arc<Workspace>, ctx: &Ctx, row: &RouteRow, agent: &str, opening: Opening<'_>, unsent: Option<&str>)
    -> Result<()> {
    let client = format!("route-{}", row.id);
    let request = &ctx.request;
    let origin = json!({"kind":ORIGIN,"projectId":ctx.project,"requestId":request.id,"request":request.n,"route":row.idx,
        "workspaceId":ctx.workspace});
    // The lines saying what could not be given and why, the newest first.
    let mut whys: Vec<String> = Vec::new();
    let (mut images, mut files) = (request.images.clone(), request.files.clone());
    if let Some(reason) = unsent {
        whys.push(not_sent(request.n, images.len(), files.len(), reason));
        images.clear();
        files.clear();
    }
    loop {
        let (said, im, fl) = (opening_text(ctx, opening, &whys, images.len(), files.len()), images.clone(), files.clone());
        let error = match send(ws, &ctx.project, agent, &client, &fl, true, origin.clone(), |turn| match opening {
            Opening::Words(_) => message(&client, &said, &request.text, request.text_blocks.as_deref(), &im, turn),
            Opening::Attachments { .. } => MessageInput { client_message_id: client.clone(), text: said, text_blocks: None, images: im,
                expected_turn_id: turn, question: None, clarification: None },
        }).await {
            Ok(_) => return Ok(()),
            Err(error) => error,
        };
        if !files.is_empty() {
            if let Some(reason) = files_refused(&error) {
                whys.insert(0, not_sent(request.n, 0, files.len(), reason));
                files.clear();
                continue;
            }
        }
        if !images.is_empty() {
            if let Some(reason) = images_refused(&error) {
                whys.insert(0, not_sent(request.n, images.len(), 0, reason));
                images.clear();
                continue;
            }
        }
        return Err(error);
    }
}

/// The line saying which of R-`n`'s images and files could not go, and why.
fn not_sent(n: i64, images: usize, files: usize, reason: &str) -> String {
    format!("The user also attached {} to R-{n} on Home, which could not be sent to you: {}.", counted(images, files),
        reason.trim_end_matches("; attach it again"))
}

/// A hand-off message's text before any words: each line saying what could
/// not go, then the opening for what still goes (`Opening`).
fn opening_text(ctx: &Ctx, opening: Opening<'_>, whys: &[String], images: usize, files: usize) -> String {
    let mut lines = whys.to_vec();
    match opening {
        Opening::Words(head) => lines.push(head.to_owned()),
        Opening::Attachments { task, words, first } => {
            let dispatch = format!("Your dispatch for task {task} is in your Workspace mailbox.");
            match (images + files > 0, first) {
                (true, false) => lines.push(attachments_head(ctx, task, words, images, files)),
                (true, true) => lines.push(format!("{} {dispatch}", attachments_head(ctx, task, words, images, files))),
                (false, true) => lines.push(dispatch),
                (false, false) => {}
            }
        }
    }
    lines.join("\n")
}

/// The line of a message that hands an Agent a request's images and files
/// when its words went elsewhere (Dev Lead 2, seq 13386; files YN-145): in
/// the task's description, or in the front desk's mail to an executor that
/// had not started (YN-173). It names what the message carries.
fn attachments_head(ctx: &Ctx, task: &str, words: Carrier, images: usize, files: usize) -> String {
    let what = match (images > 0, files > 0) {
        (true, false) => "images",
        (false, true) => "files",
        _ => "images and files",
    };
    let words = match words {
        Carrier::Description => format!("the request's words are in the description of task {task}, whose card you answer for."),
        Carrier::Mail => format!("the request's words reached you in the front desk's mail about task {task}, whose card you answer for."),
    };
    format!("The {what} the user attached to R-{} of project {} on Home; {words}", ctx.request.n, ctx.name)
}

/// Whether the request has images or files.
fn attached(ctx: &Ctx) -> bool {
    !ctx.request.images.is_empty() || !ctx.request.files.is_empty()
}

/// The front desk's why, by mail from it to `agent`, about the card's task.
async fn tell_why(ws: &Arc<Workspace>, actor: &str, ctx: &Ctx, row: &RouteRow, agent: &str, task: &str, card: &str) -> Result<()> {
    let body = format!(
        "Request R-{} of the project {} was routed to {card}, which you answer for; the user's words reached you as a message \
         from Home. Why, in the front desk's words: {}",
        ctx.request.n, ctx.name, row.why
    );
    own_call(ws, actor, "peer_send", json!({"requestId":format!("{}:{agent}", step(row, "why")),
        "toAgentId":agent,"taskId":task,"body":body}))
        .await?;
    Ok(())
}

/// A card route: its task, then the task's executor or assignee, then its
/// card, each the front desk's own call, each saved once done.
async fn card(ws: &Arc<Workspace>, actor: &str, ctx: &Ctx, row: &RouteRow) -> Result<()> {
    let input = &row.input;
    let given = input["agentId"].as_str().map(str::to_owned);
    if let Some(agent) = &given {
        let (project, agent) = (ctx.project.clone(), agent.clone());
        ws.stored(move |store| may_take(&*store.db.read()?, store, &project, &agent)).await?;
    }
    let (text, whole) = description(ctx, &row.why);
    // A new executor takes no message before it starts: its task must hold
    // the words whole.
    if !whole && given.is_none() {
        bail!(
            "words_too_long_for_task: R-{}'s words are {} bytes, and with Core's head and your why they are more than a task \
             description holds ({MAX_DESCRIPTION} bytes); a new executor reads nothing else of them. Route it to an Agent already \
             here (existing, or card with agentId), which gets the words as a message, or ask the user to split it. Nothing was created",
            ctx.request.n, ctx.request.text.len()
        );
    }
    let task = match &row.task_id {
        Some(task) => task.clone(),
        None => {
            let mut create = json!({"requestId":step(row, "task"),"title":input["title"],"shortName":input["shortName"],
                "description":text,"projectId":ctx.project});
            if given.as_deref() == Some(actor) {
                create["assigneeAgentId"] = json!(actor);
                create["status"] = json!("doing");
            }
            let created = own_call(ws, actor, "task_create", create).await?;
            // The answer names the task by its key; the route keeps its internal ID.
            let shown = created["task"]["id"].as_str().context("task_create answered without a task")?.to_owned();
            let task = ws.stored(move |store| Ok(crate::collaboration_store::task_key(&*store.db.read()?, &shown)?.0)).await?;
            save(ws, &row.id, "task_id", json!(task)).await?;
            task
        }
    };
    let id = task.clone();
    let key = ws.stored(move |store| Ok(crate::collaboration_store::task_shown(&*store.db.read()?, &id))).await?;
    // Who answers for the task now: the agent given, else its new executor (dispatched and saved on the route).
    let _responsible = match (&row.target_agent_id, &given) {
        (Some(agent), _) => agent.clone(),
        (None, Some(agent)) => {
            if agent != actor {
                let body = format!("From request R-{} of the project {}, routed by the front desk {}.", ctx.request.n, ctx.name, ctx.front);
                own_call(ws, actor, "task_dispatch", json!({"requestId":step(row, "dispatch"),"taskId":task,
                    "expectedVersion":1,"toAgentId":agent,"body":body}))
                    .await?;
                if !whole {
                    hand_off(ws, ctx, row, agent, Opening::Words(&hand_off_head(ctx, &key)), None).await?;
                } else if attached(ctx) {
                    // The words are in the description; the attachments go as a
                    // message (images YN-134, files YN-145).
                    let opening = Opening::Attachments { task: &key, words: Carrier::Description, first: false };
                    hand_off(ws, ctx, row, agent, opening, None).await?;
                }
            }
            save(ws, &row.id, "target_agent_id", json!(agent)).await?;
            agent.clone()
        }
        (None, None) => {
            let mut dispatch = json!({"requestId":step(row, "dispatch"),"taskId":task,"expectedVersion":1,"executor":input["executor"]});
            // Its materials and body as recorded (YN-135): the same on every try.
            for key in ["materials", "body"] {
                if let Some(value) = input.get(key) {
                    dispatch[key] = value.clone();
                }
            }
            let answer = own_call(ws, actor, "task_dispatch", dispatch).await?;
            let agent = answer["agentId"].as_str().context("task_dispatch answered without its executor")?.to_owned();
            // A new executor takes no message before it starts: the request's
            // images and files are owed to its card, and go once it has
            // (owed.rs, YN-173). Saved with its executor, so a retry, which
            // goes on from here, never loses them.
            save_executor(ws, &row.id, &agent, attached(ctx)).await?;
            agent
        }
    };
    // The task's card is for whoever answers for the task to write (its
    // executor, or the Agent given; a lead too), at the task's key in lower
    // case (YN-212 C3): the route records that key and puts no card; the request finds the card there once written, by its binding
    // (progress.rs). Who took it and why are the route's.
    if row.card_key.is_none() {
        // A key another section holds, bound to no task or another, is no
        // place for this task's card: the route fails until it is free, its
        // task and executor kept for the retry.
        let (project, card, bound) = (ctx.project.clone(), key.to_lowercase(), task.clone());
        let taken = ws
            .stored(move |store| {
                let db = store.db.read()?;
                Ok(crate::project_brief::live_card(&db, &project, &card)?.filter(|card| card.task.as_deref() != Some(bound.as_str())).is_some())
            })
            .await?;
        ensure!(!taken, "card_key_taken: the Brief already has a live section {} that is not this task's card; nothing was recorded for it",
            key.to_lowercase());
        save(ws, &row.id, "card_key", json!(key.to_lowercase())).await?;
    }
    Ok(())
}

fn agent_name(db: &Connection, id: &str) -> String {
    agent(db, id).ok().and_then(|agent| agent["name"].as_str().map(str::to_owned)).filter(|name| !name.is_empty()).unwrap_or_else(|| id.to_owned())
}

/// An existing route: the request joins a live card bound to a task that
/// has not ended, and its words go to who answers for the card now, with
/// the front desk's why by mail; nothing is sent when that is the front
/// desk itself. An executor still waiting for its slot takes no message
/// from Home before it starts (R1 5e385a9d): it gets the words and why in
/// one mail from the front desk, which it reads once it starts
/// (`queued_hand_off`), and the request's images and files as a message from
/// Home once it has started (owed.rs, YN-173). Every check comes before the
/// route records its card.
async fn existing(ws: &Arc<Workspace>, actor: &str, ctx: &Ctx, row: &RouteRow) -> Result<()> {
    let wanted = row.input["cardKey"].as_str().unwrap_or_default().to_owned();
    let project = ctx.project.clone();
    let (card, task, ended, responsible, waiting) = ws
        .stored(move |store| {
            let db = store.db.read()?;
            // The live card under the key; else a task routed here whose first
            // card is still to be written (YN-212 C3): a request joins it by
            // its key, which finds the card once its executor writes it.
            let card = match crate::project_brief::live_card(&db, &project, &wanted)? {
                Some(card) => {
                    let task = card.task.clone().with_context(|| {
                        format!("not_a_card: {wanted} is bound to no task, so no Agent answers for it; route to a card bound to one, or make a new card")
                    })?;
                    Joined { section: Some(card.identity), key: card.key, task }
                }
                None => {
                    let task = first_card_pending(&db, &project, &wanted)?.with_context(|| {
                        format!("not_a_card: this Project's Brief has no live section {wanted}, and no task routed here waits for its first card under it")
                    })?;
                    Joined { section: None, key: wanted.clone(), task }
                }
            };
            let task = card.task.clone();
            let ended = crate::project_brief::task_ended(&db, &task)?;
            let responsible = crate::project_brief::responsible_agent(&db, &task)?;
            let waiting = match &responsible {
                Some(agent) => super::waits_for_slot(&db, agent)?,
                None => false,
            };
            Ok((card, task, ended, responsible, waiting))
        })
        .await?;
    let id = task.clone();
    let key = ws.stored(move |store| Ok(crate::collaboration_store::task_shown(&*store.db.read()?, &id))).await?;
    ensure!(!ended, "card_ended: {}'s task {key} has ended; route it to a card whose work goes on, or make a new card", card.key);
    let agent = responsible.with_context(|| {
        format!("no_responsible: no Agent answers for {}: its task {key} has no executor or assignee; dispatch it first", card.key)
    })?;
    let queued = (waiting && agent != actor).then(|| queued_hand_off(ctx, &row.why, &key)).transpose()?;
    // Its images and files, which no mail carries, are owed to the card and
    // go once its executor has started (owed.rs, YN-173), recorded with it.
    let owes = queued.is_some() && attached(ctx);
    let (route, card_key, identity, bound) = (row.id.clone(), card.key.clone(), card.section, task.clone());
    ws.stored(move |store| {
        store.db.write()?.execute(
            "UPDATE project_routes SET task_id=?2,section_id=?3,card_key=?4,
                attachments=CASE WHEN ?5 THEN COALESCE(attachments,'owed') ELSE attachments END WHERE id=?1",
            params![route, bound, identity, card_key, owes],
        )?;
        Ok(())
    })
    .await?;
    match queued {
        Some(body) => {
            own_call(ws, actor, "peer_send", json!({"requestId":format!("{}:{agent}", step(row, "words")),
                "toAgentId":agent,"taskId":task,"body":body}))
                .await?;
        }
        None if agent != actor => {
            let shown = format!("card {} (task {key})", card.key);
            hand_off(ws, ctx, row, &agent, Opening::Words(&hand_off_head(ctx, &key)), None).await?;
            tell_why(ws, actor, ctx, row, &agent, &task, &shown).await?;
        }
        None => {}
    }
    save(ws, &row.id, "target_agent_id", json!(agent)).await
}

/// What a join goes to: the card's identity on Home, none while its task's
/// first card is still to be written, the card's key and its task.
struct Joined {
    section: Option<i64>,
    key: String,
    task: String,
}

/// The task (internal ID) whose first card a request may join before it is
/// written (YN-212 C3): a finished card route of this Project recorded `key`
/// as its task's card key, `key` is that task's key in lower case, and `key`
/// has never held a section: a section there bound otherwise, or a card
/// written and removed since, is no first card still to come.
fn first_card_pending(db: &Connection, project: &str, key: &str) -> Result<Option<String>> {
    if crate::project_brief::key_used(db, project, key)? {
        return Ok(None);
    }
    let tasks: Vec<String> = db
        .prepare_cached(&format!(
            "SELECT DISTINCT task_id FROM project_routes WHERE project_id=?1 AND kind='{CARD}' AND state='{DONE}' AND card_key=?2 \
             AND task_id IS NOT NULL ORDER BY at"
        ))?
        .query_map(params![project, key], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(tasks.into_iter().find(|task| crate::project_brief::card_key(db, task) == key))
}

/// The mail that hands a request to a card's executor still waiting for its
/// slot (`existing`): Core's head, a blank line, the user's words byte for
/// byte, a line on the request's images and files when it has any (they
/// follow once it has started, owed.rs), then the front desk's why, as one
/// mail from the front desk (so no Agent's words are ever sent as the
/// user's). Refused, retryable once the executor has started, when that is
/// more than a mail holds.
fn queued_hand_off(ctx: &Ctx, why: &str, task: &str) -> Result<String> {
    let head = format!(
        "Request R-{} from the user (project {}), routed by the front desk {} to task {task}, whose card you answer for. \
         You had not started yet, so it comes by the front desk's mail; the user's words, exactly as written:",
        ctx.request.n, ctx.name, ctx.front
    );
    let body = format!("{head}\n\n{}{}{WHY_PREFIX}{why}", ctx.request.text, attachments_left(ctx, Carrier::Mail));
    ensure!(
        body.len() <= crate::collaboration_store::MAX_MAIL_BODY,
        "executor_queued: who answers for task {task} is an executor still waiting for its slot, which takes no message from Home \
         before it starts, and R-{}'s words with Core's head and your why are {} bytes, more than a mail holds ({}). Route it \
         again once that executor has started (task_get shows its executorSlot); nothing was recorded on the card",
        ctx.request.n,
        body.len(),
        crate::collaboration_store::MAX_MAIL_BODY
    );
    Ok(body)
}

#[cfg(test)]
#[path = "route_tests.rs"]
mod tests;
