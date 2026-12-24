//! A result's setting (R-124 ②): the one preference a request asked for,
//! saved and read back, so that the request can close on its own
//! (closing.rs) instead of waiting for the user's Confirm done. Its author
//! names the write on task_submit_result (`setting`); Core checks it in the
//! result's transaction and keeps what it found on the result, never the
//! author's word that it was checked. Only a lead's save of the executor
//! templates (executor_template_changes, lead-only) can be one, and only
//! when all of this holds:
//!
//! - one request, one task: the task's card went to that request alone, and
//!   the request to that card alone;
//! - the result delivers nothing else: status done, a single answer saying
//!   what is set and where it applies, no remaining work or next step, and
//!   no criterion reported but met;
//! - who and when: the result's own author saved it, in a Turn the user's
//!   newest words to that request started (its message, its hand-off, or its
//!   newest follow-up, as input_origin.rs keeps the Turn's first input),
//!   which took no other request's words and saved no other templates and
//!   no handover version. That shows when the save was made, never that the
//!   user meant it: the author names a setting only for the one the user's
//!   words asked for (the schema and the guide say so);
//! - what: by the change Core recorded (never by what was sent), one template
//!   that was there before and after, changed in one preference field
//!   (`PREFERENCES`, or a model with its effort) or with its permission
//!   level lowered. Instructions, steps, delivery, harness, routing, machine
//!   or permission settings otherwise are never one;
//! - read back: the template is still as the save made it.
//!
//! A setting that is not one leaves the result as it would be without it,
//! the receipt saying why (`Checked::NotTaken`): the user confirms it as
//! before. Only a malformed one refuses the result, as any bad input does.
use super::split;
use anyhow::{bail, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::BTreeSet;

/// The kind of write a result may name.
pub(super) const TEMPLATE: &str = "executorTemplate";
/// The template fields one of whose changes is a preference.
const PREFERENCES: [&str; 6] = ["label", "namePattern", "whenToChoose", "model", "reasoningEffort", "tier"];
/// Permission levels, narrowest first (permission_levels.rs).
const LEVELS: [&str; 4] = ["read-only", "ask", "auto", "full"];

/// The parameter's schema, for task_submit_result.
pub(crate) fn schema() -> Value {
    json!({"type":"object","additionalProperties":false,"required":["kind","version"],"description":"Only when the user's \
        words in that request explicitly asked for this one executor template preference and nothing else, and you saved just \
        that and read it back in the Turn those words started: that save, so Core closes the request on its own instead of \
        asking the user to confirm. Core checks when and what you saved, never what the user meant. Goes with status done and \
        one answer deliverable saying, in the user's terms, what is set and where it applies. One that isn't such a setting \
        leaves the result as without it, the receipt saying why.",
        "properties":{
            "kind":{"type":"string","enum":[TEMPLATE]},
            "version":{"type":"integer","minimum":1,"description":"The templates version your executor_templates_change made."}}})
}

/// What a result's setting came to.
pub(crate) enum Checked {
    /// Kept on the result: `{request, requestId, turnId, kind, version, at, template, fields}`.
    Taken(Value),
    /// Why it was not taken; the result is as without it.
    NotTaken(String),
}

impl Checked {
    /// As the result's receipt says it (`setting`).
    pub(crate) fn receipt(&self) -> Value {
        match self {
            Checked::Taken(_) => json!({"taken":true}),
            Checked::NotTaken(why) => json!({"taken":false,"reason":why}),
        }
    }
}

/// The version a setting names; a malformed one refuses the result.
fn version(value: &Value) -> Result<i64> {
    let object = value.as_object().context("settings_invalid: setting is {kind, version}")?;
    if let Some(key) = object.keys().find(|key| !matches!(key.as_str(), "kind" | "version")) {
        bail!("settings_invalid: setting takes kind and version, not {key}");
    }
    if value["kind"].as_str() != Some(TEMPLATE) {
        bail!("settings_invalid: setting.kind is {TEMPLATE}");
    }
    value["version"].as_i64().filter(|v| *v > 0)
        .context("settings_invalid: setting.version is the templates version your save made, a whole number from 1")
}

/// The user's words that started `agent`'s Turn `turn`, when they were a
/// request's: (its ID, the follow-up's number or None for the request's
/// own message and its hand-offs), from the Turn's first receipt.
pub(super) fn started_by(db: &Connection, agent: &str, turn: &str) -> Result<Option<(String, Option<i64>)>> {
    let row: Option<(Option<String>, Option<String>, Option<i64>)> = db
        .query_row(
            "SELECT json_extract(data,'$.origin.kind'),json_extract(data,'$.origin.requestId'),json_extract(data,'$.origin.reply')
             FROM agent_receipts WHERE agent_id=?1 AND turn_id=?2 ORDER BY ord LIMIT 1",
            params![agent, turn],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    Ok(match row {
        Some((Some(kind), Some(request), reply)) if kind == super::ORIGIN => Some((request, reply)),
        _ => None,
    })
}

/// The user's newest follow-up to `request` that is its own (not opened as
/// a request of its own), by number; None without one.
fn newest_follow_up(db: &Connection, request: &str) -> Result<Option<i64>> {
    Ok(db.query_row(
        &format!("SELECT MAX(r.n) FROM project_request_replies r WHERE r.request_id=?1 AND NOT {}", split::opened("r")),
        [request],
        |r| r.get(0),
    )?)
}

/// The fields `before` and `after` differ in, by name.
fn changed(before: &Value, after: &Value) -> BTreeSet<String> {
    let (Some(before), Some(after)) = (before.as_object(), after.as_object()) else { return BTreeSet::new() };
    before.keys().chain(after.keys()).filter(|key| before.get(*key) != after.get(*key)).cloned().collect()
}

/// Why a template change of `fields` from `before` to `after` is no single
/// preference; None when it is one.
fn not_a_preference(fields: &BTreeSet<String>, before: &Value, after: &Value) -> Option<String> {
    let names: Vec<&str> = fields.iter().map(String::as_str).collect();
    match names.as_slice() {
        [] => Some("it changed nothing".to_owned()),
        [field] if PREFERENCES.contains(field) => None,
        ["model", "reasoningEffort"] => None,
        ["permissionLevel"] => {
            let rank = |value: &Value| value.as_str().and_then(|level| LEVELS.iter().position(|known| *known == level));
            match (rank(&before["permissionLevel"]), rank(&after["permissionLevel"])) {
                (Some(was), Some(is)) if is < was => None,
                _ => Some("it did not lower the permission level from one level to another, and a wider or unknown level is \
                    the user's to confirm".to_owned()),
            }
        }
        _ => Some(format!("it changed {}, which is not one preference ({} alone, a model with its effort, or a lower \
            permission level)", names.join(", "), PREFERENCES.join(", "))),
    }
}

/// The result's setting as checked, for the requests `requests` (number, ID)
/// this task's card went to, by `author`, with the result's `status`,
/// `deliverables` and `outcome` as given; None when left out.
pub(crate) fn validate(db: &Connection, requests: &[(i64, String)], author: &str, status: &str, deliverables: Option<&Value>,
    outcome: Option<&Value>, value: Option<&Value>) -> Result<Option<Checked>> {
    let Some(value) = value.filter(|value| !value.is_null()) else { return Ok(None) };
    let version = version(value)?;
    Ok(Some(match check(db, requests, author, status, deliverables, outcome, version)? {
        Ok(taken) => Checked::Taken(taken),
        Err(why) => Checked::NotTaken(why),
    }))
}

/// `validate`'s checks of templates `version`, in the module's order: the
/// setting as kept, or why it is not one.
fn check(db: &Connection, requests: &[(i64, String)], author: &str, status: &str, deliverables: Option<&Value>,
    outcome: Option<&Value>, version: i64) -> Result<std::result::Result<Value, String>> {
    macro_rules! not {
        ($($why:tt)*) => { return Ok(Err(format!($($why)*))) };
    }
    if status != "done" {
        not!("a setting closes its request only with status done; this result is {status}, for the user to confirm");
    }
    let given = deliverables.and_then(Value::as_array);
    if !given.is_some_and(|list| list.len() == 1 && list[0]["kind"] == "answer") {
        not!("a setting goes with one answer deliverable alone, saying what is set and where it applies");
    }
    let said = |field: &str| outcome.and_then(|o| o[field].as_str()).is_some_and(|text| !text.trim().is_empty());
    if said("remaining") || said("nextStep") {
        not!("outcome.remaining or outcome.nextStep says more is to do");
    }
    if outcome.and_then(|o| o["criteria"].as_array()).into_iter().flatten().any(|c| c["reportedStatus"] != "met") {
        not!("a criterion of outcome is reported not met or unknown");
    }
    let [(n, request)] = requests else {
        not!("this task's card went to {} requests; a setting closes one request on one card", requests.len());
    };
    let cards = super::progress::routed_tasks(db, request)?.len();
    if cards != 1 {
        not!("R-{n} went to {cards} cards; a setting closes a request on one card");
    }
    let row: Option<(Option<String>, Option<String>, String, String)> = db
        .query_row(
            "SELECT author_id,turn_id,at,changes FROM executor_template_changes WHERE version=?1 AND author_kind='agent'
             ORDER BY id DESC LIMIT 1",
            [version],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    let Some((by, turn, at, changes)) = row else { not!("Core keeps no lead's save of the templates as version {version}") };
    if by.as_deref() != Some(author) {
        not!("templates version {version} is not your save");
    }
    let Some(turn) = turn else { not!("Core did not record the Turn templates version {version} was saved in") };
    let Some((id, reply)) = started_by(db, author, &turn)? else {
        not!("the Turn templates version {version} was saved in was not started by the user's words to a request");
    };
    if id != *request {
        not!("the Turn templates version {version} was saved in was started by another request's words than R-{n}'s");
    }
    let newest = newest_follow_up(db, request)?;
    if reply != newest {
        let said = |m: Option<i64>| m.map_or_else(|| format!("R-{n}'s own words"), |m| format!("follow-up #{m}"));
        not!("templates version {version} was saved in the Turn {} started, and the user's newest words to R-{n} are {}",
            said(reply), said(newest));
    }
    let mixed: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM agent_receipts WHERE agent_id=?1 AND turn_id=?2 AND json_extract(data,'$.origin.kind')=?3
           AND json_extract(data,'$.origin.requestId') IS NOT ?4)",
        params![author, turn, super::ORIGIN, request],
        |r| r.get(0),
    )?;
    if mixed {
        not!("the Turn that saved templates version {version} also took another request's words");
    }
    let others: i64 = db.query_row(
        "SELECT (SELECT COUNT(*) FROM executor_template_changes WHERE author_id=?1 AND turn_id=?2 AND version<>?3)
              + (SELECT COUNT(*) FROM project_handover_versions WHERE written_by=?1 AND turn_id=?2)",
        params![author, turn, version],
        |r| r.get(0),
    )?;
    if others > 0 {
        not!("the Turn that saved templates version {version} also saved other templates or the handover; one setting is one write");
    }
    let changes: Vec<Value> = serde_json::from_str(&changes).unwrap_or_default();
    let [change] = changes.as_slice() else {
        not!("templates version {version} changed {} templates; a setting changes one", changes.len());
    };
    let template = change["id"].as_str().unwrap_or_default().to_owned();
    if change["before"].is_null() || change["after"].is_null() {
        not!("templates version {version} added or removed template {template}; a setting changes one that stays");
    }
    let fields = changed(&change["before"], &change["after"]);
    if let Some(why) = not_a_preference(&fields, &change["before"], &change["after"]) {
        not!("templates version {version} is no single preference of template {template}: {why}");
    }
    let current = crate::executor_templates::list_at(db, crate::executor_templates::KEY)?;
    let now = current.templates.iter().find(|t| t.id == template).map(serde_json::to_value).transpose()?;
    if now.as_ref() != Some(&change["after"]) {
        not!("template {template} is no longer as templates version {version} saved it");
    }
    Ok(Ok(json!({"request":n,"requestId":request,"turnId":turn,"kind":TEMPLATE,"version":version,"at":at,
        "template":template,"fields":fields})))
}

/// The Turns the user's words to `request` went into: (Agent, Turn) of each
/// receipt of its message and of its follow-ups that Core bound to one.
fn turns_of(db: &Connection, request: &str) -> Result<Vec<(String, String)>> {
    let mut query = db.prepare_cached(
        "SELECT DISTINCT r.agent_id, r.turn_id FROM agent_receipts r JOIN (
             SELECT front_agent_id AS agent, message_id AS client FROM project_requests WHERE id=?1
             UNION SELECT delivered_to, message_id FROM project_request_replies WHERE request_id=?1) w
           ON r.agent_id=w.agent AND r.client_id=w.client
         WHERE r.turn_id IS NOT NULL AND json_extract(r.data,'$.origin.requestId')=?1",
    )?;
    let turns = query.query_map([request], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?;
    Ok(turns)
}

/// Whether a Turn the user's words to `request` went into did work Core
/// records: saved templates or the handover, submitted a Job, or wrote a
/// task (a comment aside, as a front desk asks a card's Agent). Such a
/// request asked for more than an answer, so the front desk's answer alone
/// never closes it (closing.rs).
pub(super) fn worked_for(db: &Connection, request: &str) -> Result<bool> {
    for (agent, turn) in turns_of(db, request)? {
        let worked: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM executor_template_changes WHERE author_id=?1 AND turn_id=?2)
                 OR EXISTS(SELECT 1 FROM project_handover_versions WHERE written_by=?1 AND turn_id=?2)
                 OR EXISTS(SELECT 1 FROM local_jobs WHERE agent_id=?1 AND json_extract(data,'$.source.turnId')=?2)
                 OR EXISTS(SELECT 1 FROM collaboration_task_activity WHERE json_extract(data,'$.source.turnId')=?2
                      AND json_extract(data,'$.source.agentId')=?1 AND json_extract(data,'$.kind')<>'comment')",
            params![agent, turn],
            |r| r.get(0),
        )?;
        if worked {
            return Ok(true);
        }
    }
    Ok(false)
}
