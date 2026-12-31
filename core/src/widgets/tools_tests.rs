//! YN-296 PR3: the Agent's widget tools, in a Workspace of a temporary
//! folder. Reads go to the schedule tests' stand-in on 127.0.0.1
//! (schedule_tests.rs `lab`); the scheduler is held and each test looks at
//! the widgets itself. Synthetic Agents, hosts, keys and values only.
use super::{
    limits::{self, Limits},
    schedule,
    schedule_tests::{lab, price, weather, weather_at, Lab, CANARY, PRICES},
    secrets::Keys,
    spec,
    store::{self, State},
    tools::{self, MAX_UNENABLED_VERSIONS},
};
use crate::{model::AgentDetail, routing_keys::Secret, server, workspace::Workspace};
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    Router,
};
use chrono::{Duration as Span, Utc};
use serde_json::{json, Value};
use std::sync::Arc;
use tower::ServiceExt;

const A: &str = "agent-widget-a";
const B: &str = "agent-widget-b";
/// A value only the user's own URL holds, as a key pasted into a query would be.
const QUERY_CANARY: &str = "user-query-canary-7d1e2c";
/// The headers of the user's page on Core's own port, and on the phone entry.
const LOCAL: [(&str, &str); 2] = [("host", "127.0.0.1:4317"), ("x-yuzuno-client", "desktop")];
const PHONE_ORIGIN: &str = "https://core.example-tailnet.ts.net:8444";
const PHONE: [(&str, &str); 4] = [("host", "core.example-tailnet.ts.net:8444"), ("tailscale-user-login", "person@example.com"),
    ("origin", PHONE_ORIGIN), ("x-yuzuno-client", "desktop")];
/// What the credential check answers (routing_keys/routes.rs `no_agent_credential`).
const NO_AGENT: &str = "take no Agent credential";

pub(super) fn agent(ws: &Workspace, id: &str) {
    let detail: AgentDetail = serde_json::from_value(json!({
        "agent": {"id": id, "name": id, "cwd": "/tmp", "model": "test", "color": "sage", "threadId": null, "status": "offline",
            "createdAt": "2026-12-23T00:00:00Z", "updatedAt": "2026-12-23T00:00:00Z", "unreadCount": 0, "pendingCount": 0,
            "lastMessage": null, "lastSeq": 0, "reviewedSeq": 0, "error": null},
        "turns": [], "pending": [], "artifacts": []
    }))
    .unwrap();
    ws.store.insert(&detail).unwrap();
}

/// A lab with the two Agents.
fn agents_lab() -> Lab {
    let lab = lab();
    agent(&lab.ws, A);
    agent(&lab.ws, B);
    lab
}

async fn tool(ws: &Arc<Workspace>, actor: Option<&str>, name: &str, input: Value) -> anyhow::Result<Value> {
    ws.collaboration_call(actor, name, input).await
}

async fn draft(ws: &Arc<Workspace>, actor: &str, request: &str, widget: Option<&str>, spec: Value) -> anyhow::Result<Value> {
    let mut input = json!({"requestId": request, "spec": spec});
    if let Some(widget) = widget {
        input["widgetId"] = json!(widget);
    }
    tool(ws, Some(actor), tools::DRAFT, input).await
}

/// A request with exactly `headers`, and a JSON body.
async fn send(app: &Router, method: &str, uri: &str, body: Option<&Value>, headers: &[(&str, &str)]) -> (StatusCode, String) {
    let mut builder = Request::builder().method(method).uri(uri).header("content-type", "application/json");
    for (name, value) in headers {
        builder = builder.header(*name, *value);
    }
    let response = app.clone().oneshot(builder.body(body.map_or_else(Body::empty, |b| Body::from(b.to_string()))).unwrap()).await.unwrap();
    let status = response.status();
    (status, String::from_utf8_lossy(&to_bytes(response.into_body(), 1 << 20).await.unwrap()).into_owned())
}

fn code(error: &anyhow::Error) -> String {
    error.to_string().split(':').next().unwrap().to_string()
}

async fn widgets(ws: &Arc<Workspace>) -> Vec<store::Widget> {
    ws.stored(|store| store::list(&*store.db.read()?)).await.unwrap()
}

async fn version_count(ws: &Arc<Workspace>, id: &str) -> usize {
    let id = id.to_owned();
    ws.stored(move |store| store::versions(&*store.db.read()?, &id, 1000)).await.unwrap().len()
}

/// How many times Home was told its widgets changed since the last count.
fn announced(events: &mut crate::events::Subscription) -> usize {
    std::iter::from_fn(|| events.try_next()).filter(|event| event.data.contains(r#""scope":"widgets""#)).count()
}

/// The user's new version of a widget, as Home's route keeps it.
async fn user_redraft(ws: &Arc<Workspace>, id: &str, spec: Value) -> store::Version {
    let id = id.to_owned();
    ws.stored(move |store| super::authorize::redraft(&*store.db.write()?, &id, store::USER, &spec)).await.unwrap()
}

async fn author_of(ws: &Arc<Workspace>, id: &str, version: i64) -> String {
    let id = id.to_owned();
    ws.stored(move |store| Ok(store::version(&*store.db.read()?, &id, version)?.unwrap().author)).await.unwrap()
}

/// Every object key anywhere in `value`, but in a definition the Agent wrote
/// itself (`spec`).
fn keys(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            for (key, inner) in map {
                out.push(key.clone());
                if key != "spec" {
                    keys(inner, out);
                }
            }
        }
        Value::Array(items) => items.iter().for_each(|item| keys(item, out)),
        _ => {}
    }
}

/// What no Agent's answer holds: a widget's data, its grant, a key or
/// whether one is set.
fn assert_no_data(answer: &Value) {
    let mut found = Vec::new();
    keys(answer, &mut found);
    for field in ["snapshot", "history", "runs", "body", "grant", "targets", "account", "accounts", "set", "keyVersion", "observedAt"] {
        assert!(!found.iter().any(|key| key == field), "{field} is not in {answer}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_is_offered_two_widget_tools_and_a_read_only_agent_or_the_user_neither() {
    let lab = agents_lab();
    let definitions = crate::collaboration_store::tool_definitions();
    let names: Vec<&str> = definitions.iter().filter_map(|tool| tool["name"].as_str()).filter(|name| name.starts_with("widget")).collect();
    assert_eq!(names, [tools::DRAFT, tools::GET], "an Agent drafts and reads; no other widget tool exists");
    for name in names {
        assert!(!crate::permission_levels::read_only_allows(name), "a read-only Agent is not offered {name}");
        assert!(crate::permission_levels::executor_lists(name), "an executor is offered {name}");
    }
    let schema = &definitions.iter().find(|tool| tool["name"] == tools::DRAFT).unwrap()["inputSchema"];
    assert_eq!((schema["required"].clone(), schema["additionalProperties"].clone()), (json!(["requestId", "spec"]), json!(false)));
    // No other action has a name an Agent reaches, here or by the GUI's way in.
    for name in ["widget_enable", "widget_trial", "widget_pause", "widget_resume", "widget_refresh", "widget_delete", "widget_secret_put",
        "widget_snapshot", "widget_history"] {
        for actor in [Some(A), None] {
            let refused = tool(&lab.ws, actor, name, json!({"widgetId":"w-x","requestId":"x"})).await.unwrap_err();
            assert_eq!(code(&refused), "unknown_operation", "{name}: {refused}");
        }
    }
    // The user drafts and reads on Home, not with an Agent's tool.
    for name in [tools::DRAFT, tools::GET] {
        let refused = tool(&lab.ws, None, name, json!({"requestId":"u","spec":weather("Weather", 30)})).await.unwrap_err();
        assert_eq!(code(&refused), "agent_only", "{refused}");
    }
    // A read-only Agent is refused on any way in, before anything is kept.
    lab.ws.store.set_permission_level(A, Some(crate::permission_levels::READ_ONLY)).unwrap();
    let refused = draft(&lab.ws, A, "ro", None, weather("Weather", 30)).await.unwrap_err();
    assert_eq!(code(&refused), "read_only", "{refused}");
    assert_eq!(code(&tool(&lab.ws, Some(A), tools::GET, json!({})).await.unwrap_err()), "read_only");
    assert!(widgets(&lab.ws).await.is_empty(), "nothing was drafted");
    // Another Agent drafts.
    let drafted = draft(&lab.ws, B, "b1", None, weather("Weather", 30)).await.unwrap();
    assert_eq!(widgets(&lab.ws).await[0].state, State::Draft, "{drafted}");
    lab.ws.store.set_permission_level(A, None).unwrap();
    let refused = tool(&lab.ws, Some(A), tools::DRAFT, json!({"requestId":"x","spec":weather("W", 30),"enable":true})).await.unwrap_err();
    assert_eq!(code(&refused), "invalid_input", "an unknown field is refused, not ignored: {refused}");
}

/// Lead comment 15759: an Agent's credential reaches no widget route, on
/// Core's port or the phone entry, and the GUI's tool route answers the
/// widget tools to no one.
#[tokio::test(flavor = "multi_thread")]
async fn an_agent_credential_reaches_no_widget_route_on_either_entry() {
    let lab = agents_lab();
    let id = lab.draft(weather("Weather", 30)).await;
    lab.enable(&id).await.unwrap();
    lab.tick(Utc::now()).await;
    lab.settle(&id).await;
    let before = (lab.widget(&id).await, lab.snapshot(&id).await, lab.history(&id).await, lab.requests());
    assert!(before.1.is_some(), "the user's widget has read once");
    // The credential Core gives the Agent's harness for its MCP endpoint.
    let config = crate::collaboration_mcp::agent_http_config(&lab.ws, A, "http://127.0.0.1:4317").unwrap();
    let bearer = config["headers"]["Authorization"].as_str().unwrap().to_owned();
    assert!(bearer.starts_with("Bearer ") && bearer.len() > 20, "a real credential");
    let local = server::router(lab.ws.clone(), lab.ws.data_dir.join("assets"));
    let phone = server::remote_router(lab.ws.clone(), lab.ws.data_dir.join("assets"), None,
        server::RemoteEntry::new(PHONE_ORIGIN, "person@example.com").unwrap());
    let with = |entry: &[(&'static str, &'static str)]| -> Vec<(&'static str, String)> {
        entry.iter().map(|(name, value)| (*name, value.to_string())).chain([("authorization", bearer.clone())]).collect()
    };
    let (local_agent, phone_agent) = (with(&LOCAL), with(&PHONE));
    // Without the credential, the user's page reads on both entries.
    for (app, headers) in [(&local, &LOCAL[..]), (&phone, &PHONE[..])] {
        let (status, answer) = send(app, "GET", "/api/widgets", None, headers).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
    }
    let body = json!({"spec": weather("Agent", 5), "value": CANARY, "host": PRICES, "version": 1, "hash": "0".repeat(64),
        "targets": [], "account": ""});
    for (method, path) in [("GET", "/api/widgets".to_owned()), ("POST", "/api/widgets".into()), ("GET", "/api/widgets/limits".into()),
        ("PUT", "/api/widgets/limits".into()), ("DELETE", format!("/api/widgets/{id}")), ("POST", format!("/api/widgets/{id}/versions")),
        ("GET", format!("/api/widgets/{id}/versions/1")), ("POST", format!("/api/widgets/{id}/versions/1/trial")),
        ("POST", format!("/api/widgets/{id}/enable")), ("POST", format!("/api/widgets/{id}/pause")),
        ("POST", format!("/api/widgets/{id}/resume")), ("POST", format!("/api/widgets/{id}/refresh")), ("GET", "/api/widget-keys".into()),
        ("PUT", "/api/widget-keys/prices-demo".into()), ("DELETE", "/api/widget-keys/prices-demo".into())] {
        for (entry, app, headers) in [("local", &local, &local_agent), ("phone", &phone, &phone_agent)] {
            let headers: Vec<(&str, &str)> = headers.iter().map(|(name, value)| (*name, value.as_str())).collect();
            let (status, answer) = send(app, method, &path, Some(&body), &headers).await;
            assert!(status == StatusCode::FORBIDDEN && answer.contains(NO_AGENT), "{entry} {method} {path}: {status} {answer}");
        }
    }
    // The GUI's way to the collaboration tools is the user's: the widget tools answer it nothing.
    let local_agent: Vec<(&str, &str)> = local_agent.iter().map(|(name, value)| (*name, value.as_str())).collect();
    for (name, input) in [(tools::DRAFT, json!({"requestId":"gui","spec":weather("GUI", 30)})), (tools::GET, json!({"widgetId": id}))] {
        for headers in [&local_agent[..], &LOCAL[..]] {
            let (status, answer) = send(&local, "POST", &format!("/api/collaboration/{name}"), Some(&input), headers).await;
            assert!(status.is_client_error() && answer.contains("agent_only"), "{name}: {status} {answer}");
            assert!(!answer.contains("6.5") && !answer.contains("weather.example.test"), "{answer}");
        }
    }
    let after = (lab.widget(&id).await, lab.snapshot(&id).await, lab.history(&id).await, lab.requests());
    assert_eq!(before, after, "nothing was read, changed or drafted");
    assert_eq!(widgets(&lab.ws).await.len(), 1);
    assert!(Keys::of(&lab.ws.data_dir).list().unwrap().is_empty(), "no key was set");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_draft_request_is_kept_once_per_agent_and_a_deleted_widget_is_never_drafted_again() {
    let lab = agents_lab();
    let first = draft(&lab.ws, A, "r1", None, weather("Weather", 30)).await.unwrap();
    let id = first["widgetId"].as_str().unwrap().to_owned();
    assert_eq!((first["version"].clone(), first["kind"].clone()), (json!(1), json!("http")));
    assert_eq!(draft(&lab.ws, A, "r1", None, weather("Weather", 30)).await.unwrap(), first, "a retry is the same answer");
    assert_eq!((widgets(&lab.ws).await.len(), version_count(&lab.ws, &id).await), (1, 1), "and the same draft");
    for (widget, spec) in [(None, weather("Weather, other", 30)), (Some(id.as_str()), weather("Weather", 30))] {
        let refused = draft(&lab.ws, A, "r1", widget, spec).await.unwrap_err();
        assert_eq!(code(&refused), "idempotency_conflict", "{refused}");
    }
    // An equal definition under a new requestId is the version it already is.
    let same = draft(&lab.ws, A, "r2", Some(id.as_str()), weather("Weather", 30)).await.unwrap();
    assert_eq!((same["widgetId"].as_str(), same["version"].clone()), (Some(id.as_str()), json!(1)));
    let second = draft(&lab.ws, A, "r3", Some(id.as_str()), weather("Weather, every hour", 60)).await.unwrap();
    assert_eq!((second["version"].clone(), second["needs"]["requestsPerDay"].clone()), (json!(2), json!(24)));
    assert_eq!(draft(&lab.ws, A, "r3", Some(id.as_str()), weather("Weather, every hour", 60)).await.unwrap(), second);
    assert_eq!(version_count(&lab.ws, &id).await, 2);
    // Another Agent's requestId is its own.
    let other = draft(&lab.ws, B, "r1", None, weather("Weather", 30)).await.unwrap();
    assert_ne!(other["widgetId"], first["widgetId"]);
    // A refused definition keeps nothing, and its requestId stays free.
    let refused = draft(&lab.ws, A, "r4", None, json!({"spec":1,"title":"Plain","intervalMinutes":30,"size":"small",
        "source":{"type":"http","url":"http://weather.example.test/v1/now"},"display":{"metrics":[{"label":"Now","path":"/t"}]}}))
        .await.unwrap_err();
    assert_eq!(code(&refused), "scheme", "{refused}");
    assert_eq!(widgets(&lab.ws).await.len(), 2);
    assert_eq!(draft(&lab.ws, A, "r4", None, weather("Weather, fixed", 30)).await.unwrap()["version"], 1);
    // The user deletes a widget: a late retry of its request drafts it never again.
    let gone = id.clone();
    lab.ws.stored(move |store| store::delete(&*store.db.write()?, &gone)).await.unwrap();
    let refused = draft(&lab.ws, A, "r1", None, weather("Weather", 30)).await.unwrap_err();
    assert_eq!(code(&refused), "not_found", "{refused}");
    assert!(widgets(&lab.ws).await.iter().all(|widget| widget.id != id));
    assert_eq!(code(&draft(&lab.ws, A, "r5", Some(id.as_str()), weather("Weather", 30)).await.unwrap_err()), "not_found");
}

#[tokio::test(flavor = "multi_thread")]
async fn drafts_are_limited_and_the_user_enabling_one_makes_room() {
    let lab = agents_lab();
    lab.ws.stored(|store| limits::save(&*store.db.write()?, Limits { max_active: 2, ..Limits::default() })).await.unwrap();
    let one = draft(&lab.ws, A, "one", None, weather("One", 30)).await.unwrap()["widgetId"].as_str().unwrap().to_owned();
    draft(&lab.ws, B, "two", None, weather("Two", 30)).await.unwrap();
    let refused = draft(&lab.ws, A, "three", None, weather("Three", 30)).await.unwrap_err();
    assert_eq!(code(&refused), "draft_limit", "{refused}");
    // A new version of a draft is no new widget, up to the versions the user has not enabled.
    for n in 2..=MAX_UNENABLED_VERSIONS {
        let drafted = draft(&lab.ws, A, &format!("v{n}"), Some(one.as_str()), weather(&format!("One, take {n}"), 30)).await.unwrap();
        assert_eq!(drafted["version"], n);
    }
    let refused = draft(&lab.ws, A, "too-many", Some(one.as_str()), weather("One, again", 30)).await.unwrap_err();
    assert_eq!(code(&refused), "draft_limit", "{refused}");
    let latest = format!("One, take {MAX_UNENABLED_VERSIONS}");
    assert_eq!(draft(&lab.ws, A, "equal", Some(one.as_str()), weather(&latest, 30)).await.unwrap()["version"], MAX_UNENABLED_VERSIONS,
        "the definition it already is is no new version");
    // The user enables version 1: the versions after it wait, and the drafts are fewer.
    lab.enable(&one).await.unwrap();
    assert_eq!(draft(&lab.ws, A, "after", Some(one.as_str()), weather("One, after", 30)).await.unwrap()["version"], MAX_UNENABLED_VERSIONS + 1,
        "{} versions wait after the one enabled", MAX_UNENABLED_VERSIONS - 1);
    assert_eq!(code(&draft(&lab.ws, A, "after-2", Some(one.as_str()), weather("One, after 2", 30)).await.unwrap_err()), "draft_limit");
    assert_eq!(draft(&lab.ws, A, "three-again", None, weather("Three", 30)).await.unwrap()["version"], 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agents_draft_reads_nothing_and_leaves_the_enabled_version_as_it_was() {
    let lab = agents_lab();
    let id = lab.draft(weather_at("Weather", 30, "/v1/now")).await;
    lab.enable(&id).await.unwrap();
    lab.tick(Utc::now()).await;
    lab.settle(&id).await;
    let before = (lab.widget(&id).await, lab.snapshot(&id).await, lab.history(&id).await, lab.requests());
    assert_eq!((before.0.state, before.2.len(), before.3), (State::Active, 1, 1), "the user's widget read once");
    let drafted = draft(&lab.ws, A, "v2", Some(id.as_str()), weather_at("Weather, from the Agent", 30, "/v2/agent-path")).await.unwrap();
    assert_eq!(drafted["version"], 2);
    let new = draft(&lab.ws, A, "new", None, weather_at("New", 30, "/v1/new")).await.unwrap()["widgetId"].as_str().unwrap().to_owned();
    let usage = draft(&lab.ws, A, "usage", None, json!({"spec":1,"title":"Usage","intervalMinutes":5,"size":"wide",
        "source":{"type":"quota","show":["claude"]},"display":{"quota":"weekLeft"}})).await.unwrap();
    assert_eq!(usage["needs"]["hosts"], json!([]));
    let after = (lab.widget(&id).await, lab.snapshot(&id).await, lab.history(&id).await, lab.requests());
    assert_eq!(after.0.latest_version, 2);
    let same = |widget: &store::Widget| (widget.state, widget.grant.clone(), widget.epoch, widget.next_due.clone(), widget.failures);
    assert_eq!(same(&after.0), same(&before.0), "the state, grant, epoch and schedule are the user's as they were");
    assert_eq!((&after.1, &after.2, after.3), (&before.1, &before.2, before.3), "the snapshot and history as they were, and no request");
    let wants = lab.ws.stored(|store| super::standing(&*store.db.read()?)).await.unwrap();
    assert!(wants.cswap.is_empty() && wants.codex.is_empty() && wants.balances.is_empty(), "the quota reader is asked for nothing");
    // The next read is the enabled version's, and the drafts read nothing.
    let started = lab.tick(Utc::now() + Span::minutes(31)).await;
    assert_eq!(started.iter().map(|run| run.widget_id.as_str()).collect::<Vec<_>>(), [id.as_str()]);
    lab.settle(&id).await;
    let heads = lab.server.requests();
    assert_eq!(heads.len(), 2);
    assert!(heads.iter().all(|head| head.starts_with("GET /v1/now ")), "{heads:?}");
    assert!(lab.snapshot(&new).await.is_none());
    // Only the user's enable switches it to the Agent's version.
    let (keys, wid) = (Keys::of(&lab.ws.data_dir), id.clone());
    let offer = lab.ws.stored(move |store| super::authorize::offer(&*store.db.read()?, &keys, &wid, 2)).await.unwrap();
    schedule::enable(&lab.ws, &id, offer.version, offer.hash, offer.targets, offer.account, None, None).await.unwrap();
    lab.tick(Utc::now() + Span::minutes(62)).await;
    lab.settle(&id).await;
    assert!(lab.server.requests().last().unwrap().starts_with("GET /v2/agent-path "));
}

/// Task comment 15770: an Agent learns nothing of a definition the user or
/// another Agent wrote, from a digest or from what its draft does. After
/// their latest version, a draft equal to it and a different one are each a
/// new version of the Agent's, answered, announced and limited alike. Only
/// the Agent's own latest version is reused. The user's enabled versions run
/// on as they were, and the user's own drafts behave as before.
#[tokio::test(flavor = "multi_thread")]
async fn an_agent_learns_nothing_of_another_authors_definition_from_a_digest_or_a_draft() {
    let lab = agents_lab();
    let users = weather_at("Weather", 30, "/v1/now");
    let user_same = lab.draft(users.clone()).await;
    let user_other = lab.draft(weather_at("Weather, elsewhere", 30, "/v1/elsewhere")).await;
    let user_full = lab.draft(users.clone()).await;
    for id in [&user_same, &user_other] {
        lab.enable(id).await.unwrap();
    }
    lab.tick(Utc::now()).await;
    for id in [&user_same, &user_other] {
        lab.settle(id).await;
    }
    let state = |widget: store::Widget| (widget.state, widget.grant, widget.epoch, widget.next_due, widget.failures);
    let mut before = Vec::new();
    for id in [&user_same, &user_other] {
        before.push((state(lab.widget(id).await), lab.snapshot(id).await, lab.history(id).await));
    }
    let requests = lab.requests();
    assert_eq!(requests, 2, "each enabled widget of the user's read once");
    let bs = weather_at("Weather, from B", 30, "/v1/b");
    let mut b_ids = Vec::new();
    for n in 0..3 {
        b_ids.push(draft(&lab.ws, B, &format!("b-{n}"), None, bs.clone()).await.unwrap()["widgetId"].as_str().unwrap().to_owned());
    }
    let mut events = lab.ws.changes.subscribe(None);
    for (who, same_id, other_id, theirs) in [("user", &user_same, &user_other, &users), ("agent", &b_ids[0], &b_ids[1], &bs)] {
        // The list, the versions and a version name no digest or definition of theirs.
        for input in [json!({}), json!({"widgetId": same_id}), json!({"widgetId": same_id, "version": 1})] {
            let answer = tool(&lab.ws, Some(A), tools::GET, input).await.unwrap();
            let mut found = Vec::new();
            keys(&answer, &mut found);
            assert!(!found.iter().any(|key| key == "hash" || key == "spec"), "{who}: {answer}");
            assert!(!answer.to_string().contains(&store::digest(theirs)), "{who}: {answer}");
        }
        // A's draft equal to their latest version and a different one: each a new version of A's, alike.
        let mut changed = theirs.clone();
        changed["title"] = json!(format!("{who}'s weather, changed"));
        let same = draft(&lab.ws, A, &format!("same-{who}"), Some(same_id.as_str()), theirs.clone()).await.unwrap();
        let other = draft(&lab.ws, A, &format!("other-{who}"), Some(other_id.as_str()), changed.clone()).await.unwrap();
        assert_eq!(announced(&mut events), 2, "{who}: Home is told of each");
        let shown = |answer: &Value| {
            let mut answer = answer.clone();
            answer.as_object_mut().unwrap().retain(|key, _| key != "widgetId" && key != "hash");
            answer
        };
        assert_eq!(shown(&same), shown(&other), "{who}: the same answer, whether or not the definition was theirs");
        assert_eq!((same["version"].clone(), same["hash"].clone(), other["hash"].clone()),
            (json!(2), json!(store::digest(theirs)), json!(store::digest(&changed))), "{who}: the digests of what A sent");
        for id in [same_id, other_id] {
            assert_eq!((version_count(&lab.ws, id).await, author_of(&lab.ws, id, 2).await), (2, A.to_owned()), "{who}");
        }
        // A sees its own version whole, and theirs without a digest.
        let versions = tool(&lab.ws, Some(A), tools::GET, json!({"widgetId": same_id})).await.unwrap()["versions"].clone();
        assert_eq!((versions[0]["byYou"].clone(), versions[0]["hash"].clone()), (json!(true), same["hash"].clone()), "{who}");
        assert_eq!((versions[1]["author"].clone(), versions[1]["byYou"].clone()), (json!(who), json!(false)), "{who}");
        assert!(versions[1].get("hash").is_none(), "{who}: {versions}");
        let theirs_shown = tool(&lab.ws, Some(A), tools::GET, json!({"widgetId": same_id, "version": 1})).await.unwrap()["version"].clone();
        assert!(theirs_shown.get("hash").is_none() && theirs_shown.get("spec").is_none() && theirs_shown["specHidden"].is_string(),
            "{who}: {theirs_shown}");
        let mine = tool(&lab.ws, Some(A), tools::GET, json!({"widgetId": same_id, "version": 2})).await.unwrap()["version"].clone();
        assert_eq!((mine["hash"].clone(), mine["spec"]["title"].clone()), (same["hash"].clone(), theirs["title"].clone()), "{who}");
        // Its own latest version is reused, and a retry is the same answer: no new version, nothing to tell Home.
        let again = draft(&lab.ws, A, &format!("again-{who}"), Some(same_id.as_str()), theirs.clone()).await.unwrap();
        assert_eq!(again, same, "{who}: A's own latest version");
        assert_eq!(draft(&lab.ws, A, &format!("same-{who}"), Some(same_id.as_str()), theirs.clone()).await.unwrap(), same, "{who}");
        assert_eq!((version_count(&lab.ws, same_id).await, announced(&mut events)), (2, 0), "{who}");
    }
    // At the limit, after their latest version, A's equal and different drafts are refused alike;
    // the author's own equal draft is its latest version.
    let latest = |who: &str| weather_at(&format!("{who}, take {MAX_UNENABLED_VERSIONS}"), 30, "/v1/now");
    for n in 2..=MAX_UNENABLED_VERSIONS {
        let take = weather_at(&format!("user, take {n}"), 30, "/v1/now");
        assert_eq!(user_redraft(&lab.ws, &user_full, take).await.version, n);
        let take = weather_at(&format!("agent, take {n}"), 30, "/v1/now");
        assert_eq!(draft(&lab.ws, B, &format!("b-take-{n}"), Some(b_ids[2].as_str()), take).await.unwrap()["version"], n);
    }
    announced(&mut events);
    for (who, id) in [("user", &user_full), ("agent", &b_ids[2])] {
        let equal = draft(&lab.ws, A, &format!("full-same-{who}"), Some(id.as_str()), latest(who)).await.unwrap_err();
        let other = draft(&lab.ws, A, &format!("full-other-{who}"), Some(id.as_str()), latest("other")).await.unwrap_err();
        assert_eq!((code(&equal), equal.to_string()), ("draft_limit".to_owned(), other.to_string()), "{who}: refused alike");
        assert_eq!(version_count(&lab.ws, id).await, MAX_UNENABLED_VERSIONS as usize, "{who}");
    }
    assert_eq!(user_redraft(&lab.ws, &user_full, latest("user")).await.version, MAX_UNENABLED_VERSIONS, "the user's own latest");
    let own = draft(&lab.ws, B, "b-again", Some(b_ids[2].as_str()), latest("agent")).await.unwrap();
    assert_eq!((own["version"].clone(), own["hash"].clone()), (json!(MAX_UNENABLED_VERSIONS), json!(store::digest(&latest("agent")))));
    assert_eq!(announced(&mut events), 0, "nothing new to show");
    // As before, the user's draft equal to the latest version, an Agent's included, is that version.
    assert_eq!(user_redraft(&lab.ws, &user_same, users.clone()).await.version, 2);
    // A request kept before this rule, naming the user's version (the first head of this PR could): its retry shows no digest.
    let (full, first_digest) = (user_full.clone(), store::digest(&users));
    lab.ws.stored(move |store| store::record_draft_request(&*store.db.write()?, A, "kept-before",
        &store::DraftRequest { target: Some(full.clone()), hash: first_digest, widget_id: full, version: 1 })).await.unwrap();
    let replayed = draft(&lab.ws, A, "kept-before", Some(user_full.as_str()), users.clone()).await.unwrap();
    assert!(replayed.get("hash").is_none() && replayed["version"] == 1, "{replayed}");
    // The user's enabled widgets ran on as they were, and nothing was read.
    for (n, id) in [&user_same, &user_other].into_iter().enumerate() {
        assert_eq!((state(lab.widget(id).await), lab.snapshot(id).await, lab.history(id).await), before[n], "{id}");
    }
    assert_eq!(lab.requests(), requests, "no draft read anything");
}

/// The success, retry, conflict and refusal answers of a draft, and every
/// widget_get answer, hold no key, no value read, no grant and no part of a
/// definition the Agent did not write.
#[tokio::test(flavor = "multi_thread")]
async fn no_agent_answer_holds_a_key_a_value_read_a_grant_or_the_users_url() {
    let lab = agents_lab();
    let keys = Keys::of(&lab.ws.data_dir);
    keys.put("prices-demo", PRICES, Secret::new(CANARY.into())).unwrap();
    let mut users = price("Coin");
    users["source"]["url"] = json!(format!("https://prices.example.test/v3/simple?ids=coin&token={QUERY_CANARY}"));
    let id = lab.draft(users).await;
    let grant = lab.enable(&id).await.unwrap();
    lab.tick(Utc::now()).await;
    lab.settle(&id).await;
    assert_eq!(lab.history(&id).await, [101.5], "the user's widget read its value");
    let key_version = grant.account.split_once('@').unwrap().1.to_owned();
    let mut answers = Vec::new();
    let mut mine = price("Coin, from the Agent");
    mine["source"]["url"] = json!("https://prices.example.test/v4/agent");
    let mut agents = Vec::new();
    agents.push(draft(&lab.ws, A, "mine", Some(id.as_str()), mine.clone()).await.unwrap());
    agents.push(draft(&lab.ws, A, "mine", Some(id.as_str()), mine).await.unwrap());
    let errors = [
        draft(&lab.ws, A, "mine", Some(id.as_str()), price("Coin, changed")).await.unwrap_err(),
        draft(&lab.ws, A, "bad", Some(id.as_str()), json!({"spec":1,"title":"Coin","intervalMinutes":15,"size":"wide",
            "source":{"type":"http","url":"https://127.0.0.1/v4/agent","secretHeaders":{"x-api-key":"prices-demo"}},
            "display":{"metrics":[{"label":"Coin","path":"/coin/usd"}]}})).await.unwrap_err(),
        tool(&lab.ws, Some(A), tools::GET, json!({"widgetId":"w-none"})).await.unwrap_err(),
    ];
    answers.extend(errors.iter().map(ToString::to_string));
    for input in [json!({}), json!({"widgetId": id}), json!({"widgetId": id, "version": 1}), json!({"widgetId": id, "version": 2})] {
        agents.push(tool(&lab.ws, Some(A), tools::GET, input).await.unwrap());
    }
    for answer in &agents {
        assert_no_data(answer);
        answers.push(answer.to_string());
    }
    for answer in &answers {
        for absent in [CANARY, QUERY_CANARY, key_version.as_str(), "101.5", "/v3/simple"] {
            assert!(!answer.contains(absent), "{absent} is not in {answer}");
        }
    }
    let listed = &agents[2]["widgets"][0];
    assert_eq!((listed["state"].clone(), listed["enabledVersion"].clone(), listed["latestVersion"].clone(), listed["createdBy"].clone(),
        listed["byYou"].clone()), (json!("active"), json!(1), json!(2), json!("user"), json!(false)));
    let versions = &agents[3]["versions"];
    assert_eq!((versions[0]["author"].clone(), versions[0]["byYou"].clone(), versions[1]["enabled"].clone()),
        (json!("agent"), json!(true), json!(true)));
    assert_eq!(versions[1]["needs"], json!({"hosts":[PRICES],"secretSlots":["prices-demo"],"requestsPerDay":96}));
    // The user's definition is not shown; the Agent's own is.
    assert!(agents[4]["version"]["spec"].is_null() && agents[4]["version"]["specHidden"].is_string(), "{}", agents[4]);
    assert_eq!(agents[5]["version"]["spec"]["title"], "Coin, from the Agent");
}

/// The guide's examples (references/widgets.md): each definition parses, and
/// drafting it answers the needs the guide writes after it.
#[tokio::test(flavor = "multi_thread")]
async fn the_guides_examples_draft_as_the_guide_says() {
    let guide = include_str!("../../../.agents/skills/yuzuno/references/widgets.md");
    let blocks: Vec<Value> = guide.split("```json\n").skip(1).map(|rest| serde_json::from_str(rest.split("```").next().unwrap()).unwrap())
        .collect();
    assert_eq!(blocks.len(), 10, "weather, price, usage, weather by city and a price range by code, each with its needs");
    let lab = agents_lab();
    for (n, pair) in blocks.chunks(2).enumerate() {
        let (definition, needs) = (&pair[0], &pair[1]);
        spec::parse(definition).unwrap();
        let drafted = draft(&lab.ws, A, &format!("example-{n}"), None, definition.clone()).await.unwrap();
        assert_eq!(&drafted["needs"], needs, "{definition}");
        assert_eq!(drafted["kind"], definition["source"]["type"]);
    }
    assert_eq!(lab.requests(), 0, "drafting the examples read nothing");
}

/// The guide's page example (spec 3, references/widgets.md "Places the user
/// chooses"), written as text with its page shortened: once its page is
/// whole it parses and drafts, its page given only the fields it names and
/// its list's numbers taken by its source alone.
#[tokio::test(flavor = "multi_thread")]
async fn the_guides_page_example_drafts_once_its_page_is_whole() {
    let guide = include_str!("../../../.agents/skills/yuzuno/references/widgets.md");
    let section = guide.split("### Places the user chooses").nth(1).unwrap();
    let text = section.split("```text\n").nth(1).unwrap().split("```").next().unwrap();
    let mut definition: Value = serde_json::from_str(text).unwrap();
    assert_eq!(definition["spec"], 3);
    let html = definition["view"]["html"].as_str().unwrap().replace('…', "");
    definition["view"]["html"] = json!(html);
    spec::parse(&definition).unwrap();
    let lab = agents_lab();
    let drafted = draft(&lab.ws, A, "page-example", None, definition.clone()).await.unwrap();
    assert_eq!(drafted["needs"]["view"]["fields"], json!(["days", "now"]), "{}", drafted["needs"]);
    assert_eq!(drafted["needs"]["view"]["bytes"], json!(html.len()));
    assert_eq!(drafted["needs"]["choices"], json!({"places": {"searchHost": "geocoding.weather.example.com", "sends": ["lat", "lon"],
        "shows": ["country", "name", "region"], "max": 8}}));
    assert_eq!(lab.requests(), 0, "drafting it read nothing");
}
