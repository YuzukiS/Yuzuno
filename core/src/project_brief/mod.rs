//! Project Briefs (T-85, docs/home-v1.md): what each Project's Agents tell
//! the user, kept by Core outside the conversations. Agents write them with
//! `brief_update`; Home (see `home`) shows them beside the facts Core holds.
//!
//! Only rules a machine can check are enforced: shape and per-block limits
//! (the generated validator, results::Validator), the version an update was
//! based on, who owns a section, and the per-Brief limits. What a section
//! says is never judged, and nothing is derived from conversations. An
//! accepted update leaves a receipt bound to the Agent, its Project and the
//! Turn Core vouches for (results::reliable_turn); the turn-end check reads
//! those receipts through the functions below.
//!
//! Rust naming: `store::Brief` is an Agent's listed view; everything here is
//! a Project Brief.
/// The user's notes on an ask, apart from its reply (YN-213).
mod ask_notes;
mod attachments;
mod cards;
/// The end of a task archives its cards (YN-86 S2a), in the transaction
/// that ends it (collaboration_store.rs `save_task`).
pub(crate) use cards::{lead_left, task_closed};
/// What the Project's requests read of cards and write as one (YN-86 S3a-2,
/// project_requests): a card by its key or identity, who answers for a
/// task's card, its Asks, and the card project_route puts.
pub(crate) use cards::{asks_of, bound_card, card_by_identity, card_key, key_used, live_card, live_card_tasks, open_ask_ties, responsible_agent,
    responsible_json, status_versions, task_ended};
/// A report a task's result names as delivered (YN-208): found by its key
/// when the result is submitted, read by its identity and version since.
mod delivered;
pub(crate) use delivered::{named_report, report_now};
/// A Workspace backup's hold on Brief attachment files (T-192), and an
/// interactive preview's on one (YN-10).
pub(crate) use attachments::{hold as hold_attachment, hold_all as hold_attachments, Hold as AttachmentHold};
#[cfg(test)]
pub(crate) use attachments::{collect_garbage as collect_attachment_garbage, held as attachment_held};
mod editors;
mod home;
mod compact;
mod json_response;
pub(crate) use compact::HomeSnapshots;
/// The Needs you item of an executor the user dispatched (T-36 S3), for web push too (T-43 S4a).
pub(crate) use home::{accepted_there, executor_need};
/// What a message to a Project shares with a reply from Home (YN-86 S3a,
/// project_requests): its limit and the Turn it joins.
pub(crate) use home::{follow_up_turn, MAX_REPLY};
mod http;
/// A kept image's size from its header alone, within a budget (T-19 HM:B14).
mod image_header;
/// Issues of a report that comes out in issues (YN-289): the newest one and whether it was read.
mod issues;
mod presentation;
pub(crate) use presentation::{add_chat_hint, ChatHints};
#[cfg(test)]
pub(crate) use presentation::BRIEF_CHAT;
/// Home cards that refresh themselves (YN-113 R1): the timer that wakes their owners.
pub(crate) mod refresh;
/// What writes those refreshes (YN-113 R2): brief_update's `refresh`, the user's routes.
mod refresh_writes;
mod refs;
/// The user's answer to a task's Ask, kept in that task's activity (R-84 ④).
mod reply_record;
mod research;
/// What a report's put keeps of its last version (YN-248 ①).
mod revision;
mod sections;
mod update;
/// How each card brief_update writes shows on Home, in its answer (YN-209).
mod faces;
mod patch;
mod writes;
#[cfg(test)]
mod faces_tests;
#[cfg(test)]
mod preview_tests;
#[cfg(test)]
mod refresh_tests;
#[cfg(test)]
mod refresh_write_tests;
#[cfg(test)]
mod issue_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod length_tests;

use crate::{model::now, store::Store, workspace::Workspace};
use anyhow::{bail, ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::sync::Arc;

/// A section's attachment as Core keeps it, for an interactive preview
/// (previews.rs): its snapshot file, that file's SHA-256 (its name) and the
/// section version it is of.
pub(crate) struct AttachmentFile {
    pub path: std::path::PathBuf,
    pub sha256: String,
    pub version: i64,
}

/// The kept file of a section's attachment, in the version given (that one
/// or none) or the section's latest.
pub(crate) async fn attachment_file(ws: &Arc<Workspace>, project: &str, section: &str, name: &str, version: Option<i64>)
    -> Result<AttachmentFile> {
    let cache = attachments::dir(&ws.data_dir);
    let (project, section, name) = (project.to_owned(), section.to_owned(), name.to_owned());
    let found = ws.stored(move |store| {
        let row = match attachments::find_section(store, &project, &section, version)? {
            Ok(row) => row,
            Err(missing) => return Ok(Err(missing)),
        };
        Ok(attachments::snapshot_of(&cache, &row, &name).map(|(path, attachment)| AttachmentFile {
            path,
            sha256: attachment["sha256"].as_str().unwrap_or_default().to_owned(),
            version: row.version,
        }))
    }).await?;
    found.map_err(|missing| anyhow::anyhow!("{}: {}", missing.code, missing.message))
}

/// For other modules' tests (previews.rs): Agent `agent` puts section `key`
/// with the file at `file` as its one attachment, as its brief_update would
/// in a Turn of its own (it joins a new Project if it is in none, and leads
/// it, since only a lead writes a report: YN-2 S4). Returns the Project,
/// section, name and version, and the attachment as kept.
#[cfg(test)]
pub(crate) async fn attach_for_test(ws: &Arc<Workspace>, agent: &str, key: &str, file: &std::path::Path) -> Value {
    let own = crate::projects::agent_project(&ws.store.db.read().unwrap(), agent).unwrap();
    let project = match own {
        Some(project) => project,
        None => {
            let project = ws.store.create_project("Previews", Default::default()).unwrap().id;
            ws.store.set_agent_project(agent, Some(&project)).unwrap();
            project
        }
    };
    // The user's choice of leads, saved as the settings page saves it.
    let leads = crate::agent_roles::get(&ws.store, &project).unwrap();
    if !leads.lead_agent_ids.iter().any(|id| id == agent) {
        let mut ids = leads.lead_agent_ids;
        ids.push(agent.to_owned());
        crate::agent_roles::save(&ws.store, &project, leads.version, ids).unwrap();
    }
    ws.store.update(agent, "test/running", &json!({}), |d| {
        if !d.turns.iter().any(|t| t["status"] == "inProgress") {
            d.turns.push(json!({"id":"t-attach","status":"inProgress","items":[]}));
        }
        d.agent.status = "working".into();
        d.agent.connection_state = "connected".into();
    }).unwrap();
    let expected = sections::brief_version(&ws.store.db.read().unwrap(), &project).unwrap();
    let name = file.file_name().unwrap().to_string_lossy().into_owned();
    let body = json!({"root":"body","elements":{"body":{"type":"BriefBody","props":{},"children":["note"]},
        "note":{"type":"Markdown","props":{"text":"A page."}}}});
    let change = json!({"op":"put","key":key,"kind":"report","title":"Designs","body":body,"attachments":[{"name":name,"path":file}]});
    let input = json!({"requestId":format!("attach-{key}-{expected}"),"expectedVersion":expected,"changes":[change]});
    let answer = update::update(ws, &update::Checker::Fake(|section| Ok(section.clone())), agent, input).await.unwrap();
    assert!(answer.is_ok(), "{answer:?}");
    let row = sections::find(&ws.store.db.read().unwrap(), &project, key, None).unwrap().unwrap();
    let attachment = &row.data["attachments"][0];
    json!({"projectId":project,"section":key,"name":name,"version":row.version,
        "sha256":attachment["sha256"],"snapshot":attachment["snapshot"],"size":attachment["size"]})
}

pub(crate) use update::TOOL as UPDATE_TOOL;

pub(crate) const MAX_TOPICS: usize = 12;
pub(crate) const MAX_SUBTOPICS: usize = 4;
pub(crate) const MAX_ATTACHMENTS: usize = 12;
/// A file up to this size is kept as it was; a larger one is referenced.
pub(crate) const SNAPSHOT_FILE_BYTES: u64 = 25 * 1024 * 1024;
/// Snapshots one Brief keeps, live sections and history together.
pub(crate) const SNAPSHOT_BRIEF_BYTES: u64 = 1024 * 1024 * 1024;
/// Seen reports and removed or resolved sections stay this long.
pub(crate) const HISTORY_DAYS: i64 = 30;
/// Turns ended without an update are shown on Home for this long.
pub(crate) const MISSING_HOURS: i64 = 24;
/// Turn outcomes (`project_brief_turns.outcome`). Only `reminded` may still
/// change; every other outcome is final once recorded.
pub const OUTCOMES: [&str; 6] = ["updated", "noChange", "missing", "reminded", "remindFailed", "skipped"];

#[cfg(test)]
const TOOLS: [&str; 3] = ["brief_get", "brief_update", "brief_guide"];
const GUIDE_PARTS: [&str; 9] = ["sections", "ask", "content", "charts", "research", "attachments", "limits", "errors", "examples"];

fn contract() -> &'static Value {
    crate::results::contract_value()
}

/// The contract's `brief` part. None while the generated contract predates
/// Project Briefs: tools still list (with the texts below), and sections are
/// not accepted, since nothing could check them.
fn brief_contract() -> Option<&'static Value> {
    contract().get("brief").filter(|brief| brief.is_object())
}

fn contract_text(value: &'static Value) -> Option<&'static str> {
    value.as_str().filter(|text| !text.trim().is_empty())
}

const FALLBACK_RULES: &str = "Project Brief rules (Yuzuno). Nothing requires a Brief update each Turn: update it when something changed. \
Leads edit Home; the user chooses leads. When editContent=false and writeOwnAsk=true, only your own Asks are allowed, removing your own older sections, \
and the card of a Task you answer for: its status or report at its key (yn-90), bound with task; as its current executor, also sub-topics under it. \
When writeOwnAsk=false the Brief is read-only. \
Call brief_get, then brief_update with the expectedVersion it returned: put, resolve, remove or claim your sections. A rejected call changes nothing: fix the listed problems \
(on version_conflict merge into the latest sections attached) and call again with a new requestId. \
Only a section's owner changes it, apart from a Task's card, which its Project's leads and the Agent answering for the Task write too; \
to add to another Agent's topic, put a sub-topic such as topic/review. \
Kinds: ask (a question with options, freeText, form or choice; a reply marks it replied and it stays until you resolve it once handled), \
report (leaves when the user marks it seen), status (current data with asOf and validFor). \
Write conclusions, decisions and asks for the user, not a transcript; the Brief does not replace your reply. \
Details and examples: brief_guide.";

const FALLBACK_GUIDE: &str = "Project Brief guide.\n\
Sections: brief_update changes take op put, edit, patch, resolve, remove or claim, and a key: topic or topic/sub (lowercase letters, digits, -). \
At most 12 topics with 4 report or status sub-topics each (Asks take none); a card of an open task (a topic whose own section has task) does not count, one per task: it leaves with its task. Only the owner changes a section, apart from a Task's card, which its Project's leads and the Agent answering for the Task write too; add to another Agent's topic with a sub-topic. \
A section whose owner was closed or deleted can be claimed by an Agent of the same Project; change it in a later brief_update.\n\
put: {op:'put', key, kind:'ask'|'report'|'status', title, body or markdown, ask?, status?, time?, attachments?}. body is {root, elements} with a BriefBody root; markdown is the section's text as one Markdown block.\n\
edit: {op:'edit', key, elements:{id: block}, status?} replaces those blocks of your section by id and keeps everything else; a status section's edit may send status alone.\n\
patch: {op:'patch', key, patch:[RFC 6902 operations on the body], status?} changes single values and keeps what edit keeps; the whole section is checked again. \
On an array, @<id> names the item whose id it is, e.g. /elements/runs/props/rows/@r8/cells/status.\n\
ask: ask.question plus at least one of reply.options (2-8), reply.freeText, reply.form or reply.choice. \
A user's reply marks it replied (out of Needs you, listed in brief_get you.repliedAsks); resolve it once handled: a preference when taken in, \
an authorized action only after it is done, with its result on the Task or Brief. While it runs or after it fails, keep it replied and report progress.\n\
status: status.asOf (ISO time: when you checked the facts, never later than now; more than 5 minutes ahead is refused) and status.validFor (seconds); it greys out when stale. \
An edit of blocks or a patch without status sets asOf to the time of the write.\n\
attachments: up to 12 per section, {name, path (absolute, on the Core host) or url (https), caption?}. Files up to 25 MB are kept as snapshots; \
charts read only snapshot data files (CSV, JSON, JSONL).\n\
errors: a rejection lists problems with a code, a path and the guide part to read; nothing was changed.";

/// Where an outcome belongs on Home, in one sentence (BRIEF_OUTCOME_HINT in
/// brief-contract.ts): shown to content editors only, and only as advice.
pub fn outcome_hint() -> &'static str {
    brief_contract().and_then(|brief| contract_text(&brief["outcomeHint"])).unwrap_or(FALLBACK_HINT)
}

const FALLBACK_HINT: &str = "Home: a lasting finding, decision or stage result goes in a short report linked to its Task and sources; \
a current state in a status; a choice for the user in an ask. A yuzuno-ui block in your reply shows only in the conversation.";

/// The hard rules, at most 1500 characters, in the MCP server instructions.
pub fn hard_rules() -> &'static str {
    brief_contract().and_then(|brief| contract_text(&brief["hardRules"])).unwrap_or(FALLBACK_RULES)
}

fn description(tool: &str) -> &'static str {
    let generated = brief_contract().and_then(|brief| contract_text(&brief["toolDescriptions"][tool]));
    generated.unwrap_or(match tool {
        "brief_get" => "Read your Project's Brief: its version and sections (with owners and ask state), what you own and your asks the user replied to; the limits are in brief_guide limits. Call it before brief_update; its version is your expectedVersion.",
        "brief_update" => "Change your Project's Brief, once per Turn: put, edit (replace blocks by id), resolve, remove or claim sections, or noChange:true when nothing of yours changed. Needs the expectedVersion from brief_get; it is rejected, with those sections as they are now and an index of the Brief attached, when a section it changes was written since. Rejections list problems to fix; see brief_guide. An accepted update, or a validateOnly check that passes, says in cards how each report or status card shows on Home (brief_guide content).",
        _ => "The Project Brief guide: section kinds, keys and owners, asks, content blocks, charts, attachments, limits and rejection codes, with examples. Pass part to read one part.",
    })
}

fn guide_parts() -> Vec<String> {
    match brief_contract().and_then(|brief| brief["guideParts"].as_object()) {
        Some(parts) if !parts.is_empty() => parts.keys().cloned().collect(),
        _ => GUIDE_PARTS.iter().map(|part| part.to_string()).collect(),
    }
}

/// One of the three Brief tools, as collaboration_store lists them.
pub(crate) fn tool_definition(name: &str) -> Value {
    let project = json!({"type":"string","description":"Project ID from projects_list. Omit for your own Project."});
    let (properties, required): (Value, &[&str]) = match name {
        "brief_get" => (json!({"projectId":project,"keys":{"type":"array","maxItems":MAX_KEYS,"items":{"type":"string"},
            "description":"Omit for every section with its body. [] for an index of the sections without bodies; [key, ...] for those sections in full, with the index."}}), &[]),
        "brief_update" => (update_properties(project), &["requestId", "expectedVersion"]),
        "brief_guide" => (
            json!({"part":{"type":"string","enum":guide_parts(),"description":"One part of the guide; omit for all of it."}}),
            &[],
        ),
        _ => panic!("unknown Brief tool {name}"),
    };
    let mut tool = json!({"name":name,"description":description(name),
        "inputSchema":{"type":"object","properties":properties,"required":required,"additionalProperties":false}});
    if name != "brief_guide" {
        // Claude loads these without a tool search (see docs/home-v1.md).
        tool["_meta"] = json!({"anthropic/alwaysLoad":true});
    }
    tool
}

fn update_properties(project: Value) -> Value {
    let attachment = json!({"type":"object","additionalProperties":false,"required":["name"],"properties":{
        "name":{"type":"string","pattern":"^[\\w.-]{1,80}$"},
        "path":{"type":"string","description":"Absolute path of a file on the Core host. Up to 25 MB it is kept as a snapshot; otherwise only referenced."},
        "url":{"type":"string","description":"An https link, shown only as a link."},
        "caption":{"type":"string"}}});
    json!({
        "requestId":{"type":"string","minLength":1,"maxLength":128,"description":"Stable retry key. Reuse only when retrying exactly this update."},
        "projectId":project,
        "expectedVersion":{"type":"integer","minimum":0,"description":"The Brief version brief_get returned (0 for a Brief with no sections yet)."},
        "noChange":{"type":"boolean","description":"true, with no changes: nothing of yours changed in this Turn."},
        "validateOnly":{"type":"boolean","description":"true: only pre-check this update: the checks before its write, nothing written or reserved, not this Turn's update. The write itself checks again and can still refuse it."},
        "changes":{"type":"array","maxItems":update::MAX_CHANGES,"items":{"type":"object","required":["op","key"],"properties":{
            "op":{"type":"string","enum":["put","edit","patch","resolve","remove","claim"]},
            "key":{"type":"string","description":"topic or topic/sub: lowercase letters, digits and -, each part up to 48 characters."},
            "kind":{"type":"string","enum":["ask","report","status"]},
            "title":{"type":"string","minLength":1,"maxLength":120},
            "body":{"type":"object","description":"A json-render spec {root, elements} with a BriefBody root; see brief_guide content."},
            "markdown":{"type":"string","description":"For put, instead of body: the section's text as one Markdown block (id text); registered attachments are shown after it (id files). See brief_guide sections."},
            "size":{"type":"string","enum":["small","wide","large"],"description":"With markdown: the card's size on Home, as BriefBody summary size."},
            "elements":{"type":"object","description":"For edit: block ids mapped to their new {type, props, children?}; the section's other blocks, title, attachments and ask state are kept. See brief_guide sections."},
            "patch":{"type":"array","minItems":1,"maxItems":patch::MAX_OPS,"description":"For patch: RFC 6902 operations on the section's body, paths being JSON Pointers into it, e.g. [{op:\"replace\", path:\"/elements/refs/props/items/3/note\", value:\"Merged.\"}]; on an array @<id> names the item with that id, e.g. /elements/t/props/rows/@r8/cells/status. Kept as an edit keeps; the whole section is checked again. See brief_guide sections.",
                "items":{"type":"object","required":["op","path"],"properties":{"op":{"type":"string","enum":patch::OPS},"path":{"type":"string"},"from":{"type":"string"},"value":{}}}},
            "ask":{"type":"object","description":"For kind ask: {question, reply:{options?, freeText?, form?, choice?}}."},
            "status":{"type":"object","description":"For kind status: {asOf: ISO time, validFor: seconds}."},
            "time":{"type":"object","description":"{due?, eta?, nextUpdate?} as ISO times."},
            "attachments":{"type":"array","maxItems":MAX_ATTACHMENTS,"items":attachment},
            "task":{"type":["string","null"],"description":"put or edit, by a lead, or by whoever answers for a Task (its current executor, else its assignee) for that Task's card at its key (yn-90 for YN-90): the Task this section is the card of, e.g. YN-90 or T-12; null unbinds it. A put without task keeps it. See brief_guide sections."},
            "refresh":{"type":["object","null"],"description":"put or edit of a report, by a lead: {every: day|hours|week, at?, hours?, days?, zone?, instruction, paused?} makes it refresh itself; null removes it; a put without it keeps it. Creating, speeding up or a new instruction only in a Turn the user started. See brief_guide refresh."},
            "drops":{"type":"array","maxItems":revision::MAX_DROPS,"items":{"type":"string"},"description":"put of a report: what it leaves out of the report's last version on purpose, by block id, and \"summary.visual\" for the card's figure. Without it, a put that leaves out that figure or a structured block (table, chart, Metrics, Findings, Plan...) is refused with visual_dropped, which lists them. To change only words, edit or patch instead. See brief_guide sections."}}}}
    })
}

/// The schema version the validator's Brief answers carry.
pub(crate) fn brief_schema_version() -> Option<u64> {
    brief_contract().and_then(|brief| brief["schemaVersion"].as_u64())
}

/// What brief_get reports as limits: the contract's (Core enforces the same
/// numbers, see tests), or Core's own while the contract has none.
fn limits() -> Value {
    if let Some(limits) = brief_contract().map(|brief| &brief["limits"]).filter(|limits| limits.is_object()) {
        return limits.clone();
    }
    json!({"topics":MAX_TOPICS,"subtopicsPerTopic":MAX_SUBTOPICS,
        "attachments":MAX_ATTACHMENTS,"snapshotFileBytes":SNAPSHOT_FILE_BYTES,
        "snapshotBriefBytes":SNAPSHOT_BRIEF_BYTES,"historyDays":HISTORY_DAYS,"recentlyLeft":sections::RECENTLY_LEFT})
}

/// `brief_guide`: the guide generated from the contract, whole or one part.
pub(crate) fn guide(input: &Value) -> Result<Value> {
    if let Some(key) = input.as_object().and_then(|o| o.keys().find(|key| *key != "part")) {
        bail!("invalid_input: unknown argument {key}");
    }
    let part = match input.get("part") {
        None | Some(Value::Null) => None,
        Some(Value::String(part)) => Some(part.as_str()),
        _ => bail!("invalid_input: part must be a string"),
    };
    let generated = brief_contract();
    let text = match (part, generated.and_then(|brief| brief["guideParts"].as_object())) {
        (Some(part), Some(parts)) => parts.get(part).and_then(Value::as_str).with_context(|| {
            format!("invalid_input: part is one of {}", parts.keys().cloned().collect::<Vec<_>>().join(", "))
        })?,
        (Some(part), None) => {
            ensure!(GUIDE_PARTS.contains(&part), "invalid_input: part is one of {}", GUIDE_PARTS.join(", "));
            FALLBACK_GUIDE
        }
        (None, _) => generated.and_then(|brief| contract_text(&brief["guide"])).unwrap_or(FALLBACK_GUIDE),
    };
    Ok(json!({"schemaVersion":brief_schema_version(),"part":part,"guide":text}))
}

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    // One row per section: the live one per key (live=1), and history (seen
    // reports, removed and resolved sections). A key's versions keep rising
    // across both, so a version once seen never names newer content.
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS project_brief_editors(
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        version INTEGER NOT NULL, editor_ids TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS project_briefs(
        project_id TEXT PRIMARY KEY, version INTEGER NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS project_brief_sections(
        seq INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, key TEXT NOT NULL,
        live INTEGER NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL,
        owner_id TEXT NOT NULL, owner_name TEXT NOT NULL, data TEXT NOT NULL,
        ask_state TEXT, ask_since TEXT, replied_at TEXT, reply_text TEXT, deferred_until TEXT,
        updated_at TEXT NOT NULL, updated_turn_id TEXT, history_reason TEXT, history_at TEXT);
        CREATE UNIQUE INDEX IF NOT EXISTS project_brief_sections_live
        ON project_brief_sections(project_id,key) WHERE live=1;
        CREATE INDEX IF NOT EXISTS project_brief_sections_history
        ON project_brief_sections(project_id,history_at) WHERE live=0;
        CREATE TABLE IF NOT EXISTS project_brief_seen(
        project_id TEXT NOT NULL, key TEXT NOT NULL, version INTEGER NOT NULL, at TEXT NOT NULL,
        PRIMARY KEY(project_id,key));
        CREATE TABLE IF NOT EXISTS project_brief_receipts(
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, project_id TEXT NOT NULL, turn_id TEXT NOT NULL,
        session_id TEXT, kind TEXT NOT NULL, request_id TEXT NOT NULL, version INTEGER NOT NULL,
        created_at TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS project_brief_receipts_turn ON project_brief_receipts(agent_id,turn_id);
        CREATE TABLE IF NOT EXISTS project_brief_turns(
        agent_id TEXT NOT NULL, turn_id TEXT NOT NULL, project_id TEXT NOT NULL, outcome TEXT NOT NULL,
        reminders INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY(agent_id,turn_id));
        CREATE INDEX IF NOT EXISTS project_brief_turns_project ON project_brief_turns(project_id,updated_at);
        -- The snapshot index: which section row keeps which snapshot file.
        CREATE TABLE IF NOT EXISTS project_brief_snapshots(
        section_seq INTEGER NOT NULL, project_id TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL,
        PRIMARY KEY(section_seq,sha256));
        CREATE INDEX IF NOT EXISTS project_brief_snapshots_sha ON project_brief_snapshots(sha256);",
    )?;
    // lineage: the seq of the section a row continues on Home (see update.rs,
    // put after a Seen); NULL when it is its own. Older Cores ignore it.
    // reply_form: the form answers Home checked for the replied version of
    // an ask (YN-74), {version, formId, answers by option id}; what Core
    // itself reads of an approval (cleanup_apply), never the reply's text.
    let has_reply_form: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('project_brief_sections') WHERE name='reply_form')", [], |r| r.get(0))?;
    if !has_reply_form {
        db.execute_batch("ALTER TABLE project_brief_sections ADD COLUMN reply_form TEXT")?;
    }
    // reply_images: the images the user's reply to the replied version of an
    // ask carried (YN-134), a JSON array of their IDs; NULL without any.
    // Shown on Home's answered ask; older Cores ignore it.
    let has_reply_images: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('project_brief_sections') WHERE name='reply_images')", [], |r| r.get(0))?;
    if !has_reply_images {
        db.execute_batch("ALTER TABLE project_brief_sections ADD COLUMN reply_images TEXT")?;
    }
    // reply_files: the files the user's reply to the replied version of an ask
    // carried (YN-145), a JSON array of their references; NULL without any.
    let has_reply_files: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('project_brief_sections') WHERE name='reply_files')", [], |r| r.get(0))?;
    if !has_reply_files {
        db.execute_batch("ALTER TABLE project_brief_sections ADD COLUMN reply_files TEXT")?;
    }
    // reply_snapshot: the replied version of an ask as the user answered it
    // (YN-223), the same format-1 snapshot the reply's conversation receipt
    // keeps (input_origin HOME_FORMAT): question, options, choice, words and
    // a form's answers. Home's answered ask is drawn from it; NULL for a
    // reply from before it was kept. Older Cores ignore it.
    let has_reply_snapshot: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('project_brief_sections') WHERE name='reply_snapshot')", [], |r| r.get(0))?;
    if !has_reply_snapshot {
        db.execute_batch("ALTER TABLE project_brief_sections ADD COLUMN reply_snapshot TEXT")?;
    }
    // reply_agent, reply_client: the message the replied version shows
    // (YN-223), by the Agent it went to and its clientMessageId: its receipt
    // places it among the user's other replies to that version, so only a
    // reply delivered after it marks the ask again. NULL for a reply from
    // before they were kept, which those receipts place as far as they can.
    for column in ["reply_agent", "reply_client"] {
        let has: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('project_brief_sections') WHERE name=?1)", [column], |r| r.get(0))?;
        if !has {
            db.execute_batch(&format!("ALTER TABLE project_brief_sections ADD COLUMN {column} TEXT"))?;
        }
    }
    let has_lineage: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('project_brief_sections') WHERE name='lineage')", [], |r| r.get(0))?;
    if !has_lineage {
        db.execute_batch("ALTER TABLE project_brief_sections ADD COLUMN lineage INTEGER")?;
    }
    // How each key's newest section last left the live Brief: its owner,
    // identity, version and why (seen, removed, resolved). One small row
    // per key, kept when history expires, so a seen report's owner writing
    // it again continues the same section however long after, and versions
    // keep rising (see update.rs).
    let has_endings: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_brief_endings')", [], |r| r.get(0))?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS project_brief_endings(
        project_id TEXT NOT NULL, key TEXT NOT NULL, owner_id TEXT NOT NULL, identity INTEGER NOT NULL,
        version INTEGER NOT NULL, reason TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY(project_id,key));",
    )?;
    if !has_endings {
        // Keys whose newest row is already history when this table appears.
        db.execute(
            "INSERT OR IGNORE INTO project_brief_endings(project_id,key,owner_id,identity,version,reason,at)
             SELECT s.project_id,s.key,s.owner_id,COALESCE(s.lineage,s.seq),s.version,COALESCE(s.history_reason,'removed'),
             COALESCE(s.history_at,s.updated_at) FROM project_brief_sections s WHERE s.live=0
             AND s.seq=(SELECT MAX(seq) FROM project_brief_sections t WHERE t.project_id=s.project_id AND t.key=s.key)",
            [],
        )?;
    }
    // The Brief version of each key's last Agent write, and a base row per
    // Project (writes.rs): section-level checks of brief_update (T-9).
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS project_brief_writes(
        project_id TEXT NOT NULL, key TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(project_id,key));",
    )?;
    // The newest version of each report the user's browser showed whole while
    // it was live (YN-86), by the section's identity on Home, which is never
    // given to another section: a receipt of reading, apart from the Seen
    // mark (project_brief_seen), which puts a report into history. Older
    // Cores ignore it.
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS project_brief_opened(
        project_id TEXT NOT NULL, section_id INTEGER NOT NULL, key TEXT NOT NULL, version INTEGER NOT NULL,
        at TEXT NOT NULL, PRIMARY KEY(project_id,section_id));",
    )?;
    // The issues of a report that comes out in issues the user has read
    // (YN-289 R2), by the card's identity on Home and the issue's edition
    // id: each the version it was read at, and when. A new table beside the
    // rest, which it changes nothing of; older Cores ignore it.
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS project_brief_issue_reads(
        project_id TEXT NOT NULL, section_id INTEGER NOT NULL, issue TEXT NOT NULL, version INTEGER NOT NULL,
        at TEXT NOT NULL, PRIMARY KEY(project_id,section_id,issue));",
    )?;
    // task_id: the task a section is the card of (YN-86 S2a), by its
    // internal ID, as a lead's `task` set it; NULL for every section written
    // before, which keeps showing as it did. Added once, on any open; a
    // Core that already has it changes nothing. Older Cores ignore it, and
    // their put of a bound section keeps it, as it keeps lineage.
    let has_task: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('project_brief_sections') WHERE name='task_id')", [], |r| r.get(0))?;
    if !has_task {
        db.execute_batch("ALTER TABLE project_brief_sections ADD COLUMN task_id TEXT")?;
    }
    db.execute_batch(
        "CREATE INDEX IF NOT EXISTS project_brief_sections_task ON project_brief_sections(task_id)
         WHERE live=1 AND task_id IS NOT NULL;",
    )?;
    // author_id, author_name, author_version: who wrote each version's
    // content, and the version they wrote (YN-212 C1). A task's card is
    // written by its Project's leads and the one who answers for its task, not
    // only by its owner, so the owner no longer says who wrote it. A row reads
    // as its author's only while its version is the one the author wrote
    // (sections.rs COLUMNS): a row an older Core writes leaves them NULL, and
    // one it edits in place gets a new version with the author left as it
    // was; both read as their owner's, as every version did before. Filled
    // from the owner once, when added; a row left unfilled by an open that
    // stopped between the steps reads as its owner's too.
    let has_column = |name: &str| -> Result<bool> {
        Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('project_brief_sections') WHERE name=?1)", [name], |r| r.get(0))?)
    };
    let fill = !has_column("author_version")?;
    for column in ["author_id TEXT", "author_name TEXT", "author_version INTEGER"] {
        let name = column.split(' ').next().unwrap_or_default();
        if !has_column(name)? {
            db.execute_batch(&format!("ALTER TABLE project_brief_sections ADD COLUMN {column}"))?;
        }
    }
    if fill {
        db.execute_batch("UPDATE project_brief_sections SET author_id=owner_id,author_name=owner_name,author_version=version")?;
    }
    // The cards that refresh themselves (YN-113), by their identity on Home.
    // Older Cores ignore it.
    refresh::migrate(db)?;
    // The user's notes on an ask (YN-213), apart from its reply. Older Cores
    // ignore them.
    ask_notes::migrate(db)?;
    Ok(())
}

/// A released executor's live sections become `to`'s, as a claim makes
/// them (executor_archiving.rs, T-36 S2): in each Project the Brief moves on
/// as a write of exactly those keys, recorded like any other (writes.rs), so
/// an update read before it to another section is no version conflict.
/// Content, versions of the sections and seen state are unchanged.
pub(crate) fn hand_over(db: &Connection, from: &str, to: &str, name: &str) -> Result<()> {
    let mut handed: std::collections::BTreeMap<String, Vec<String>> = Default::default();
    {
        let mut query = db.prepare("SELECT project_id,key FROM project_brief_sections WHERE owner_id=?1 AND live=1")?;
        for row in query.query_map([from], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
            let (project, key) = row?;
            handed.entry(project).or_default().push(key);
        }
    }
    let at = now();
    for (project, keys) in &handed {
        let before = sections::brief_version(db, project)?;
        db.execute(
            "INSERT INTO project_briefs(project_id,version,updated_at) VALUES(?1,1,?2)
             ON CONFLICT(project_id) DO UPDATE SET version=version+1,updated_at=excluded.updated_at",
            params![project, at],
        )?;
        let version = sections::brief_version(db, project)?;
        let keys: Vec<&str> = keys.iter().map(String::as_str).collect();
        writes::record(db, project, before, version, &keys)?;
    }
    db.execute("UPDATE project_brief_sections SET owner_id=?2,owner_name=?3 WHERE owner_id=?1 AND live=1", params![from, to, name])?;
    Ok(())
}

/// A deleted Agent's turn records and receipts go with it. Its sections
/// stay, owned by a deleted Agent, for another Agent of the Project to claim.
pub(crate) fn delete_agent(db: &Connection, id: &str) -> Result<()> {
    db.execute("DELETE FROM project_brief_turns WHERE agent_id=?1", [id])?;
    db.execute("DELETE FROM project_brief_receipts WHERE agent_id=?1", [id])?;
    Ok(())
}

/// The Project whose Brief this Agent may edit: Some while it belongs to a
/// Project that is not archived and leads it (YN-2 S4: a lead edits Home).
pub fn agent_edits_brief(store: &Store, agent_id: &str) -> Result<Option<String>> {
    let db = store.db.read()?;
    let Some(project) = crate::projects::agent_project(&db, agent_id)? else { return Ok(None) };
    Ok(match crate::projects::project_labels(&db)?.get(&project) {
        Some((_, false)) if editors::can_edit(store, &db, &project, agent_id)? => Some(project),
        _ => None,
    })
}

/// What a Home content editor is told beside an outcome: where it goes
/// (`outcome_hint`), and how the user prefers results presented when they
/// said so (`presentation`, T-175). Advice only.
pub struct HomeAdvice {
    pub hint: &'static str,
    pub preference: Option<String>,
}

impl HomeAdvice {
    fn read(db: &Connection) -> Result<Self> {
        Ok(Self { hint: outcome_hint(), preference: presentation::for_agents(db)? })
    }

    /// Sets `homeHint`, and `homePreference` when the user has one.
    pub fn apply(&self, value: &mut Value) {
        value["homeHint"] = self.hint.into();
        if let Some(preference) = &self.preference {
            value["homePreference"] = preference.as_str().into();
        }
    }

    /// What a result's mail adds for the editor it reaches: the user's
    /// preference as a line, when they set one; nothing else. The hint is
    /// the Brief rules of the MCP server's instructions and brief_get's
    /// `homeHint` again (YN-260), so the mail leaves it out.
    pub fn lines(&self) -> String {
        self.preference.as_ref().map(|preference| format!("\n{preference}")).unwrap_or_default()
    }
}

/// The Home advice for an Agent that may edit the Brief of this task's
/// Project; None for anyone else, Ask-only members included.
pub fn home_hint(store: &Store, db: &Connection, task_id: &str, agent: &str) -> Result<Option<HomeAdvice>> {
    Ok(match crate::projects::task_projects(db, &[task_id])?.get(task_id) {
        Some(project) if editors::can_edit(store, db, project, agent)? => Some(HomeAdvice::read(db)?),
        _ => None,
    })
}

/// The Home advice for an Agent that may edit its own Project's Brief.
pub fn own_home_hint(store: &Store, db: &Connection, agent: &str) -> Result<Option<HomeAdvice>> {
    Ok(match crate::projects::agent_project(db, agent)? {
        Some(project) if editors::can_edit(store, db, &project, agent)? => Some(HomeAdvice::read(db)?),
        _ => None,
    })
}

/// The Project whose Brief this Agent must update before each Turn ends:
/// none (T-154). An editor updates its sections when something changed,
/// and no Turn is held or reminded for want of an update; the turn-end
/// check (brief_turns) and the Claude Stop hook therefore never act.
pub fn agent_must_update_brief(_store: &Store, _agent_id: &str) -> Result<Option<String>> {
    Ok(None)
}

/// The kind of the receipt Core gave this Turn: "updated" if any accepted
/// update changed the Brief, else "noChange"; None without one.
pub fn turn_receipt(store: &Store, agent_id: &str, turn_id: &str) -> Result<Option<String>> {
    Ok(store.db.read()?.query_row(
        "SELECT kind FROM project_brief_receipts WHERE agent_id=?1 AND turn_id=?2
         ORDER BY kind='updated' DESC LIMIT 1",
        params![agent_id, turn_id],
        |r| r.get(0),
    ).optional()?)
}

/// Records how a Turn ended for its Brief. False, and nothing changed, if
/// its outcome is already final (anything but `reminded`). Each `reminded`
/// counts one reminder.
pub fn record_turn_outcome(store: &Store, agent_id: &str, turn_id: &str, project_id: &str, outcome: &str) -> Result<bool> {
    ensure!(OUTCOMES.contains(&outcome), "unknown Brief turn outcome {outcome}");
    let mut writer = store.db.write()?;
    let tx = writer.transaction()?;
    let previous: Option<String> = tx.query_row(
        "SELECT outcome FROM project_brief_turns WHERE agent_id=?1 AND turn_id=?2",
        params![agent_id, turn_id],
        |r| r.get(0),
    ).optional()?;
    let reminded = i64::from(outcome == "reminded");
    match previous.as_deref() {
        Some(previous) if previous != "reminded" => return Ok(false),
        Some(_) => tx.execute(
            "UPDATE project_brief_turns SET outcome=?3, reminders=reminders+?4, updated_at=?5, project_id=?6
             WHERE agent_id=?1 AND turn_id=?2",
            params![agent_id, turn_id, outcome, reminded, now(), project_id],
        )?,
        None => tx.execute(
            "INSERT INTO project_brief_turns(agent_id,turn_id,project_id,outcome,reminders,updated_at)
             VALUES(?1,?2,?3,?4,?5,?6)",
            params![agent_id, turn_id, project_id, outcome, reminded, now()],
        )?,
    };
    tx.commit()?;
    Ok(true)
}

/// The Turn's recorded outcome and how many reminders it had.
pub fn turn_outcome(store: &Store, agent_id: &str, turn_id: &str) -> Result<Option<(String, u32)>> {
    Ok(store.db.read()?.query_row(
        "SELECT outcome,reminders FROM project_brief_turns WHERE agent_id=?1 AND turn_id=?2",
        params![agent_id, turn_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    ).optional()?)
}

/// Home's routes: /api/home, /api/projects/{id}/brief/*, /api/brief-cache,
/// /api/brief-refreshes.
pub fn router() -> axum::Router<Arc<Workspace>> {
    http::routes()
}

/// Tells clients a Brief (or the Project order) changed.
pub(crate) fn announce(ws: &Workspace, project: Option<&str>) {
    let _ = ws.changes.send(json!({"type":"workspace.changed","scope":"brief","projectId":project}));
}

/// An Ask or a check in Home's Needs you, as push notifications name it
/// (T-200, R-107): never its text.
pub(crate) struct OpenAsk {
    pub project: String,
    pub project_name: String,
    pub key: String,
    pub owner_id: String,
    pub owner_name: String,
    pub since: String,
    /// check, decide or ask (sections::Row::mode).
    pub mode: &'static str,
    /// The report a check or a decision is on: a check's own key.
    pub about: Option<String>,
    /// The version a check asks the user to check.
    pub version: Option<i64>,
    /// The Brief version that published its round (`askRound.brief`); none
    /// for one asked before R-107.
    pub round: Option<i64>,
    /// The request it is part of, as Needs you groups it (home::asked_in).
    pub request: Option<i64>,
    /// Deferred until later: not in Needs you now.
    pub later: bool,
}

/// The Asks Home lists in Needs you: open, of a Project that exists, and not
/// deferred until later (tests compare them with Needs you).
#[cfg(test)]
pub(crate) fn open_asks(store: &Store) -> Result<Vec<OpenAsk>> {
    Ok(waiting_asks(store)?.into_iter().filter(|ask| !ask.later).collect())
}

/// The open asks and checks of every Project, those deferred until later
/// too: push notifications compare one read with the next, so one that comes
/// back from Later in the same round is no news (R-107).
pub(crate) fn waiting_asks(store: &Store) -> Result<Vec<OpenAsk>> {
    let now = chrono::Utc::now();
    let projects = store.projects()?;
    let db = store.db.read()?;
    let mut asks = Vec::new();
    for project in &projects {
        for row in sections::open_asks(&db, &project.id)? {
            let later = row.deferred_until.as_deref().and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
                .is_some_and(|until| until > now);
            let about = if row.is_check() { Some(row.key.clone()) } else { row.about().map(|(key, _)| key.to_owned()) };
            asks.push(OpenAsk {
                project: project.id.clone(),
                project_name: project.name.clone(),
                since: row.asked_since(),
                mode: row.mode(),
                about,
                version: row.is_check().then_some(row.version),
                round: row.data["askRound"]["brief"].as_i64(),
                request: home::asked_in(&db, &row)?,
                later,
                key: row.key,
                owner_id: row.owner_id,
                owner_name: row.owner_name,
            });
        }
    }
    Ok(asks)
}

/// brief_* operations from Workspace::collaboration_call. brief_update
/// arrives here only from callers without structured errors; MCP calls
/// `update_tool` directly (see collaboration_mcp).
pub async fn call(ws: Arc<Workspace>, actor: Option<String>, operation: String, input: Value) -> Result<Value> {
    ensure!(input.is_object(), "invalid_input: expected an object");
    match operation.as_str() {
        "brief_get" => ws.stored(move |store| get(store, actor.as_deref(), &input)).await,
        "brief_guide" => guide(&input),
        "brief_update" => {
            let actor = actor.context("agent_only: brief_update is for Agents; the user acts through Home")?;
            match update_tool(&ws, &actor, input).await? {
                Ok(accepted) => Ok(accepted),
                Err(rejected) => bail!("{rejected}"),
            }
        }
        _ => bail!("unknown_operation: {operation}"),
    }
}

/// `brief_update` for the authenticated Agent `actor`. Ok(Err(..)) is a
/// rejection the Agent can fix; Err is everything that is not its update's
/// fault (an unavailable validator, a store failure).
pub(crate) async fn update_tool(ws: &Arc<Workspace>, actor: &str, input: Value) -> Result<Result<Value, Value>> {
    let permit = ws.admission.enter_completion()?;
    let (ws, actor) = (ws.clone(), actor.to_owned());
    // MCP requests can be dropped mid-call; the update and its receipt still
    // complete together.
    tokio::spawn(async move {
        let _permit = permit;
        let checker = update::Checker::Node(ws.results.clone());
        update::update(&ws, &checker, &actor, input).await
    })
    .await?
}

/// How much of a reply `you.repliedAsks` repeats; the section carries all of it.
const REPLY_PREVIEW: usize = 300;

/// One of your asks the user has answered and you have not resolved, in
/// short: the same row brief_get lists among the sections.
fn replied_ask(row: &sections::Row) -> Value {
    let text = row.reply_text.as_deref().unwrap_or_default();
    let mut reply: String = text.chars().take(REPLY_PREVIEW).collect();
    if reply.len() < text.len() {
        reply.push('…');
    }
    let time = |at: &str| chrono::DateTime::parse_from_rfc3339(at).ok();
    let updated = match (row.replied_at.as_deref().and_then(time), time(&row.updated_at)) {
        (Some(replied), Some(updated)) => updated > replied,
        _ => false,
    };
    json!({"key":row.key,"title":row.data["title"],"repliedAt":row.replied_at,"reply":reply,"updatedSinceReply":updated})
}

/// The live ask under `key` in `project` that the user replied to, as a
/// release that cites the reply reads it (merge_queue/findings.rs, YN-67):
/// its question and the words around it (`text`: title, question and every
/// text of its body), the reply, and whether the ask changed after the
/// reply. Only Home's reply route records a reply (`mark_replied`); an
/// owner's edit after it keeps the reply but changes `updated_at`, so an
/// ask whose times can't be compared reads as changed.
pub(crate) fn cited_reply(db: &Connection, project: &str, key: &str) -> Result<Option<Value>> {
    let Some(row) = sections::live_key(db, project, key)? else {
        return Ok(None);
    };
    let (Some(replied), Some(reply)) = (row.replied_at.as_deref(), row.reply_text.as_deref()) else {
        return Ok(None);
    };
    if row.kind != "ask" || row.ask_state.as_deref() != Some("replied") || reply.trim().is_empty() {
        return Ok(None);
    }
    let time = |at: &str| chrono::DateTime::parse_from_rfc3339(at).ok();
    let changed = match (time(replied), time(&row.updated_at)) {
        (Some(replied), Some(updated)) => updated > replied,
        _ => true,
    };
    let mut words = Vec::new();
    fn strings<'a>(value: &'a Value, out: &mut Vec<&'a str>) {
        match value {
            Value::String(text) => out.push(text),
            Value::Array(items) => items.iter().for_each(|v| strings(v, out)),
            Value::Object(map) => map.values().for_each(|v| strings(v, out)),
            _ => {}
        }
    }
    for part in [&row.data["title"], &row.data["ask"]["question"], &row.data["body"]] {
        strings(part, &mut words);
    }
    Ok(Some(json!({"key":row.key,"version":row.version,"owner":{"id":row.owner_id,"name":row.owner_name},"title":row.data["title"],
        "question":row.data["ask"]["question"],"text":words.join("\n"),"reply":reply,"repliedAt":replied,"changedSinceReply":changed})))
}

/// At most this many keys in one brief_get: the topics and their subs.
const MAX_KEYS: usize = 60;

/// `brief_get`: the live Brief of the caller's Project, or of `projectId`.
fn get(store: &Store, actor: Option<&str>, input: &Value) -> Result<Value> {
    if let Some(key) = input.as_object().and_then(|o| o.keys().find(|key| !matches!(key.as_str(), "projectId" | "keys"))) {
        bail!("invalid_input: unknown argument {key}");
    }
    // None: every section in full. Some: an index of all, and these in full.
    let keys: Option<Vec<String>> = match input.get("keys") {
        None | Some(Value::Null) => None,
        Some(Value::Array(keys)) if keys.len() <= MAX_KEYS => Some(keys.iter().map(|key| match key.as_str() {
            Some(key) if !key.is_empty() && key.len() <= 97 => Ok(key.to_owned()),
            _ => bail!("invalid_input: keys are section keys such as plan or plan/review"),
        }).collect::<Result<_>>()?),
        Some(_) => bail!("invalid_input: keys is a list of at most {MAX_KEYS} section keys; [] lists sections without bodies"),
    };
    let db = store.db.read()?;
    let own = match actor {
        Some(actor) => crate::projects::agent_project(&db, actor)?,
        None => None,
    };
    let project = match input.get("projectId") {
        None | Some(Value::Null) => own.clone().context(
            "not_in_project: you belong to no Project, so you keep no Brief; pass projectId to read another Project's",
        )?,
        Some(Value::String(id)) => id.clone(),
        _ => bail!("invalid_input: projectId must be a string"),
    };
    let labels = crate::projects::project_labels(&db)?;
    let (name, _) = labels.get(&project).context("project_not_found: no Project has this ID")?;
    // With keys, every section is read without its body (the index) and
    // only the named ones in full.
    let rows = match &keys {
        None => sections::live(&db, &project)?,
        Some(_) => sections::live_index(&db, &project)?,
    };
    let full = match &keys {
        None => None,
        Some(keys) => Some(sections::live_keys(&db, &project, keys)?),
    };
    let seen = sections::seen(&db, &project)?;
    let mut owners = sections::Owners::default();
    let mut refs = refs::Refs::new(store, &db);
    let mut cards = cards::Cards::new(&db);
    let at = chrono::Utc::now();
    let mut listed = vec![];
    for row in full.as_ref().unwrap_or(&rows) {
        let owner = owners.get(store, &db, row)?;
        let mut section = sections::section_json(row, &owner, seen.get(&row.key), refs.of(&row.data["body"]), at);
        cards::show(&mut section, cards.of(row)?);
        cards::mark_placeholder(&db, row, &mut section)?;
        crate::project_requests::show_opened(&db, &project, row.identity, &mut section)?;
        listed.push(section);
    }
    let you = actor.map(|actor| -> Result<Value> {
        let owned: Vec<&str> = rows.iter().filter(|row| row.owner_id == actor).map(|row| row.key.as_str()).collect();
        let open = rows.iter().filter(|row| row.owner_id == actor && row.unresolved_ask()).count();
        let replied: Vec<Value> = rows.iter().filter(|row| row.owner_id == actor && row.replied_ask()).map(replied_ask).collect();
        // Advice, never a requirement: a stale status is refreshed when
        // there are new facts, not to make it look current.
        let stale: Vec<&str> = rows.iter()
            .filter(|row| row.owner_id == actor && row.kind == "status" && sections::stale(&row.data["status"], at))
            .map(|row| row.key.as_str()).collect();
        // Your sections that left the live Brief lately, and why (YN-7): a
        // report the user marked seen is no longer among the sections.
        let left = sections::recently_left(&db, &project, actor)?;
        let left_more = left.len().saturating_sub(sections::RECENTLY_LEFT);
        let left: Vec<Value> = left.iter().take(sections::RECENTLY_LEFT).map(sections::left_json).collect();
        let can_edit = editors::can_edit(store, &db, &project, actor)?;
        // The Task cards it writes as the one who answers for them (YN-248 ④).
        let (cards, cards_more) = cards::yours(&db, &project, actor, &rows)?;
        let mut you = json!({"agentId":actor,"ownsKeys":owned,"openAsks":open,"repliedAsks":replied,"staleStatus":stale,
            "recentlyLeft":left,"recentlyLeftMore":left_more,"cards":cards,"cardsMore":cards_more,
            "capabilities":{"editContent":can_edit,"requiresTurnUpdate":false,
                "writeOwnAsk":own.as_deref() == Some(project.as_str()) && !crate::projects::is_archived(&db, &project)?
                    && store.brief_in(&db, actor)?.is_some_and(|a| a.agent.closed_at.is_none())}});
        if can_edit {
            HomeAdvice::read(&db)?.apply(&mut you);
        }
        Ok(you)
    }).transpose()?;
    // No limits here (YN-192): the same ~1.4 KB in every read; brief_guide limits has them.
    let mut brief = json!({"projectId":project,"projectName":name,"version":sections::brief_version(&db, &project)?,
        "sections":listed,"you":you,"contentEditors":editors::policy(&db, &project)?});
    if let Some(keys) = &keys {
        let mut index = Vec::with_capacity(rows.len());
        for row in &rows {
            index.push(sections::index_json(row, &owners.get(store, &db, row)?, seen.get(&row.key), at));
        }
        let missing: Vec<&String> = keys.iter().filter(|key| !rows.iter().any(|row| &row.key == *key)).collect();
        // A key no longer live, read whole as it left (YN-248 ①): a put
        // under its key continues a report the user marked seen, and builds
        // on what that version showed.
        let mut left = vec![];
        for key in &missing {
            if let Some(row) = sections::find(&db, &project, key, None)?.filter(|row| !row.live) {
                let owner = owners.get(store, &db, &row)?;
                let mut section = sections::section_json(&row, &owner, seen.get(&row.key), refs.of(&row.data["body"]), at);
                section["left"] = json!({"reason":row.history_reason,"at":row.history_at});
                left.push(section);
            }
        }
        brief["index"] = index.into();
        brief["missingKeys"] = json!(missing);
        if !left.is_empty() {
            brief["left"] = json!(left);
        }
    }
    Ok(brief)
}
