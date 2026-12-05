//! `GET /api/routing/readings` (YN-34 S2a) and `GET /api/routing/allowances`
//! (YN-244): read-only, beside the routing keys' and accounts' routes in
//! `server::settings_routes`. They are on Core's own port and on the phone
//! entry (YN-79), and refuse any Authorization header. They answer from what
//! Core last observed. The readings start no read; the allowances wake the one
//! background reader (quota.rs) for what is missing or stale, and never read
//! in the request itself.
use crate::{routing_keys::Store as KeyStore, workspace::Workspace};
use axum::{extract::{Query, State}, http::StatusCode, middleware, response::IntoResponse, routing::get, Json, Router};
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::sync::Arc;

async fn readings(State(ws): State<Arc<Workspace>>) -> impl IntoResponse {
    let at = Utc::now();
    let day = super::today();
    match ws.stored(move |store| Ok((store.spend_on(day)?, store.quotas()?))).await {
        Ok((spend, kept)) => {
            let (cswap, codex) = super::quota::view(&kept, at);
            let presets: Map<String, Value> = super::BUILTIN.iter()
                .filter_map(|id| super::builtin(id).map(|s| (id.to_string(), super::schedule_now(&s, at))))
                .collect();
            (StatusCode::OK, Json(json!({
                "at": at.to_rfc3339(),
                // Readings older than this are unknown to routing.
                "staleAfterSeconds": super::quota::STALE_AFTER_SECONDS,
                // Null until first read; read while the policy needs them (S2b).
                "cswap": cswap,
                "codex": codex,
                // Each machine's own logins (YN-175), read while a login candidate may run there.
                "machines": super::quota::machines_view(&kept, at),
                "spend": {
                    "day": spend.day, "zone": "local", "utcOffset": chrono::Local::now().offset().to_string(),
                    "resetsAt": super::day_ends(day).map(|t| t.to_rfc3339()),
                    "totalUsd": spend.total_usd, "byKey": spend.by_key,
                    "note": "What the harnesses report for executors on a routing key: an estimate, not a bill. Codex is not counted yet.",
                    "noteZh": "执行者用路由密钥时各工具自己报的花费：是估算，不是账单。Codex 暂不计入。",
                },
                "presets": presets,
            })))
        }
        Err(error) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({"error": format!("{error:#}")}))),
    }
}

#[derive(Deserialize)]
struct AllowancesQuery {
    /// The page opened the list of every account: 1Password keys' balances
    /// are read for it too, each a request to 1Password.
    #[serde(default)]
    opened: bool,
}

async fn allowances(State(ws): State<Arc<Workspace>>, Query(query): Query<AllowancesQuery>) -> impl IntoResponse {
    let at = Utc::now();
    let dir = ws.data_dir.clone();
    let keys = tokio::task::spawn_blocking(move || KeyStore::of(&dir).keys()).await.ok().and_then(Result::ok);
    match ws.stored(|store| Ok((store.quotas()?, store.codex_homes()?))).await {
        Ok((kept, homes)) => {
            let (mut body, mut due) = super::allowances::view(&kept, &homes, keys.as_deref(), at);
            due.op_balances &= query.opened;
            let (reading, next_at) = ws.routing_quotas.asked(due);
            body["at"] = at.to_rfc3339().into();
            body["staleAfterSeconds"] = super::quota::STALE_AFTER_SECONDS.into();
            // A read is under way or waiting: ask again soon. Else at nextAt.
            body["reading"] = reading.into();
            body["nextAt"] = next_at.map(|t| t.to_rfc3339()).into();
            (StatusCode::OK, Json(body))
        }
        Err(error) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({"error": format!("{error:#}")}))),
    }
}

pub fn router() -> Router<Arc<Workspace>> {
    Router::new()
        .route("/api/routing/readings", get(readings))
        .route("/api/routing/allowances", get(allowances))
        .layer(middleware::from_fn(crate::routing_keys::routes::no_agent_credential))
}
