//! Home widgets' routes (YN-296 slice 1c, design §10.1, lead decision 15581
//! §2). Every one is the user's alone: they are merged in
//! `server::settings_routes`, and any Authorization header is refused before
//! they are reached, so an Agent's credential reads no snapshot, history or
//! key and changes nothing here. An Agent drafts through its MCP tool
//! (tools.rs, slice PR3), never here.
//!
//! No answer holds a key: the key routes are write-only (secrets.rs), a
//! read's answer has every key sent redacted, and a refusal names its code,
//! a slot or a host, never a value.
//!
//! A weather widget (spec 3) has two more: the place search, which sends the
//! name the user typed to Open-Meteo's place search and keeps nothing
//! (schedule.rs `search`), and its default place, the one it shows first on
//! every device, which is no part of any version (store.rs `widget_prefs`).
//! Its places change as any definition does: a new version the user tries
//! and enables; enabling one without the default place clears it.
use super::{
    authorize::{self, OfferChanged},
    limits,
    limits::Limits,
    schedule,
    secrets::Keys,
    spec,
    store::{self, Widget},
};
use crate::{routing_keys::Secret, workspace::Workspace};
use anyhow::Context as _;
use axum::{
    body::Bytes,
    extract::{DefaultBodyLimit, Path, State},
    http::StatusCode,
    middleware,
    response::{IntoResponse, Response},
    routing::{get, post, put},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

/// A definition is at most a few KiB; a key at most 4 KiB.
const BODY_LIMIT: usize = 64 * 1024;
/// A widget's newest runs its view shows.
const RUNS_SHOWN: usize = 5;

pub(crate) fn router() -> Router<Arc<Workspace>> {
    Router::new()
        .route("/api/widgets", get(list).post(draft))
        .route("/api/widgets/limits", get(get_limits).put(put_limits))
        .route("/api/widgets/run-limits", get(get_run_limits).put(put_run_limits))
        .route("/api/widgets/{id}", axum::routing::delete(remove))
        .route("/api/widgets/{id}/versions", post(redraft))
        .route("/api/widgets/{id}/versions/{version}", get(version))
        .route("/api/widgets/{id}/versions/{version}/trial", post(trial))
        .route("/api/widgets/{id}/enable", post(enable))
        .route("/api/widgets/{id}/pause", post(pause))
        .route("/api/widgets/{id}/resume", post(resume))
        .route("/api/widgets/{id}/refresh", post(refresh))
        .route("/api/widgets/weather/search", post(search))
        .route("/api/widgets/{id}/weather/default", put(put_default_place))
        .route("/api/widget-keys", get(keys))
        .route("/api/widget-keys/{slot}", put(put_key).delete(remove_key))
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .layer(middleware::from_fn(crate::routing_keys::routes::no_agent_credential))
}

pub(crate) struct Refused(anyhow::Error);

impl<E: Into<anyhow::Error>> From<E> for Refused {
    fn from(error: E) -> Self {
        Self(error.into())
    }
}

/// The code a refusal starts with (`hash_mismatch: …`), or `invalid_input`.
fn code(message: &str) -> &str {
    match message.split_once(':') {
        Some((code, _)) if !code.is_empty() && code.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_') => code,
        _ => "invalid_input",
    }
}

impl IntoResponse for Refused {
    fn into_response(self) -> Response {
        // The outermost message only: it starts with the code and names a
        // widget, a slot or a host, never a key or what a source answered.
        let message = self.0.to_string();
        let code = code(&message).to_owned();
        let status = match code.as_str() {
            "not_found" => StatusCode::NOT_FOUND,
            "rate_limited" | "cooldown" => StatusCode::TOO_MANY_REQUESTS,
            "search_failed" => StatusCode::BAD_GATEWAY,
            "hash_mismatch" | "offer_changed" | "grant_changed" | "not_enabled" | "not_active" | "limit" | "version_conflict"
            | "place_unknown" | "secret_missing" | "secret_host_mismatch" | "secret_changed" | "destination_refused" | "source_refused"
            | "account_changed" | "quota_unread" | "quota_accounts" | "needs_newer_page" | "trial_running" | "trial_missing"
            | "trial_expired" | "trial_used" | "code_not_confirmed" | "transforms_off" | "runner_missing" | "runner_untrusted"
            | "runner_launch" => StatusCode::CONFLICT,
            _ => StatusCode::BAD_REQUEST,
        };
        let mut answer = json!({"error": code, "message": message});
        // An offer that changed comes with the offer now, for the page to show again.
        if let Some(OfferChanged(offer)) = self.0.downcast_ref::<OfferChanged>() {
            answer["offer"] = json!(offer);
        }
        (status, Json(answer)).into_response()
    }
}

type Answer = Result<Json<Value>, Refused>;

/// The body as `T`. A refusal says where it broke, never serde's words: they
/// could quote a key pasted into the wrong field.
fn parsed<T: serde::de::DeserializeOwned>(body: &Bytes, what: &str) -> Result<T, Refused> {
    serde_json::from_slice(body).map_err(|error| {
        anyhow::anyhow!("invalid_input: the body is not {what} ({} at line {}, column {})", match error.classify() {
            serde_json::error::Category::Io | serde_json::error::Category::Eof => "it ends early",
            serde_json::error::Category::Syntax => "not JSON",
            serde_json::error::Category::Data => "a field is missing, unknown or of the wrong kind",
        }, error.line(), error.column()).into()
    })
}

pub(super) fn announce(ws: &Workspace) {
    let _ = ws.changes.send(json!({"type": "workspace.changed", "scope": "widgets"}));
}

fn parse_time(text: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(text).ok().map(|at| at.with_timezone(&Utc))
}

/// A widget as the user's Home shows it: its state, schedule, last good
/// snapshot and history under the grant it has now, and its newest draft.
fn view(db: &rusqlite::Connection, widget: &Widget, running: bool, now: DateTime<Utc>) -> anyhow::Result<Value> {
    let shown = widget.grant.as_ref().map_or(widget.latest_version, |grant| grant.version);
    let spec = store::version(db, &widget.id, shown)?.map(|version| version.spec).unwrap_or(Value::Null);
    let minutes = spec["intervalMinutes"].as_i64().unwrap_or(0);
    let usage = spec["source"]["type"] == "quota";
    let snapshot = store::snapshot(db, &widget.id)?.map(|snapshot| {
        // A usage widget's time is its readings': stale when they are, as the reader says.
        let stale = if usage {
            crate::routing_readings::quota::stale(&snapshot.observed_at, now)
        } else {
            parse_time(&snapshot.observed_at).is_some_and(|at| now - at > chrono::Duration::minutes(2 * minutes))
        };
        json!({"observedAt": snapshot.observed_at, "stale": stale, "body": snapshot.body, "runId": snapshot.run_id})
    });
    let history: Vec<Value> = store::history(db, &widget.id)?.into_iter()
        .map(|point| json!({"slot": point.slot, "observedAt": point.observed_at, "value": point.value})).collect();
    let runs: Vec<Value> = store::runs(db, &widget.id)?.into_iter().take(RUNS_SHOWN).map(|run| json!({"id": run.id,
        "slot": run.slot, "trigger": run.trigger.as_str(), "missed": run.missed, "status": run.status.as_str(), "reason": run.reason,
        "startedAt": run.started_at, "finishedAt": run.finished_at})).collect();
    let weather = weather_view(db, &widget.id, &spec)?;
    let draft = match widget.grant.as_ref().map(|grant| grant.version) {
        Some(enabled) if enabled >= widget.latest_version => None,
        _ => store::version(db, &widget.id, widget.latest_version)?
            .map(|version| json!({"version": version.version, "hash": version.hash, "author": version.author, "createdAt": version.created_at})),
    };
    Ok(json!({
        "id": widget.id,
        "title": spec["title"],
        "size": spec["size"],
        "intervalMinutes": spec["intervalMinutes"],
        "state": widget.state.as_str(),
        "pausedReason": widget.paused.map(|why| why.as_str()),
        "pausedBy": widget.paused_by,
        "enabled": widget.grant.as_ref().map(|grant| json!({"version": grant.version, "hash": grant.hash, "targets": grant.targets,
            "account": grant.account, "grantedAt": grant.granted_at})),
        "latestVersion": widget.latest_version,
        "draft": draft,
        "nextDue": widget.next_due,
        "retryAt": widget.retry_at,
        "failures": widget.failures,
        "lastError": widget.last_error,
        "lastErrorAt": widget.last_error_at,
        "running": running,
        "createdBy": widget.created_by,
        "createdAt": widget.created_at,
        "updatedAt": widget.updated_at,
        "snapshot": snapshot,
        "history": history,
        "runs": runs,
        "weather": weather,
    }))
}

/// A weather widget's places as the version shown names them, and its
/// default place while they still name it; null for any other widget.
fn weather_view(db: &rusqlite::Connection, widget_id: &str, spec: &Value) -> anyhow::Result<Value> {
    if spec["source"]["type"] != "weather" {
        return Ok(Value::Null);
    }
    let places = spec["source"]["places"].as_array().cloned().unwrap_or_default();
    let default = store::default_place(db, widget_id)?.filter(|id| places.iter().any(|place| place["id"] == id.as_str()));
    Ok(json!({"places": places, "default": default}))
}

async fn list(State(ws): State<Arc<Workspace>>) -> Answer {
    let service = ws.widgets.clone();
    let widgets = ws.stored(move |store| {
        let db = store.db.read()?;
        let now = Utc::now();
        store::list(&db)?.iter().map(|widget| view(&db, widget, service.going(&widget.id).is_some(), now)).collect::<anyhow::Result<Vec<_>>>()
    })
    .await?;
    Ok(Json(json!({"widgets": widgets, "capabilities": capabilities(&ws).await})))
}

/// What this Core reads of a definition and runs (design r2 §4.10, §5.5):
/// the specs, and whether transforms may run now (`unsupported`, `off`,
/// `missing`, `untrusted` or `ready`).
pub(crate) async fn capabilities(ws: &Arc<Workspace>) -> Value {
    json!({"specs": spec::SPECS, "transforms": schedule::capability(ws).await})
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Definition {
    spec: Value,
}

async fn draft(State(ws): State<Arc<Workspace>>, body: Bytes) -> Answer {
    let Definition { spec } = parsed(&body, "a widget definition: {spec}")?;
    let (id, version) = ws.stored(move |store| authorize::draft(&*store.db.write()?, store::USER, &spec)).await?;
    announce(&ws);
    Ok(Json(json!({"id": id, "version": version.version, "hash": version.hash})))
}

async fn redraft(State(ws): State<Arc<Workspace>>, Path(id): Path<String>, body: Bytes) -> Answer {
    let Definition { spec } = parsed(&body, "a widget definition: {spec}")?;
    let version = ws.stored(move |store| authorize::redraft(&*store.db.write()?, &id, store::USER, &spec)).await?;
    announce(&ws);
    Ok(Json(json!({"version": version.version, "hash": version.hash})))
}

/// A version, and what enabling it would authorize now (the offer the user
/// enables), or why it cannot be enabled yet.
async fn version(State(ws): State<Arc<Workspace>>, Path((id, version)): Path<(String, i64)>) -> Answer {
    let keys = Keys::of(&ws.data_dir);
    let answer = ws.stored(move |store| {
        let db = store.db.read()?;
        let stored = store::version(&db, &id, version)?.with_context(|| format!("not_found: widget {id} has no version {version}"))?;
        let offer = match authorize::offer(&db, &keys, &id, version) {
            Ok(offer) => json!({"offer": offer}),
            Err(error) => {
                let message = error.to_string();
                json!({"offerError": {"error": code(&message).to_owned(), "message": message}})
            }
        };
        let mut answer = json!({"version": stored.version, "spec": stored.spec, "hash": stored.hash, "author": stored.author,
            "createdAt": stored.created_at});
        if let (Some(object), Some(extra)) = (answer.as_object_mut(), offer.as_object()) {
            object.extend(extra.clone());
        }
        Ok(answer)
    })
    .await?;
    Ok(Json(answer))
}

/// A trial of a version. A spec 2 version's body names the offer the page
/// shows (authorize.rs `trial`); a spec 1 version's is not read, and an
/// older page's `{}` tries it as it always did.
async fn trial(State(ws): State<Arc<Workspace>>, Path((id, version)): Path<(String, i64)>, body: Bytes) -> Answer {
    let asked = if body.iter().all(u8::is_ascii_whitespace) { None } else { Some(parsed::<Value>(&body, "JSON")?) };
    Ok(Json(json!(schedule::trial(&ws, &id, version, asked).await?)))
}

/// The offer the user approved. A spec 2 version also needs its
/// `flowDigest` and the ID of a trial of it (`trialId`); a spec 1 version
/// takes the four fields it always did, and a `flowDigest` given must be its
/// own.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Approval {
    version: i64,
    hash: String,
    targets: Vec<String>,
    account: String,
    #[serde(default)]
    flow_digest: Option<String>,
    #[serde(default)]
    trial_id: Option<String>,
}

async fn enable(State(ws): State<Arc<Workspace>>, Path(id): Path<String>, body: Bytes) -> Answer {
    let Approval { version, hash, targets, account, flow_digest, trial_id } =
        parsed(&body, "the offer approved: {version, hash, targets, account, flowDigest, trialId}")?;
    let grant = schedule::enable(&ws, &id, version, hash, targets, account, flow_digest, trial_id).await?;
    Ok(Json(json!({"state": "active", "grant": {"version": grant.version, "hash": grant.hash, "targets": grant.targets,
        "account": grant.account, "grantedAt": grant.granted_at}})))
}

async fn pause(State(ws): State<Arc<Workspace>>, Path(id): Path<String>) -> Answer {
    Ok(Json(json!({"paused": schedule::pause(&ws, &id).await?})))
}

async fn resume(State(ws): State<Arc<Workspace>>, Path(id): Path<String>) -> Answer {
    Ok(Json(json!({"resumed": schedule::resume(&ws, &id).await?})))
}

async fn refresh(State(ws): State<Arc<Workspace>>, Path(id): Path<String>) -> Answer {
    Ok(Json(json!(schedule::refresh_now(&ws, &id).await?)))
}

async fn remove(State(ws): State<Arc<Workspace>>, Path(id): Path<String>) -> Answer {
    Ok(Json(json!({"deleted": schedule::delete(&ws, &id).await?})))
}

/// A place search: `name` as the user typed it, in Home's `language`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Search {
    name: String,
    language: String,
}

/// Searches Open-Meteo's places for the name the user typed, for them to
/// pick a weather widget's place from: the one request it sends, kept
/// nowhere (schedule.rs `search`).
async fn search(State(ws): State<Arc<Workspace>>, body: Bytes) -> Answer {
    let Search { name, language } = parsed(&body, "a place search: {name, language}")?;
    Ok(Json(json!({"results": schedule::search(&ws, &name, &language).await?})))
}

/// A weather widget's default place: the id of a place its version shown
/// names, or null to show its first place first.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DefaultPlace {
    place: Option<String>,
}

/// Sets the place a weather widget shows first on every device. It is no
/// part of a version: no version is added, nothing is read, the grant stays.
async fn put_default_place(State(ws): State<Arc<Workspace>>, Path(id): Path<String>, body: Bytes) -> Answer {
    let DefaultPlace { place } = parsed(&body, "the default place: {place}")?;
    let set = place.clone();
    ws.stored(move |store| {
        let db = store.db.write()?;
        let widget = store::widget(&db, &id)?.with_context(|| format!("not_found: no widget {id}"))?;
        let shown = widget.grant.as_ref().map_or(widget.latest_version, |grant| grant.version);
        let spec = store::version(&db, &id, shown)?.map(|version| version.spec).unwrap_or(Value::Null);
        anyhow::ensure!(spec["source"]["type"] == "weather", "invalid_input: widget {id} is not a weather widget");
        if let Some(place) = &set {
            let named = spec["source"]["places"].as_array().is_some_and(|places| places.iter().any(|known| known["id"] == place.as_str()));
            anyhow::ensure!(named, "place_unknown: widget {id} shows no place {place}");
        }
        store::set_default_place(&db, &id, set.as_deref())
    })
    .await?;
    announce(&ws);
    Ok(Json(json!({"default": place})))
}

async fn get_limits(State(ws): State<Arc<Workspace>>) -> Answer {
    Ok(Json(json!(ws.stored(|store| limits::get(&*store.db.read()?)).await?)))
}

async fn put_limits(State(ws): State<Arc<Workspace>>, body: Bytes) -> Answer {
    let input: Limits = parsed(&body, "the widget limits, every field with the version read")?;
    let saved = ws.stored(move |store| limits::save(&*store.db.write()?, input)).await?;
    ws.widgets.wake.notify_one();
    announce(&ws);
    Ok(Json(json!(saved)))
}

/// The run limits as they hold, and `unreadable: true` beside them while
/// the saved ones cannot be read (limits.rs `read_run_limits`): the page
/// says so, without what was saved, until a valid save.
async fn get_run_limits(State(ws): State<Arc<Workspace>>) -> Answer {
    let read = ws.stored(|store| limits::read_run_limits(&*store.db.read()?)).await?;
    let mut answer = json!(read.limits);
    if read.unreadable {
        answer[limits::UNREADABLE] = json!(true);
    }
    Ok(Json(answer))
}

/// The run limits a page changes: the version it read and the fields it
/// changes; the others keep their values (limits.rs `changed_run_limits`).
async fn put_run_limits(State(ws): State<Arc<Workspace>>, body: Bytes) -> Answer {
    let changes: serde_json::Map<String, Value> = parsed(&body, "the widget run limits: the version read and the fields changed")?;
    Ok(Json(json!(schedule::save_run_limits(&ws, changes).await?)))
}

/// A write of a key. No Debug: it holds the value.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct KeyWrite {
    value: String,
    host: String,
}

async fn keys(State(ws): State<Arc<Workspace>>) -> Answer {
    let keys = Keys::of(&ws.data_dir);
    let listed = tokio::task::spawn_blocking(move || keys.list()).await??;
    Ok(Json(json!({"keys": listed})))
}

/// Sets a slot's key, with a new key version. It resumes nothing: a widget
/// enabled with the slot's earlier key stays as it is, and refuses to read
/// with this one until the user enables it again, choosing it.
async fn put_key(State(ws): State<Arc<Workspace>>, Path(slot): Path<String>, body: Bytes) -> Answer {
    let KeyWrite { value, host } = parsed(&body, "a widget key: {value, host}")?;
    let keys = Keys::of(&ws.data_dir);
    let view = tokio::task::spawn_blocking(move || keys.put(&slot, &host, Secret::new(value))).await??;
    announce(&ws);
    Ok(Json(json!(view)))
}

async fn remove_key(State(ws): State<Arc<Workspace>>, Path(slot): Path<String>) -> Answer {
    let keys = Keys::of(&ws.data_dir);
    let removed = tokio::task::spawn_blocking(move || keys.remove(&slot)).await??;
    announce(&ws);
    Ok(Json(json!({"removed": removed})))
}
