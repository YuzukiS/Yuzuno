//! YN-258: /api/health and the diagnostics reports while Core is busy, through
//! the router as clients reach them.
use crate::{updates::controller::{Blocker, Controller, Runtime}, updates::state::{Launch, SessionRef}, workspace::Workspace};
use anyhow::Result;
use axum::{body::{to_bytes, Body}, http::{header, Request, StatusCode}, Router};
use futures_util::future::BoxFuture;
use serde_json::Value;
use std::{
    sync::{mpsc, Arc, Barrier},
    time::{Duration, Instant},
};
use tower::ServiceExt;

async fn get(app: &Router, uri: &str) -> (StatusCode, Option<String>, Value) {
    let request = Request::builder().uri(uri).header("host", "127.0.0.1:4317").header("x-yuzuno-client", "desktop").body(Body::empty()).unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let retry = response.headers().get(header::RETRY_AFTER).map(|v| v.to_str().unwrap().to_owned());
    let body = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (status, retry, serde_json::from_slice(&body).unwrap())
}

fn label<'a>(report: &'a Value, name: &str) -> Option<&'a Value> {
    report["storeJobs"]["labels"].as_array().unwrap().iter().find(|l| l["label"] == name)
}

/// A runtime of only the storage check, which waits for its barrier while
/// it has one.
struct Checking(std::sync::Mutex<Option<Arc<Barrier>>>);
impl Runtime for Checking {
    fn workspace_id(&self) -> Result<String> { Ok("unused".into()) }
    fn blockers(&self) -> Result<Vec<Blocker>> { Ok(vec![]) }
    fn sessions(&self) -> Result<Vec<SessionRef>> { Ok(vec![]) }
    fn health(&self) -> Result<Value> {
        let release = self.0.lock().unwrap().clone();
        if let Some(release) = release {
            release.wait();
        }
        Ok(serde_json::json!({"storageReady":true,"apiReady":true,"schema":1}))
    }
    fn flush(&self) -> BoxFuture<'_, Result<()>> { Box::pin(async { Ok(()) }) }
    fn detach(&self) -> BoxFuture<'_, Result<()>> { Box::pin(async { Ok(()) }) }
    fn restore<'a>(&'a self, _: &'a [SessionRef]) -> BoxFuture<'a, Result<usize>> { Box::pin(async { Ok(0) }) }
}

#[test]
fn health_and_diagnostics_answer_while_every_blocking_thread_is_held() {
    // One blocking thread, as if all of Core's were taken.
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).max_blocking_threads(1).enable_all().build().unwrap();
    runtime.block_on(async {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::new(dir.path().join("data"), "/synthetic/work".into(), "unused-codex".into()).unwrap();
        let app = crate::server::router(ws.clone(), dir.path().join("assets"));
        let (held, holding) = mpsc::channel();
        let release = Arc::new(Barrier::new(2));
        let r = release.clone();
        let holder = tokio::spawn(crate::runtime_diag::scope("test holds the pool", crate::db::blocking(move || {
            held.send(()).unwrap();
            r.wait();
            Ok(())
        })));
        holding.recv_timeout(Duration::from_secs(10)).unwrap();
        let waiter = tokio::spawn(crate::runtime_diag::scope("test waits for the pool", crate::db::blocking(|| Ok(()))));
        tokio::time::sleep(Duration::from_millis(100)).await;

        let asked = Instant::now();
        let (status, _, health) = get(&app, "/api/health").await;
        assert_eq!(status, StatusCode::OK, "{health}");
        assert_eq!((health["storageReady"].clone(), health["apiReady"].clone(), health["product"].clone()), (true.into(), true.into(), "yuzuno".into()));
        assert_eq!(health["workspaceId"], ws.store.workspace_id().unwrap());
        let (status, _, report) = get(&app, "/api/diagnostics/runtime").await;
        assert_eq!(status, StatusCode::OK, "{report}");
        let (status, _, memory) = get(&app, "/api/diagnostics/memory").await;
        assert_eq!(status, StatusCode::OK, "{memory}");
        assert!(asked.elapsed() < Duration::from_secs(2), "answered beside the full pool, not after it: {:?}", asked.elapsed());

        // Who holds the pool and who waits for it, by label, with how long.
        let jobs = &report["storeJobs"];
        assert!(jobs["running"].as_u64() >= Some(1) && jobs["queued"].as_u64() >= Some(1), "{jobs}");
        let holding = label(&report, "test holds the pool").unwrap_or_else(|| panic!("{jobs}"));
        assert_eq!((holding["running"].as_u64(), holding["queued"].as_u64()), (Some(1), Some(0)));
        let waiting = label(&report, "test waits for the pool").unwrap_or_else(|| panic!("{jobs}"));
        assert_eq!((waiting["running"].as_u64(), waiting["queued"].as_u64()), (Some(0), Some(1)));
        assert!(waiting["oldestMs"].as_u64() >= Some(100), "{waiting}");
        assert!(jobs["oldestQueued"]["ms"].as_u64() >= Some(100), "{jobs}");
        assert_eq!(report["tokio"]["available"], true);

        release.wait();
        holder.await.unwrap().unwrap();
        waiter.await.unwrap().unwrap();
        let (_, _, report) = get(&app, "/api/diagnostics/runtime").await;
        assert!(label(&report, "test holds the pool").is_none() && label(&report, "test waits for the pool").is_none(), "ended jobs leave the list: {}", report["storeJobs"]);
        // Its wait for a thread is counted under its label, with the clocks on.
        if crate::runtime_diag::cpu_enabled() {
            let waited = report["cpu"]["labels"].as_array().unwrap().iter().find(|l| l["label"] == "test waits for the pool").unwrap();
            assert!(waited["queueWaitNs"].as_u64() >= Some(100_000_000), "its wait for a thread is counted: {waited}");
            assert_eq!(waited["queueWaitMs"]["le1000"].as_u64().unwrap() + waited["queueWaitMs"]["gt1000"].as_u64().unwrap(), 1, "{waited}");
        }
    });
}

#[tokio::test]
async fn a_storage_check_that_does_not_finish_is_answered_as_not_ready_with_the_identity() {
    let dir = tempfile::tempdir().unwrap();
    let ws = Workspace::new(dir.path().join("data"), "/synthetic/work".into(), "unused-codex".into()).unwrap();
    let release = Arc::new(Barrier::new(2));
    let launch = Launch { port: 4317, data_dir: dir.path().into(), cwd: dir.path().into(), codex: "never".into() };
    let checking = Arc::new(Checking(std::sync::Mutex::new(Some(release.clone()))));
    let controller = Controller::new(None, None, launch, checking.clone(), ws.admission.clone()).unwrap();
    let app = crate::server::router_with_updates(ws.clone(), dir.path().join("assets"), 4317, Some(controller));

    let asked = Instant::now();
    let (first, second) = tokio::join!(get(&app, "/api/health"), get(&app, "/api/health"));
    // Within the budget, below the 3 s its clients wait.
    assert!(asked.elapsed() < Duration::from_secs(3), "{:?}", asked.elapsed());
    for (status, retry, body) in [first, second] {
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body}");
        assert_eq!(retry.as_deref(), Some("1"));
        assert_eq!((body["storageReady"].clone(), body["apiReady"].clone()), (false.into(), false.into()), "never ready while unknown: {body}");
        assert_eq!((body["product"].as_str(), body["application"].as_str()), (Some("yuzuno"), Some("yuzuno-next")));
        assert_eq!(body["workspaceId"], ws.store.workspace_id().unwrap(), "the identity, from memory");
        assert_eq!(body["releaseId"], "development");
        assert_eq!((body["storage"]["state"].as_str(), body["storage"]["code"].as_str()), (Some("unanswered"), Some("notFinished")), "{body}");
    }
    // The stuck check ends. Its late answer, which nobody waited for, is not
    // handed out: the next request runs a check of its own (which waits again).
    release.wait();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let (status, _, body) = get(&app, "/api/health").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "a new check that waits again: {body}");
    *checking.0.lock().unwrap() = None;
    release.wait();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let (status, retry, body) = get(&app, "/api/health").await;
    assert_eq!((status, retry), (StatusCode::OK, None), "{body}");
    assert_eq!((body["storageReady"].clone(), body["schema"].clone()), (true.into(), 1.into()));
}

#[tokio::test]
async fn a_failed_storage_check_is_not_ready_and_says_why() {
    let dir = tempfile::tempdir().unwrap();
    let ws = Workspace::new(dir.path().join("data"), "/synthetic/work".into(), "unused-codex".into()).unwrap();
    let app = crate::server::router(ws.clone(), dir.path().join("assets"));
    assert_eq!(get(&app, "/api/health").await.0, StatusCode::OK);
    ws.store.db.write().unwrap().execute_batch("DROP TABLE journal").unwrap();
    let (status, retry, body) = get(&app, "/api/health").await;
    assert_eq!((status, retry.as_deref()), (StatusCode::SERVICE_UNAVAILABLE, Some("1")), "{body}");
    assert_eq!((body["storageReady"].clone(), body["apiReady"].clone(), body["storage"]["state"].clone()), (false.into(), false.into(), "failed".into()));
    assert!(body["error"].as_str().unwrap().contains("journal"), "{body}");
    assert_eq!(body["workspaceId"], ws.store.workspace_id().unwrap());
}

/// A diagnostics report that does not end, and as many as its lane queues
/// behind it, hold only the diagnostics lane: health's storage check has a
/// thread of its own, and a real check answers from it at once.
#[tokio::test]
async fn health_answers_beside_diagnostics_reports_that_do_not_end() {
    let dir = tempfile::tempdir().unwrap();
    let ws = Workspace::new(dir.path().join("data"), "/synthetic/work".into(), "unused-codex".into()).unwrap();
    let app = crate::server::router(ws.clone(), dir.path().join("assets"));
    // A report that does not end, holding the diagnostics thread.
    let (started, running) = mpsc::channel();
    let release = Arc::new(Barrier::new(2));
    let r = release.clone();
    let stuck = ws.diagnostics.submit(move || {
        started.send(()).unwrap();
        r.wait();
    }).unwrap();
    running.recv_timeout(Duration::from_secs(10)).unwrap();

    // A real report behind it is told so within its wait, not left to hang.
    let asked = Instant::now();
    let (status, retry, report) = get(&app, "/api/diagnostics/runtime").await;
    assert_eq!((status, retry.as_deref(), report["code"].as_str()), (StatusCode::SERVICE_UNAVAILABLE, Some("1"), Some("notFinished")), "{report}");
    assert!(asked.elapsed() < Duration::from_secs(3), "{:?}", asked.elapsed());
    // More, until the lane queues no more.
    let mut queued = Vec::new();
    while let Ok(answer) = ws.diagnostics.submit(|| ()) {
        queued.push(answer);
    }
    let (status, _, report) = get(&app, "/api/diagnostics/memory").await;
    assert_eq!((status, report["code"].as_str()), (StatusCode::SERVICE_UNAVAILABLE, Some("laneFull")), "{report}");

    // Health still runs a real storage check, on its own thread, and is
    // ready at once; several at a time share it.
    let asked = Instant::now();
    let (first, second) = tokio::join!(get(&app, "/api/health"), get(&app, "/api/health"));
    for (status, retry, health) in [first, second] {
        assert_eq!((status, retry), (StatusCode::OK, None), "{health}");
        assert_eq!((health["storageReady"].clone(), health["apiReady"].clone()), (true.into(), true.into()), "{health}");
        assert_eq!(health["workspaceId"], ws.store.workspace_id().unwrap());
    }
    assert!(asked.elapsed() < crate::health::WAIT, "not after the stuck report: {:?}", asked.elapsed());

    // Once the report ends, the lane serves the rest and reports again.
    release.wait();
    stuck.await.unwrap();
    for answer in queued {
        answer.await.unwrap();
    }
    assert_eq!(get(&app, "/api/diagnostics/memory").await.0, StatusCode::OK);
}
