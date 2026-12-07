//! YN-258: the reads a client may give up on, through the router as clients
//! reach them.
use super::{PERMITS, WAIT};
use crate::workspace::Workspace;
use axum::{body::{to_bytes, Body}, http::{header, Request, StatusCode}, Router};
use serde_json::{json, Value};
use std::{
    sync::{mpsc, Arc, Barrier},
    time::{Duration, Instant},
};
use tower::ServiceExt;

/// Long enough for any step here on a slow runner; never reached when it works.
const PATIENCE: Duration = Duration::from_secs(20);

fn request(method: &str, uri: &str, body: Option<Value>) -> Request<Body> {
    let request = Request::builder().method(method).uri(uri)
        .header("host", "127.0.0.1:4317").header("x-yuzuno-client", "desktop");
    match body {
        Some(body) => request.header("content-type", "application/json").body(Body::from(body.to_string())),
        None => request.body(Body::empty()),
    }.unwrap()
}

async fn send(app: &Router, request: Request<Body>) -> (StatusCode, Option<String>, Value) {
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let retry = response.headers().get(header::RETRY_AFTER).map(|v| v.to_str().unwrap().to_owned());
    let body = to_bytes(response.into_body(), 1 << 22).await.unwrap();
    (status, retry, serde_json::from_slice(&body).unwrap_or(Value::Null))
}

fn workspace(dir: &tempfile::TempDir) -> Arc<Workspace> {
    Workspace::new(dir.path().join("data"), "/synthetic/work".into(), "unused-codex".into()).unwrap()
}

/// Agent "a", working, with output streamed and held in memory but not
/// written to its rows yet: what the listed reads that settle a record
/// write down first.
fn streaming(ws: &Workspace) {
    let agent: crate::model::AgentDetail = serde_json::from_value(json!({"agent":{"id":"a","name":"a","cwd":"/synthetic/work",
        "model":"m","color":"sage","threadId":"thread","status":"working","createdAt":"","updatedAt":"","unreadCount":0,
        "pendingCount":0,"lastSeq":0,"reviewedSeq":0},"turns":[{"id":"t","status":"inProgress","items":[]}],"pending":[],"artifacts":[]})).unwrap();
    ws.store.insert(&agent).unwrap();
    let (kind, data) = ("item/agentMessage/delta", json!({"turnId":"t","itemId":"reply","delta":"streamed words"}));
    ws.store.record_stream("a", crate::store::route(kind, &data), kind, &data).unwrap();
    assert_eq!((unwritten(ws), written(ws)), (Some(true), false));
}

/// Whether Agent "a" has streamed output its rows lack (None: not held).
fn unwritten(ws: &Workspace) -> Option<bool> {
    ws.store.held_agents().into_iter().find(|held| held.id == "a").map(|held| held.unwritten)
}

/// Whether Agent "a"'s rows, read as they are, hold its streamed words.
fn written(ws: &Workspace) -> bool {
    let turn = crate::record_rows::load_turn(&ws.store.db.read().unwrap(), "a", "t", true).unwrap();
    turn.is_some_and(|turn| turn.to_string().contains("streamed words"))
}

async fn until(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + PATIENCE;
    while !done() {
        assert!(Instant::now() < deadline, "never: {what}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn listed_reads_without_a_permit_are_busy_after_their_wait_while_writes_and_health_go_on() {
    let dir = tempfile::tempdir().unwrap();
    let ws = workspace(&dir);
    let app = crate::server::router(ws.clone(), dir.path().join("assets"));
    // As if PERMITS listed reads held every permit.
    let held = ws.reads.permits.clone().try_acquire_many_owned(PERMITS as u32).unwrap();

    let start = Instant::now();
    let (workspace_read, catchup, project, health) = tokio::join!(
        send(&app, request("GET", "/api/workspace", None)),
        send(&app, request("GET", "/api/catchup", None)),
        send(&app, request("POST", "/api/projects", Some(json!({"name":"Synthetic project"})))),
        send(&app, request("GET", "/api/health", None)),
    );
    let waited = start.elapsed();
    for (status, retry, body) in [workspace_read, catchup] {
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body}");
        assert_eq!(retry.as_deref(), Some("1"));
        assert_eq!(body["code"], "read_busy");
    }
    assert!(waited >= WAIT && waited < WAIT + PATIENCE, "{waited:?}");
    // Not listed: a write and the health check do not wait for these permits.
    assert_eq!(project.0, StatusCode::OK, "{}", project.2);
    assert_eq!(project.2["name"], "Synthetic project");
    assert_eq!(health.0, StatusCode::OK, "{}", health.2);
    let report = ws.reads.report();
    assert_eq!((report["busy"].as_u64(), report["started"].as_u64(), report["held"].as_u64()), (Some(2), Some(0), Some(PERMITS as u64)));

    drop(held);
    let (status, _, body) = send(&app, request("GET", "/api/workspace", None)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["projects"].as_array().unwrap().iter().any(|p| p["name"] == "Synthetic project"), "{body}");
    let report = ws.reads.report();
    assert_eq!((report["started"].as_u64(), report["held"].as_u64()), (Some(1), Some(0)));
    // runtime diagnostics show the same counts.
    let (_, _, runtime) = send(&app, request("GET", "/api/diagnostics/runtime", None)).await;
    assert_eq!(runtime["reads"]["busy"], 2);
    assert_eq!(runtime["reads"]["permits"], PERMITS);
}

#[test]
fn a_listed_read_whose_client_left_while_it_waited_for_a_blocking_thread_is_not_started() {
    // One blocking thread, as if all of Core's were taken.
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).max_blocking_threads(1).enable_all().build().unwrap();
    runtime.block_on(async {
        let dir = tempfile::tempdir().unwrap();
        let ws = workspace(&dir);
        let app = crate::server::router(ws.clone(), dir.path().join("assets"));
        streaming(&ws);
        let (held, holding) = mpsc::channel();
        let release = Arc::new(Barrier::new(2));
        let r = release.clone();
        let holder = tokio::spawn(crate::db::blocking(move || {
            held.send(()).unwrap();
            r.wait();
            Ok(())
        }));
        holding.recv_timeout(PATIENCE).unwrap();

        // The read, which would write the held output down first, takes a
        // permit and waits for the one thread.
        let client = tokio::spawn({
            let app = app.clone();
            async move { app.oneshot(request("GET", "/api/agents/a/conversation/search?q=words", None)).await }
        });
        until("the read holds a permit", || ws.reads.report()["held"] == 1).await;
        // Its client goes away: hyper drops the request's future.
        client.abort();
        assert!(client.await.unwrap_err().is_cancelled());

        release.wait();
        holder.await.unwrap().unwrap();
        until("the read is skipped", || ws.reads.report()["clientLeft"] == 1).await;
        let report = ws.reads.report();
        assert_eq!((report["held"].as_u64(), report["started"].as_u64()), (Some(0), Some(0)), "{report}");
        // It wrote nothing and dropped nothing: the output is still held,
        // and the store's own tick writes it down.
        assert_eq!((unwritten(&ws), written(&ws)), (Some(true), false));
        ws.store.stream_tick(Duration::ZERO);
        assert!(written(&ws));

        // The next client's read starts and answers.
        let (status, _, body) = send(&app, request("GET", "/api/catchup", None)).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(ws.reads.report()["started"], 1);
    });
}

/// The listed reads that write streamed output down first wait for the
/// Agent's record lock only as long as a snapshot read does: a write that
/// keeps it longer answers them `record_busy`, retryable, rather than
/// holding their blocking threads (YN-258 r6).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn listed_reads_give_up_on_a_record_lock_held_past_the_snapshot_wait() {
    let dir = tempfile::tempdir().unwrap();
    let ws = workspace(&dir);
    let app = crate::server::router(ws.clone(), dir.path().join("assets"));
    streaming(&ws);
    let busy = ws.store.busy_for_test("a");
    let start = Instant::now();
    let (search, inputs, payload) = tokio::join!(
        send(&app, request("GET", "/api/agents/a/conversation/search?q=words", None)),
        send(&app, request("GET", "/api/agents/a/conversation/inputs", None)),
        send(&app, request("GET", "/api/agents/a/turns/t/payload", None)),
    );
    let waited = start.elapsed();
    for (route, (status, _, body)) in [("search", search), ("inputs", inputs), ("payload", payload)] {
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{route}: {body}");
        assert_eq!(body["code"], "record_busy", "{route}: {body}");
    }
    assert!(waited < WAIT + PATIENCE, "{waited:?}");
    // They gave up before the record lock: nothing written, nothing dropped.
    assert_eq!((unwritten(&ws), written(&ws)), (Some(true), false));
    drop(busy);
    let (status, _, body) = send(&app, request("GET", "/api/agents/a/conversation/search?q=words", None)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(written(&ws), "the read that started wrote the output down first");
}
