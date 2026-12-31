//! The Agent's widget tools (YN-296 PR3; lead decision 15581 §2, as task
//! comment 15759 bounds it): an Agent drafts a widget and reads what drafting
//! needs, and nothing else.
//!
//! - `widget_draft` keeps a checked definition (spec.rs) as a new widget or
//!   as a widget's new version: a draft. Nothing reads it. No request is
//!   sent, the quota reader is not asked, and no widget's state, grant,
//!   schedule, snapshot or history changes. The user previews, tries and
//!   enables a version on Home (routes.rs); a widget's enabled version keeps
//!   running until then. A retry with the same requestId is the same draft.
//!   A definition equal to the Agent's own latest version of the widget is
//!   that version; after a version the user or another Agent wrote, a draft
//!   is always a new version of the Agent's, whatever it holds (store.rs
//!   `reuses`). Widgets never enabled are at most the limits' `maxActive`,
//!   and one widget's versions the user has not enabled at most
//!   `MAX_UNENABLED_VERSIONS`, so an Agent cannot flood Home with drafts.
//! - `widget_get` reads the widgets' metadata: title, kind, state and its
//!   codes, the versions with who wrote each, and what each would reach (its
//!   hosts, key slots and reads a day; for spec 2, each step's host, the
//!   query parameters it sends and its cache, design r2 §5.5; for a
//!   transform, its code's size and the fields it takes; for a page, its
//!   size and the values it takes), and which specs
//!   this Core reads and whether it runs transforms now (`capabilities`). A
//!   definition, its digest, a step's path and a transform's code digest are
//!   shown only to the Agent that wrote it, since the user's URL can hold a
//!   location or a key, and a digest would confirm a guess of it.
//!   A page's html is left out of a definition read back (`without_page`):
//!   a whole page would not fit one answer (mcp_views.rs `BUDGET`).
//!   No answer holds a widget's data (snapshot, history or runs), its
//!   grant's accounts, a key, or whether a key is set.
//!
//! Neither tool is a read-only Agent's (permission_levels.rs
//! `READ_ONLY_TOOLS` names neither), nor the user's: Home uses the widget
//! routes, which refuse any Agent credential. Trying, enabling, pausing,
//! resuming, refreshing and deleting a widget, and its keys, have no tool.
use super::{
    chain, limits, quota_source,
    spec::{self, Spec},
    store::{self, DraftRequest, Version, Widget},
};
use crate::workspace::Workspace;
use anyhow::{bail, ensure, Context as _, Result};
use rusqlite::{Connection, OptionalExtension as _};
use serde_json::{json, Value};
use std::sync::Arc;

pub(crate) const DRAFT: &str = "widget_draft";
pub(crate) const GET: &str = "widget_get";
/// One widget's versions the user has not enabled, at most, for an Agent to
/// draft another.
pub(crate) const MAX_UNENABLED_VERSIONS: i64 = 20;
/// One widget's versions `widget_get` lists, newest first.
const VERSIONS_SHOWN: i64 = 20;
/// The widgets `widget_get` lists, oldest first.
const WIDGETS_SHOWN: usize = 100;

const NEXT: &str = "Saved as a draft: nothing reads it. On Home the user previews it, tries it once and enables this exact \
    version (a spec 2 version only after a trial of it that read every step); a widget's enabled version keeps running until \
    then. You cannot try, enable, pause, resume, refresh or delete a widget, or set its keys: ask the user. The user sets the key \
    of each slot in needs.secretSlots on Home.";
const NOTE: &str = "Metadata only: no widget's data (snapshot, history or runs), accounts, keys or whether a key is set. A \
    definition and its digest are shown only for a version you wrote (widget_get with widgetId and version).";
const HIDDEN: &str = "Not shown: the user or another Agent wrote this version, and its definition and digest are theirs: a \
    definition can hold a location or a key in its URL. needs says what it reaches; ask the user for anything else.";

pub(crate) fn tool_definition(name: &str) -> Value {
    let widget = json!({"type":"string","description":"A widget's id, from widget_get."});
    let (description, properties, required): (&str, Value, &[&str]) = match name {
        DRAFT => (
            "Draft a Home widget: a value Core keeps fresh on Home on its own schedule, with no model, read by a fixed HTTPS GET of \
             a public host with a field mapping (source type http), or the subscription usage the quota reader reads already \
             (source type quota). Spec 2 may read up to four steps before its source on the same host, each keeping a few typed \
             values that a later step's query takes as a whole parameter value; a value goes back only to the host it came from \
             (flow). Spec 2 may also carry a transform, JavaScript that turns the fields it names into the metrics and line Home \
             shows; it is drafted and shown, and runs only where widget_get's capabilities.transforms is ready and only once the \
             user confirms that code. Spec 3 may instead carry a view: one HTML page of its own, at most 96 KiB, that Home shows \
             in the card's sandbox, given only the values its fields name, each by a JSON Pointer of its own \
             into the source's answer (each and take for a list's items), never a value a read sends. Spec 3 may also name a \
             list of places the user alone picks on Home (choices); only its source's query takes their numbers. A draft \
             reads nothing, sends nothing and runs nothing: on Home the user previews it, tries it \
             once and enables this exact version. You cannot try, enable, pause, resume, refresh or delete a widget, set its keys, or read what it \
             shows. With widgetId, the definition is that widget's new version, and its enabled version keeps running until the \
             user enables the new one; it is your own latest version of it when equal to that, and otherwise always a new \
             version. A key is named by its slot in secretHeaders, never written in the definition or its URL; the user sets each \
             key. The answer says what enabling it would reach: hosts, key slots and reads a day. Widgets never enabled, and one \
             widget's versions not enabled, are limited (draft_limit). After a lost reply, repeat the call with the same \
             requestId. yuzuno_guide topic widgets has the definition format and examples.",
            json!({"requestId":{"type":"string","maxLength":128},
                "widgetId":{"type":"string","description":"A widget's id, from widget_get, for its new version; omit it for a new widget."},
                "spec":{"type":"object","description":"The widget's definition, spec 1, 2 or 3 (yuzuno_guide topic widgets)."}}),
            &["requestId", "spec"],
        ),
        GET => (
            "Read the Home widgets' metadata you need to draft one: each widget's title, kind, state, pause reason, enabled and \
             latest version, and last error code. With widgetId, its versions: who wrote each and what it would reach (hosts, \
             key slots, reads a day), with the digest of those you wrote. With version too, that version, with its definition if \
             you wrote it. A definition or digest the user or another Agent wrote is not shown, since its URL can hold a location \
             or a key, and no widget's data is: no snapshot, history, run, account, key, or whether a key is set.",
            json!({"widgetId":widget,
                "version":{"type":"integer","minimum":1,"description":"With widgetId: one version, with its definition if you wrote it."}}),
            &[],
        ),
        _ => panic!("unknown widget tool {name}"),
    };
    json!({"name":name,"description":description,
        "inputSchema":{"type":"object","properties":properties,"required":required,"additionalProperties":false}})
}

pub(crate) async fn call(ws: Arc<Workspace>, actor: Option<String>, operation: String, input: Value) -> Result<Value> {
    ensure!(operation == DRAFT || operation == GET,
        "unknown_operation: {operation}: an Agent drafts a widget and reads its metadata, nothing else; the user tries, enables, \
         pauses, resumes, refreshes and deletes widgets and sets their keys on Home");
    let actor = actor.with_context(|| format!("agent_only: {operation} is an Agent's tool; the user drafts and reads widgets on Home"))?;
    ensure!(input.is_object(), "invalid_input: expected an object");
    if operation == GET {
        let capabilities = super::routes::capabilities(&ws).await;
        return ws.stored(move |store| get(&*store.db.read()?, &actor, &input, capabilities)).await;
    }
    let _permit = ws.admission.enter_work()?;
    let (answer, changed) = ws.stored(move |store| draft(&*store.db.write()?, &actor, &input)).await?;
    if changed {
        super::routes::announce(&ws);
    }
    Ok(answer)
}

fn allowed(input: &Value, keys: &[&str]) -> Result<()> {
    if let Some(key) = input.as_object().into_iter().flat_map(|o| o.keys()).find(|k| !keys.contains(&k.as_str())) {
        bail!("invalid_input: unknown field {key}");
    }
    Ok(())
}

/// Core lists a read-only Agent neither tool and refuses its call
/// (collaboration_mcp.rs); this refuses it on any other way in too.
fn refuse_read_only(db: &Connection, agent: &str, operation: &str) -> Result<()> {
    let level: Option<String> =
        db.query_row("SELECT level FROM agent_permission_levels WHERE agent_id=?1", [agent], |row| row.get(0)).optional()?;
    ensure!(level.as_deref() != Some(crate::permission_levels::READ_ONLY),
        "read_only: you run at the permission level Read only, which drafts and reads no widget; {operation} was refused and nothing was done");
    Ok(())
}

fn optional_id<'a>(input: &'a Value, field: &str) -> Result<Option<&'a str>> {
    match input.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(id)) if !id.is_empty() => Ok(Some(id.as_str())),
        Some(_) => bail!("invalid_input: {field} is a widget's id from widget_get"),
    }
}

/// Agent `actor`'s draft, with its checks, in one transaction. Answers what
/// it kept, and whether Home has something new to show.
fn draft(db: &Connection, actor: &str, input: &Value) -> Result<(Value, bool)> {
    allowed(input, &["requestId", "widgetId", "spec"])?;
    let request = input.get("requestId").and_then(Value::as_str).filter(|r| !r.is_empty() && r.len() <= 128)
        .context("invalid_input: requestId is required, at most 128 characters")?;
    let target = optional_id(input, "widgetId")?;
    let definition = input.get("spec").context("invalid_input: spec, the widget's definition, is required")?;
    let tx = db.unchecked_transaction()?;
    refuse_read_only(&tx, actor, DRAFT)?;
    let hash = store::digest(definition);
    if let Some(earlier) = store::draft_request(&tx, actor, request)? {
        ensure!(earlier.target.as_deref() == target && earlier.hash == hash,
            "idempotency_conflict: requestId {request} drafted another definition or widget; give a new requestId for a new draft");
        let kept = store::version(&tx, &earlier.widget_id, earlier.version)?.with_context(|| format!(
            "not_found: widget {} that requestId {request} drafted was deleted since; draft it again with a new requestId if it is still wanted",
            earlier.widget_id))?;
        return Ok((answer(actor, &earlier.widget_id, &kept)?, false));
    }
    spec::parse(definition)?;
    let (widget_id, version, added) = match target {
        None => {
            let (drafts, limit) = (store::draft_count(&tx)?, limits::get(&tx)?.max_active);
            ensure!(drafts < i64::from(limit),
                "draft_limit: {drafts} widgets are drafts the user has not enabled, as many as the user's limit of active widgets \
                 ({limit}); draft a new version of one (widgetId), or ask the user to enable or delete one");
            let (id, version) = store::create_in(&tx, actor, definition)?;
            (id, version, true)
        }
        Some(id) => {
            let widget = store::widget(&tx, id)?.with_context(|| format!("not_found: no widget {id}"))?;
            // The rule add_version_in keeps it by, in this transaction: only the Agent's own latest version is reused.
            if !store::is_latest(&tx, id, actor, definition)? {
                let waiting = store::versions_after(&tx, id, widget.grant.as_ref().map(|grant| grant.version))?;
                ensure!(waiting < MAX_UNENABLED_VERSIONS,
                    "draft_limit: widget {id} has {waiting} versions the user has not enabled; ask the user to enable one, or to \
                     delete the widget, before drafting more");
            }
            let (version, added) = store::add_version_in(&tx, id, actor, definition)?;
            (id.to_owned(), version, added)
        }
    };
    store::record_draft_request(&tx, actor, request,
        &DraftRequest { target: target.map(str::to_owned), hash, widget_id: widget_id.clone(), version: version.version })?;
    tx.commit()?;
    Ok((answer(actor, &widget_id, &version)?, added))
}

/// A draft's answer: the same for each retry of its request. The version is
/// the Agent's own (store.rs `reuses`); its digest is given only if so.
fn answer(actor: &str, widget_id: &str, version: &Version) -> Result<Value> {
    let spec = spec::parse(&version.spec)?;
    let mut answer = json!({"widgetId": widget_id, "version": version.version, "kind": spec.source.kind,
        "needs": needs(&spec, version.author == actor)?,
        "next": NEXT});
    if version.author == actor {
        answer["hash"] = json!(version.hash);
    }
    Ok(answer)
}

/// What enabling a definition would let it reach, as Home's offer says it:
/// a usage widget sends nothing and shows the reader's reads of each
/// account. A spec 2 definition lists each read too, in order, with the
/// query parameters it sends by name, and its path only when `own`: the URL
/// of another author's version is theirs.
fn needs(spec: &Spec, own: bool) -> Result<Value> {
    if spec.is_quota() {
        return Ok(json!({"hosts": [], "secretSlots": [], "requestsPerDay": quota_source::READS_PER_DAY, "shows": spec.source.show}));
    }
    let needs = spec.needs()?;
    let mut shown = json!({"hosts": needs.hosts, "secretSlots": needs.slots, "requestsPerDay": needs.requests_per_day});
    if spec.spec >= 2 {
        shown["steps"] = needs.steps.iter().map(|step| {
            let mut view = json!({"id": step.id, "host": step.host, "secretSlots": step.slots,
                "sends": step.sends.iter().map(|send| send.param.as_str()).collect::<Vec<_>>()});
            if own {
                view["path"] = json!(step.path);
            }
            if let Some(minutes) = step.cache_minutes {
                view["cacheMinutes"] = json!(minutes);
            }
            view
        }).collect();
        shown["requests"] = json!(needs.requests);
        // Its code's digest only to its author, as the definition's.
        shown["transform"] = needs.transform.map_or(Value::Null, |code| {
            let mut view = json!({"bytes": code.bytes, "fields": code.fields});
            if own {
                view["sha256"] = json!(code.sha256);
            }
            view
        });
    }
    // A page's size and the values it takes by name; its digest, as the definition's, only to its author.
    if let Some(page) = &spec.view {
        let mut view = json!({"bytes": page.html.len(), "fields": page.fields.keys().collect::<Vec<_>>()});
        if own {
            view["sha256"] = json!(page.sha256());
        }
        shown["view"] = view;
    }
    // A list the user chooses: where its search goes, what each item sends and shows; never an item.
    if let Some((name, choice)) = spec.choices.iter().next() {
        let search = chain::search(choice)?;
        shown["choices"] = json!({name: {"searchHost": search.host(), "sends": choice.send.keys().collect::<Vec<_>>(),
            "shows": choice.show.keys().collect::<Vec<_>>(), "max": choice.max}});
    }
    Ok(shown)
}

fn get(db: &Connection, actor: &str, input: &Value, capabilities: Value) -> Result<Value> {
    allowed(input, &["widgetId", "version"])?;
    refuse_read_only(db, actor, GET)?;
    let number = match input.get("version") {
        None | Some(Value::Null) => None,
        Some(value) => Some(value.as_i64().filter(|n| *n >= 1).context("invalid_input: version is a whole number from 1")?),
    };
    let Some(id) = optional_id(input, "widgetId")? else {
        ensure!(number.is_none(), "invalid_input: version is one of a widget's: give widgetId too");
        let widgets = store::list(db)?;
        let shown = widgets.iter().take(WIDGETS_SHOWN).map(|widget| summary(db, actor, widget)).collect::<Result<Vec<_>>>()?;
        return Ok(json!({"widgets": shown, "more": widgets.len().saturating_sub(WIDGETS_SHOWN), "note": NOTE,
            "capabilities": capabilities}));
    };
    let widget = store::widget(db, id)?.with_context(|| format!("not_found: no widget {id}"))?;
    let mut answer = json!({"widget": summary(db, actor, &widget)?, "note": NOTE});
    match number {
        Some(number) => {
            let version = store::version(db, id, number)?.with_context(|| format!("not_found: widget {id} has no version {number}"))?;
            let mut view = version_view(actor, &widget, &version);
            if version.author == actor {
                view["spec"] = without_page(version.spec);
            } else {
                view["specHidden"] = json!(HIDDEN);
            }
            answer["version"] = view;
        }
        None => {
            let versions = store::versions(db, id, VERSIONS_SHOWN)?;
            answer["olderVersions"] = json!((widget.latest_version - versions.len() as i64).max(0));
            answer["versions"] = versions.iter().map(|version| version_view(actor, &widget, version)).collect();
        }
    }
    Ok(answer)
}

/// Said in place of a page's html: a whole page would not fit one answer.
const PAGE_LEFT_OUT: &str = "The page's html is left out of this answer, which holds at most 48 KiB; needs.view has its sha256 \
    and bytes. A new version is drafted with the whole definition, its html included.";

/// A definition as an Agent reads it back: a page's html left out, said so.
fn without_page(mut spec: Value) -> Value {
    if let Some(view) = spec.get_mut("view").and_then(Value::as_object_mut) {
        if view.remove("html").is_some() {
            view.insert("htmlLeftOut".into(), json!(PAGE_LEFT_OUT));
        }
    }
    spec
}

/// Who wrote it, as an Agent is told: the user or an Agent, and whether it
/// was this one; never another Agent's id.
fn author(by: &str) -> &'static str {
    if by == store::USER { "user" } else { "agent" }
}

/// A widget as an Agent reads it: its title and kind as Home shows them
/// (its enabled version's, else its newest), and its state with its codes.
fn summary(db: &Connection, actor: &str, widget: &Widget) -> Result<Value> {
    let shown = widget.grant.as_ref().map_or(widget.latest_version, |grant| grant.version);
    let spec = store::version(db, &widget.id, shown)?.map(|version| version.spec).unwrap_or(Value::Null);
    Ok(json!({
        "id": widget.id,
        "title": spec["title"],
        "kind": spec["source"]["type"],
        "state": widget.state.as_str(),
        "pausedReason": widget.paused.map(|why| why.as_str()),
        "enabledVersion": widget.grant.as_ref().map(|grant| grant.version),
        "latestVersion": widget.latest_version,
        "createdBy": author(&widget.created_by),
        "byYou": widget.created_by == actor,
        "createdAt": widget.created_at,
        "updatedAt": widget.updated_at,
        // A run's failure keeps a fixed reason code (store.rs `Outcome`); anything else is not shown.
        "lastError": widget.last_error.as_deref().map(|error| if code_only(error) { error } else { "error" }),
        "lastErrorAt": widget.last_error_at,
    }))
}

/// A reason code, with the step it was at for a step before the source
/// (`http_500@geo`).
fn code_only(text: &str) -> bool {
    let (code, step) = text.split_once('@').map_or((text, None), |(code, step)| (code, Some(step)));
    !code.is_empty() && text.len() <= 64 && code.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        && step.is_none_or(chain::step_id)
}

/// A version's metadata, without its definition, and with its digest only
/// for the Agent that wrote it.
fn version_view(actor: &str, widget: &Widget, version: &Version) -> Value {
    let mut view = json!({
        "version": version.version,
        "author": author(&version.author),
        "byYou": version.author == actor,
        "createdAt": version.created_at,
        "enabled": widget.grant.as_ref().is_some_and(|grant| grant.version == version.version),
        "title": version.spec["title"],
        "kind": version.spec["source"]["type"],
        "intervalMinutes": version.spec["intervalMinutes"],
        "needs": spec::parse(&version.spec).ok().and_then(|spec| needs(&spec, version.author == actor).ok()),
    });
    if version.author == actor {
        view["hash"] = json!(version.hash);
    }
    view
}
