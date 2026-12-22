//! The review order (YN-291, R-108): which of executor routing's candidates
//! review a PR, in an order of their own. It sits beside the fixed reviewer
//! (settings.rs), which stays as it was.
//!
//! - It is kept under keys of its own, `review.order` and
//!   `review.order.project:{id}`, as `{version, updatedAt, enabled,
//!   autoFallback, items: [{id, enabled}]}`. The fixed reviewer's keys refuse
//!   fields they don't know, so an older Core reading the same Workspace
//!   keeps using its fixed reviewer and never sees this.
//! - An item names a candidate of `executors.routing` by its id: its harness,
//!   model, credential and conditions are kept there only. Its `enabled` is
//!   the review's own; the candidate's own switch is execution's.
//! - Off (`enabled` false), or left out, a scope uses its fixed reviewer,
//!   which nothing here changes. New, both switches are off.
//! - Only the user's own browser writes it: the routes are in
//!   `server::settings_routes`, which refuse any Authorization header.
use super::{route, settings};
use crate::workspace::Workspace;
use anyhow::Result;
use axum::{
    body::Bytes,
    extract::{DefaultBodyLimit, Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashSet, sync::Arc};

pub(crate) const KEY: &str = "review.order";

/// Where a project's own review order is kept, beside its fixed reviewer.
pub(crate) fn project_key(project: &str) -> String {
    format!("review.order.project:{project}")
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Order {
    pub version: i64,
    #[serde(default)]
    pub updated_at: Option<String>,
    pub enabled: bool,
    #[serde(default)]
    pub auto_fallback: bool,
    pub items: Vec<Item>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct Item {
    pub id: String,
    pub enabled: bool,
}

/// What a save sends: the order without its version and time.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Draft {
    pub enabled: bool,
    pub auto_fallback: bool,
    pub items: Vec<Item>,
}

impl Draft {
    pub(crate) fn order(self, version: i64) -> Order {
        Order { version, updated_at: None, enabled: self.enabled, auto_fallback: self.auto_fallback, items: self.items }
    }
}

pub(crate) fn read_at(db: &rusqlite::Connection, key: &str) -> Result<Option<Order>> {
    let raw: Option<String> = db.query_row("SELECT value FROM workspace_meta WHERE key=?1", [key], |r| r.get(0)).optional()?;
    Ok(raw.map(|raw| serde_json::from_str(&raw)).transpose()?)
}

/// Saves `draft` under `key` as the next version if `expected` is the one
/// stored now (0: none). Otherwise answers Err with what is stored.
pub(super) fn save(db: &mut rusqlite::Connection, key: &str, expected: i64, draft: Draft) -> Result<Result<Order, Option<Order>>> {
    let tx = db.transaction()?;
    let current = read_at(&tx, key)?;
    if current.as_ref().map_or(0, |o| o.version) != expected {
        return Ok(Err(current));
    }
    let mut order = draft.order(expected + 1);
    order.updated_at = Some(chrono::Utc::now().to_rfc3339());
    tx.execute("INSERT INTO workspace_meta(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![key, serde_json::to_string(&order)?])?;
    tx.commit()?;
    Ok(Ok(order))
}

fn clear(db: &rusqlite::Connection, key: &str) -> Result<()> {
    db.execute("DELETE FROM workspace_meta WHERE key=?1", [key])?;
    Ok(())
}

/// Checks a draft against the routing policy as a save takes it: at most as
/// many items as the policy has room for, each a candidate of it, once, and
/// none that can't review.
pub(crate) fn check(draft: &Draft, policy: &Value) -> Result<(), (String, String)> {
    if draft.items.len() > crate::routing_policy::MAX_CANDIDATES {
        return Err(("items".into(), format!("At most {} reviewers", crate::routing_policy::MAX_CANDIDATES)));
    }
    let mut seen = HashSet::new();
    for (n, item) in draft.items.iter().enumerate() {
        let path = format!("items[{n}].id");
        if !seen.insert(item.id.as_str()) {
            return Err((path, format!("{} is listed twice", item.id)));
        }
        let Some(candidate) = route::candidate(policy, &item.id) else {
            return Err((path, format!("No routing candidate is named {:?}; add it under Execution first", item.id)));
        };
        let eligible = route::eligibility(candidate);
        if eligible.state == "blocked" {
            return Err((path, format!("{}: {}", item.id, eligible.message)));
        }
    }
    Ok(())
}

/// A scope's order with the routing policy's candidates, each with whether
/// it can review, and what the scope uses now.
fn view(scope: Value, policy: &crate::routing_policy::Stored) -> Value {
    let mut view = scope;
    view["policyVersion"] = policy.version.into();
    view["limits"] = json!({"items": crate::routing_policy::MAX_CANDIDATES});
    view["candidates"] = route::candidates_view(&policy.policy);
    view
}

fn workspace_scope(db: &rusqlite::Connection) -> Result<Value> {
    let order = read_at(db, KEY)?;
    let (fixed, source) = match settings::read_at(db, settings::KEY)? {
        Some(fixed) => (fixed, "workspace"),
        None => (settings::Settings::default(), "builtin"),
    };
    let mode = if order.as_ref().is_some_and(|o| o.enabled) { "order" } else { "fixed" };
    let effective_source = if mode == "order" { "workspace" } else { source };
    Ok(json!({"scope": "workspace", "order": order, "fixed": settings::sourced(fixed, source)?,
        "effective": {"mode": mode, "source": effective_source}}))
}

fn project_scope(db: &rusqlite::Connection, project: &str) -> Result<Value> {
    let order = read_at(db, &project_key(project))?;
    let fixed = settings::read_at(db, &settings::project_key(project))?;
    let workspace = workspace_scope(db)?;
    let inherited = json!({"mode": workspace["effective"]["mode"], "source": workspace["effective"]["source"],
        "order": workspace["order"], "fixed": workspace["fixed"]});
    let effective = match settings::resolve_scope(db, Some(project))? {
        settings::Spec::Order(_, source) => json!({"mode": "order", "source": source}),
        settings::Spec::Fixed(_, source) => json!({"mode": "fixed", "source": source}),
    };
    Ok(json!({"scope": "project", "projectId": project, "order": order, "fixed": fixed, "inherited": inherited, "effective": effective}))
}

fn answer(status: StatusCode, body: Value) -> Response {
    (status, Json(body)).into_response()
}

fn invalid(path: &str, error: &str) -> Response {
    answer(StatusCode::BAD_REQUEST, json!({"code": "invalid", "error": error, "path": path}))
}

/// Any other error, as the fixed reviewer's routes answer it (a project that
/// doesn't exist, a busy record).
fn failed(error: anyhow::Error) -> Response {
    crate::server::ApiError::from(error).into_response()
}

/// The scope a route names: the Workspace, or a project that exists.
async fn scope_view(ws: &Arc<Workspace>, project: Option<String>) -> Result<Value> {
    ws.stored(move |s| {
        let policy = s.routing_policy()?;
        if let Some(id) = &project {
            s.project(id)?;
        }
        let db = s.db.read()?;
        let scope = match &project {
            Some(id) => project_scope(&db, id)?,
            None => workspace_scope(&db)?,
        };
        Ok(view(scope, &policy))
    }).await
}

async fn read(ws: Arc<Workspace>, project: Option<String>) -> Response {
    match scope_view(&ws, project).await {
        Ok(view) => answer(StatusCode::OK, view),
        Err(error) => failed(error),
    }
}

/// A Claude candidate reviews with a model of the native catalog, as the
/// fixed reviewer must (settings.rs `validate`).
async fn claude_models(ws: &Arc<Workspace>, draft: &Draft, policy: &Value) -> Result<(), (String, String)> {
    let mut catalog = None;
    for (n, item) in draft.items.iter().enumerate() {
        let Some(candidate) = route::candidate(policy, &item.id).filter(|c| c["harness"] == "claude") else { continue };
        if catalog.is_none() {
            catalog = Some(ws.claude_catalog().await.map_err(|e| ("".to_owned(), format!("The Claude model catalog can't be read now, so the order is not saved: {e:#}")))?);
        }
        let models = &catalog.as_ref().unwrap()["models"];
        if !models.as_array().is_some_and(|m| m.iter().any(|m| m["model"] == candidate["model"])) {
            return Err((format!("items[{n}].id"), format!("{}: its model is not in the native Claude model catalog", item.id)));
        }
    }
    Ok(())
}

async fn write(ws: Arc<Workspace>, project: Option<String>, body: Bytes) -> Response {
    let shape = "The body is {expectedVersion, order: {enabled, autoFallback, items: [{id, enabled}]}}";
    let Ok(body) = serde_json::from_slice::<Value>(&body) else { return invalid("", shape) };
    if body.as_object().is_none_or(|m| m.keys().any(|k| k != "expectedVersion" && k != "order")) {
        return invalid("", shape);
    }
    let Some(expected) = body["expectedVersion"].as_i64().filter(|v| *v >= 0) else { return invalid("expectedVersion", shape) };
    let draft: Draft = match serde_json::from_value(body["order"].clone()) {
        Ok(draft) => draft,
        Err(error) => return invalid("order", &format!("{shape}: {error}")),
    };
    let _permit = match ws.admission.enter_work() {
        Ok(permit) => permit,
        Err(error) => return failed(error),
    };
    if let Some(id) = project.clone() {
        if let Err(error) = ws.stored(move |s| s.ensure_project_assignable(&id)).await {
            return invalid("", &format!("{error:#}"));
        }
    }
    let policy = match ws.stored(|s| s.routing_policy()).await {
        Ok(policy) => policy,
        Err(error) => return failed(error),
    };
    if let Err((path, error)) = check(&draft, &policy.policy) {
        return invalid(&path, &error);
    }
    if let Err((path, error)) = claude_models(&ws, &draft, &policy.policy).await {
        return invalid(&path, &error);
    }
    let key = project.as_deref().map_or_else(|| KEY.to_owned(), project_key);
    let saved = ws.stored(move |s| save(&mut *s.db.write()?, &key, expected, draft)).await;
    match saved {
        Ok(Ok(_)) => {
            ws.changes.send(json!({"prReviews": true}));
            read(ws, project).await
        }
        Ok(Err(_)) => match scope_view(&ws, project).await {
            Ok(current) => answer(StatusCode::CONFLICT, json!({"code": "version_conflict",
                "error": "version_conflict: the review order changed after you read it; review it and save again", "current": current})),
            Err(error) => failed(error),
        },
        Err(error) => failed(error),
    }
}

/// Removes the scope's order: it uses its fixed reviewer again, or for a
/// project, what it inherits once its fixed reviewer is removed too.
async fn remove(ws: Arc<Workspace>, project: Option<String>) -> Response {
    let _permit = match ws.admission.enter_work() {
        Ok(permit) => permit,
        Err(error) => return failed(error),
    };
    let id = project.clone();
    let cleared = ws.stored(move |s| {
        match &id {
            Some(id) => {
                s.ensure_project_assignable(id)?;
                clear(&*s.db.write()?, &project_key(id))
            }
            None => clear(&*s.db.write()?, KEY),
        }
    }).await;
    if let Err(error) = cleared {
        return invalid("", &format!("{error:#}"));
    }
    ws.changes.send(json!({"prReviews": true}));
    read(ws, project).await
}

async fn get_workspace(State(ws): State<Arc<Workspace>>) -> Response {
    read(ws, None).await
}
async fn put_workspace(State(ws): State<Arc<Workspace>>, body: Bytes) -> Response {
    write(ws, None, body).await
}
async fn delete_workspace(State(ws): State<Arc<Workspace>>) -> Response {
    remove(ws, None).await
}
async fn get_project(State(ws): State<Arc<Workspace>>, Path(id): Path<String>) -> Response {
    read(ws, Some(id)).await
}
async fn put_project(State(ws): State<Arc<Workspace>>, Path(id): Path<String>, body: Bytes) -> Response {
    write(ws, Some(id), body).await
}
async fn delete_project(State(ws): State<Arc<Workspace>>, Path(id): Path<String>) -> Response {
    remove(ws, Some(id)).await
}

/// In `server::settings_routes`, beside the routing policy's own.
pub(crate) fn router() -> Router<Arc<Workspace>> {
    Router::new()
        .route("/api/routing/review-order", get(get_workspace).put(put_workspace).delete(delete_workspace))
        .route("/api/projects/{id}/review-order", get(get_project).put(put_project).delete(delete_project))
        .route("/api/routing/review-evaluate", post(route::evaluate_route))
        .layer(DefaultBodyLimit::max(64 * 1024))
}

#[cfg(test)]
#[path = "order_tests.rs"]
mod tests;
