//! Home's HTTP API (acceptance/t85/spec/interfaces.md section 3). Section
//! keys may hold '/' (topic/sub): clients send them percent-encoded as one
//! path segment (encodeURIComponent), which Path decodes.
use super::{attachments, compact, editors, home, json_response, presentation, refresh_writes, sections};
use crate::{server::ApiError, workspace::Workspace};
use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::header,
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

type ApiResult<T> = Result<T, ApiError>;

pub(super) fn routes() -> Router<Arc<Workspace>> {
    Router::new()
        .route("/api/home", get(view))
        .route("/api/home/needs", get(needs))
        .route("/api/projects/{id}/brief/history", get(history_entries))
        .route("/api/projects/{id}/brief/history/page", get(history_page))
        .route("/api/home/order", post(order))
        .route("/api/home/presentation", get(home_presentation).put(save_home_presentation))
        .route("/api/projects/{id}/home-editors", get(content_editors).put(save_content_editors))
        .route("/api/projects/{id}/brief/seen", post(seen))
        .route("/api/projects/{id}/brief/opened", post(opened))
        .route("/api/projects/{id}/brief/defer", post(defer))
        .route("/api/projects/{id}/brief/reply", post(reply))
        .route("/api/projects/{id}/brief/attachments/{section}/{name}", get(attachment))
        .route("/api/projects/{id}/brief/chart/{section}/{element}", get(chart))
        .route("/api/projects/{id}/brief/research/{section}/{element}", get(research))
        .route("/api/brief-cache/clear", post(clear))
        .route("/api/brief-refreshes", get(refreshes))
        .route("/api/brief-refreshes/limits", get(refresh_limits).put(save_refresh_limits))
        .route("/api/projects/{id}/brief/refreshes/{identity}", axum::routing::put(change_refresh).delete(remove_refresh))
        .route("/api/projects/{id}/brief/refreshes/{identity}/now", post(refresh_now))
        .route("/api/projects/{id}/brief/refreshes/{identity}/versions", get(refresh_versions))
        .route("/api/projects/{id}/brief/refreshes/{identity}/versions/{version}", get(refresh_version))
}

impl IntoResponse for attachments::Missing {
    fn into_response(self) -> Response {
        (self.status, Json(json!({"error":self.message,"code":self.code}))).into_response()
    }
}

/// A request parameter Home does not know: 400, nothing is read.
fn invalid(message: &str) -> Response {
    (axum::http::StatusCode::BAD_REQUEST, Json(json!({"error":message,"code":"invalid_input"}))).into_response()
}

#[derive(Deserialize)]
struct HomeQuery {
    history: Option<String>,
}

/// Home whole, or with its history as an index (`?history=index`, or the
/// header `X-Yuzuno-History: index` as a conversation's window is asked
/// for, YN-221 S1); without either it is what every page has read.
async fn view(State(ws): State<Arc<Workspace>>, Query(query): Query<HomeQuery>, headers: axum::http::HeaderMap) -> ApiResult<Response> {
    // Each form is checked on its own: either alone asks for the index, both
    // may say it together, and any other value of either is refused.
    let header = headers.get("x-yuzuno-history").map(|v| v.to_str().unwrap_or(""));
    let asked = [query.history.as_deref(), header];
    if asked.iter().flatten().any(|value| *value != "index") {
        return Ok(invalid("history is index, or not given"));
    }
    let indexed = asked.iter().any(Option::is_some);
    let compact = match headers.get("x-yuzuno-home").map(|v| v.as_bytes()) {
        None => false,
        Some(b"compact") => true,
        _ => return Ok(invalid("X-Yuzuno-Home is compact, or not given")),
    };
    let mut pins = vec![];
    let since = headers.get("x-yuzuno-home-since").and_then(|h| h.to_str().ok()).map(str::to_owned);
    if let Some(value) = headers.get("x-yuzuno-home-pins").filter(|_| compact) {
        let Ok(parsed) = serde_json::from_slice::<Vec<(String, String)>>(value.as_bytes()) else {
            return Ok(invalid("pins must be a list of project and key pairs"));
        };
        // The widget layout keeps up to twelve pins per device.
        if parsed.len() > 12 || parsed.iter().any(|(id, key)| id.len() > 128 || !super::update::valid_key(key)) {
            return Ok(invalid("up to twelve pins with valid project and section keys are supported"));
        }
        pins = parsed;
    }
    let mut response = json_response::read(&ws, &headers, move |store| {
        let data = if compact {
            compact::read(store, &pins, since.as_deref())?
        } else {
            home::build_with(store, if indexed { home::History::Index } else { home::History::Full })?
        };
        Ok(serde_json::to_vec(&data)?)
    }).await?;
    response.headers_mut().append(header::VARY,
        axum::http::HeaderValue::from_static("X-Yuzuno-History, X-Yuzuno-Home, X-Yuzuno-Home-Since, X-Yuzuno-Home-Pins"));
    Ok(response)
}

/// Needs you alone (YN-221 S1).
async fn needs(State(ws): State<Arc<Workspace>>, headers: axum::http::HeaderMap) -> ApiResult<Response> {
    json_response::read(&ws, &headers, |store| Ok(serde_json::to_vec(&home::needs(store)?)?)).await
}

#[derive(Deserialize)]
struct EntriesQuery {
    entries: Option<String>,
}

/// A project or section identity is meaningful only in the workspace that
/// supplied its index. Older clients read the detail response as before.
async fn history_read(ws: &Workspace, headers: &axum::http::HeaderMap,
    read: impl FnOnce(&crate::store::Store, &str) -> anyhow::Result<Value> + Send + 'static) -> ApiResult<Response> {
    let expected = headers.get("x-yuzuno-home-workspace").map(|h| h.to_str().unwrap_or("").to_owned());
    let mut response = json_response::read(ws, headers, move |store| {
        let workspace = store.workspace_id()?;
        anyhow::ensure!(expected.as_ref().is_none_or(|id| id == &workspace), "workspace_changed: history belongs to another workspace");
        let mut data = read(store, &workspace)?;
        if expected.is_some() { data["workspaceId"] = json!(workspace); }
        Ok(serde_json::to_vec(&data)?)
    }).await?;
    response.headers_mut().append(header::VARY, axum::http::HeaderValue::from_static("X-Yuzuno-Home-Workspace"));
    Ok(response)
}

/// History entries whole (YN-221 S1): `?entries=<id>:<version>,…`, the
/// `id` and `version` of entries of Home's history index, at most
/// home::ENTRIES_AT_ONCE at once.
async fn history_entries(State(ws): State<Arc<Workspace>>, Path(id): Path<String>, Query(query): Query<EntriesQuery>, headers: axum::http::HeaderMap) -> ApiResult<Response> {
    let Some(entries) = query.entries else { return Ok(invalid("entries is required: <id>:<version>,…")) };
    let mut wanted = vec![];
    for entry in entries.split(',').filter(|entry| !entry.is_empty()) {
        let parsed = entry.split_once(':').and_then(|(identity, version)| Some((identity.parse::<i64>().ok()?, version.parse::<i64>().ok()?)));
        let Some(pair) = parsed else { return Ok(invalid("entries are <id>:<version>, separated by commas")) };
        if !wanted.contains(&pair) {
            wanted.push(pair);
        }
    }
    if wanted.len() > home::ENTRIES_AT_ONCE {
        return Ok(invalid(&format!("At most {} entries at once", home::ENTRIES_AT_ONCE)));
    }
    history_read(&ws, &headers, move |store, _| home::history_entries(store, &id, &wanted)).await
}

async fn history_page(State(ws): State<Arc<Workspace>>, Path(id): Path<String>, Query(query): Query<compact::Page>,
    headers: axum::http::HeaderMap) -> ApiResult<Response> {
    history_read(&ws, &headers, move |store, workspace| compact::page(store, workspace, &id, &query)).await
}

async fn content_editors(State(ws): State<Arc<Workspace>>, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    Ok(Json(ws.stored(move |store| Ok(serde_json::to_value(editors::get(store, &id)?)?)).await?))
}

/// An older page's save of the Home editors (YN-2 S4): refused, whatever it
/// sends; nothing is written.
async fn save_content_editors() -> ApiResult<Json<Value>> {
    Err(anyhow::anyhow!(editors::SETTING_REMOVED).into())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Order {
    project_ids: Vec<String>,
}

/// The user's Home presentation preference (T-175): Settings reads and
/// saves it; it has no Agent tool.
async fn home_presentation(State(ws): State<Arc<Workspace>>) -> ApiResult<Json<Value>> {
    Ok(Json(ws.stored(|store| presentation::view(&*store.db.read()?)).await?))
}

async fn save_home_presentation(State(ws): State<Arc<Workspace>>, Json(input): Json<presentation::Presentation>) -> ApiResult<Json<Value>> {
    Ok(Json(ws.stored(move |store| presentation::save(store, input)).await?))
}

async fn order(State(ws): State<Arc<Workspace>>, Json(input): Json<Order>) -> ApiResult<Json<Value>> {
    let order = ws.stored(move |store| home::set_order(store, &input.project_ids)).await?;
    super::announce(&ws, None);
    Ok(Json(json!({"order":order})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SeenSection {
    key: String,
    version: i64,
}

/// `sections` is what the client displayed, with the versions it displayed;
/// `all` says that was everything it showed of the Project. Nothing is
/// marked without a version the client names.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Seen {
    #[serde(default)]
    sections: Option<Vec<SeenSection>>,
    #[serde(default)]
    #[allow(dead_code)]
    all: bool,
}

async fn seen(State(ws): State<Arc<Workspace>>, Path(id): Path<String>, Json(input): Json<Seen>) -> ApiResult<Json<Value>> {
    let items: Vec<(String, i64)> = input
        .sections
        .ok_or_else(|| anyhow::anyhow!("sections is required: the keys and versions you displayed"))?
        .into_iter()
        .map(|section| (section.key, section.version))
        .collect();
    if items.len() > 200 {
        return Err(anyhow::anyhow!("At most 200 sections at once").into());
    }
    let project = id.clone();
    let marked = ws.stored(move |store| sections::mark_seen(store, &project, &items)).await?;
    super::announce(&ws, Some(&id));
    Ok(Json(marked))
}

/// The user's browser showed a live report whole (YN-86): a receipt of
/// reading, never a Seen mark; see sections::mark_opened. Home's own route,
/// with no Agent tool.
async fn opened(State(ws): State<Arc<Workspace>>, Path(id): Path<String>, Json(input): Json<sections::Opened>) -> ApiResult<Json<Value>> {
    let project = id.clone();
    let marked = ws.stored(move |store| sections::mark_opened(store, &project, &input)).await?;
    if marked["recorded"] == true || marked["archived"] == true || marked["issueRead"] == true {
        super::announce(&ws, Some(&id));
    }
    Ok(Json(marked))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Defer {
    key: String,
    until: Option<String>,
}

async fn defer(State(ws): State<Arc<Workspace>>, Path(id): Path<String>, Json(input): Json<Defer>) -> ApiResult<Json<Value>> {
    let project = id.clone();
    let deferred = ws.stored(move |store| sections::defer(store, &project, &input.key, input.until.as_deref())).await?;
    super::announce(&ws, Some(&id));
    Ok(Json(deferred))
}

async fn reply(State(ws): State<Arc<Workspace>>, Path(id): Path<String>, Json(input): Json<home::ReplyInput>) -> ApiResult<Json<Value>> {
    Ok(Json(serde_json::to_value(home::reply(&ws, id, input).await?)?))
}

#[derive(Deserialize)]
struct Version {
    version: Option<i64>,
}

/// A snapshot as it was kept. Never rendered as a page: images, PDFs and
/// text are shown inline, anything else downloads; HTML is sent as text.
/// Range requests get the whole file (200).
async fn attachment(
    State(ws): State<Arc<Workspace>>,
    Path((id, section, name)): Path<(String, String, String)>,
    Query(query): Query<Version>,
) -> ApiResult<Response> {
    let cache = attachments::dir(&ws.data_dir);
    let file = name.clone();
    let found = ws.stored(move |store| attachments::snapshot_file(store, &cache, &id, &section, &file, query.version)).await?;
    let (path, mime) = match found {
        Ok(found) => found,
        Err(missing) => return Ok(missing.into_response()),
    };
    let bytes = tokio::fs::read(&path).await?;
    let inline = mime.starts_with("image/") || mime == "application/pdf" || mime.starts_with("text/");
    let mime = if mime.starts_with("text/") && !mime.starts_with("text/csv") { "text/plain; charset=utf-8".to_owned() } else { mime };
    let disposition = format!("{}; filename=\"{}\"", if inline { "inline" } else { "attachment" }, name);
    // As the artifact endpoint serves files (see server::artifact).
    Ok(Response::builder()
        .header(header::CONTENT_TYPE, mime.as_str())
        .header(header::CONTENT_DISPOSITION, disposition)
        .header(header::CONTENT_SECURITY_POLICY, "sandbox; default-src 'none'")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header("Cross-Origin-Resource-Policy", "same-origin")
        .body(Body::from(bytes))?)
}

async fn chart(
    State(ws): State<Arc<Workspace>>,
    Path((id, section, element)): Path<(String, String, String)>,
    Query(query): Query<Version>,
) -> ApiResult<Response> {
    let cache = attachments::dir(&ws.data_dir);
    let found = ws.stored(move |store| attachments::chart(store, &cache, &id, &section, &element, query.version)).await?;
    Ok(match found {
        Ok(series) => Json(series).into_response(),
        Err(missing) => missing.into_response(),
    })
}

/// One research desk of one section version: the numbers it reads from the
/// section's JSON snapshots and what Core knows of each source's snapshot.
async fn research(
    State(ws): State<Arc<Workspace>>,
    Path((id, section, element)): Path<(String, String, String)>,
    Query(query): Query<Version>,
) -> ApiResult<Response> {
    let cache = attachments::dir(&ws.data_dir);
    let found = ws.stored(move |store| super::research::desk(store, &cache, &id, &section, &element, query.version)).await?;
    Ok(match found {
        Ok(desk) => Json(desk).into_response(),
        Err(missing) => missing.into_response(),
    })
}

/// Every card that refreshes itself, with the limits and totals (YN-113):
/// for Settings and notifications. Read-only.
async fn refreshes(State(ws): State<Arc<Workspace>>) -> ApiResult<Json<Value>> {
    Ok(Json(ws.stored(super::refresh::list).await?))
}

/// A refused change of a refresh or its limits: its status, code and
/// message, and the refresh (or limits) as they are now when the page's copy
/// is out of date.
impl IntoResponse for refresh_writes::Refused {
    fn into_response(self) -> Response {
        let mut body = json!({"error":format!("{}: {}", self.code, self.message),"code":self.code});
        if let Some(current) = self.current {
            body["current"] = current;
        }
        (self.status, Json(body)).into_response()
    }
}

/// A user's change of a refresh: its answer; Home's pages are told, and the
/// timer looks at it now.
fn refreshed(ws: &Arc<Workspace>, project: Option<&str>, answer: Result<Value, refresh_writes::Refused>) -> Response {
    match answer {
        Ok(value) => {
            super::announce(ws, project);
            ws.brief_refresh.wake.notify_one();
            Json(value).into_response()
        }
        Err(refused) => refused.into_response(),
    }
}

/// The user's change of a card's refresh from the card or Settings (YN-113
/// §6.3): cadence, zone, instruction, on or off, against the version read.
async fn change_refresh(
    State(ws): State<Arc<Workspace>>,
    Path((id, identity)): Path<(String, i64)>,
    Json(input): Json<refresh_writes::UserChange>,
) -> ApiResult<Response> {
    let project = id.clone();
    let answer = ws.stored(move |store| refresh_writes::change(store, &project, identity, input)).await?;
    Ok(refreshed(&ws, Some(&id), answer))
}

/// Removes a card's refresh; the card stays.
async fn remove_refresh(State(ws): State<Arc<Workspace>>, Path((id, identity)): Path<(String, i64)>) -> ApiResult<Response> {
    let project = id.clone();
    let answer = ws.stored(move |store| refresh_writes::delete(store, &project, identity)).await?;
    Ok(refreshed(&ws, Some(&id), answer))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Now {
    request_id: String,
}

/// Refreshes a card once now, outside its cadence.
async fn refresh_now(State(ws): State<Arc<Workspace>>, Path((id, identity)): Path<(String, i64)>, Json(input): Json<Now>) -> ApiResult<Response> {
    let project = id.clone();
    let answer = ws.stored(move |store| refresh_writes::refresh_now(store, &project, identity, &input.request_id)).await?;
    Ok(refreshed(&ws, Some(&id), answer))
}

/// A card's issues of the last 30 days, newest first. Read-only.
async fn refresh_versions(State(ws): State<Arc<Workspace>>, Path((id, identity)): Path<(String, i64)>) -> ApiResult<Response> {
    let answer = ws.stored(move |store| refresh_writes::versions(store, &id, identity)).await?;
    Ok(answer.map_or_else(IntoResponse::into_response, |value| Json(value).into_response()))
}

/// One issue of a card, whole. Read-only.
async fn refresh_version(State(ws): State<Arc<Workspace>>, Path((id, identity, version)): Path<(String, i64, i64)>) -> ApiResult<Response> {
    let answer = ws.stored(move |store| refresh_writes::version(store, &id, identity, version)).await?;
    Ok(answer.map_or_else(IntoResponse::into_response, |value| Json(value).into_response()))
}

async fn refresh_limits(State(ws): State<Arc<Workspace>>) -> ApiResult<Json<Value>> {
    Ok(Json(ws.stored(refresh_writes::limits).await?))
}

/// The user's limits on refreshes (YN-113 §3.3), against the version read.
async fn save_refresh_limits(State(ws): State<Arc<Workspace>>, Json(input): Json<refresh_writes::LimitsInput>) -> ApiResult<Response> {
    let answer = ws.stored(move |store| refresh_writes::save_limits(store, input)).await?;
    Ok(refreshed(&ws, None, answer))
}

async fn clear(State(ws): State<Arc<Workspace>>) -> ApiResult<Json<Value>> {
    let cache = attachments::dir(&ws.data_dir);
    let cleared = ws.stored(move |store| attachments::clear(store, &cache)).await?;
    super::announce(&ws, None);
    Ok(Json(cleared))
}
