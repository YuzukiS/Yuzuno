//! `/api/health` while Core is busy (YN-258).
//!
//! Its answer has two parts, kept apart:
//!
//! - **Identity** (`product`, `application`, `workspaceId`, `releaseId`,
//!   `version`) comes from memory: the Workspace's identifier is read once
//!   when its store opens and never changes. It never waits for a thread.
//! - **Storage readiness** (`storageReady`, `apiReady`, `schema`) is a real
//!   check of the Workspace's database: its schema, its identity row and its
//!   agents and journal tables (`updates::lifecycle::storage_ready`). It runs
//!   on the Workspace's own health thread (`StorageCheck`), never on Tokio's
//!   blocking pool nor behind a diagnostics report (which has a lane of its
//!   own), one check at a time: requests that come while it runs share it
//!   rather than queue more.
//!
//! The check proven within `WAIT` answers 200 with both parts, as before. A
//! check that failed, or has not finished within `WAIT`, answers 503 with the
//! identity, `storageReady:false`, `apiReady:false` and what is known
//! (`storage.state`), and `Retry-After`. No client takes a 503 for ready,
//! nor its identity for proof of which Core answered: desktop and phone apps
//! open a Core only on a 2xx, an update's helper waits for `storageReady`
//! and `apiReady` to be true, and `updates::start::probe` takes an
//! unanswered check for a Core that has not answered and any other 503 for
//! no Core, so a start or stop never acts on it.
use futures_util::{future::Shared, FutureExt};
use serde_json::{json, Value};
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio::sync::oneshot;

/// How long a health request waits for the storage check. Below the
/// shortest client timeout, 3 s (`updates::start::client`, the update
/// helper's health reads), so a check that has not finished is answered as
/// such rather than as a timeout; desktop and phone apps wait 4 s.
pub const WAIT: Duration = Duration::from_secs(2);
/// What a not-ready answer suggests before asking again, in seconds.
pub const RETRY_AFTER_SECONDS: u64 = 1;

type Answer = Shared<oneshot::Receiver<Result<Value, String>>>;

/// One Workspace's storage check in flight, if any, and the lane it runs
/// on: that Workspace's own thread, started at its first check, which ends
/// with the Workspace. A check stuck on one Workspace's storage holds no
/// other's.
pub struct StorageCheck {
    lane: crate::lane::Lane,
    running: Mutex<Option<(Instant, Answer)>>,
}

impl Default for StorageCheck {
    fn default() -> Self {
        // One at a time: a check is queued only once the last one ended.
        Self { lane: crate::lane::Lane::new("yz-health", 1), running: Mutex::default() }
    }
}

/// What the storage check says.
#[derive(Debug)]
pub enum Storage {
    /// It passed; its fields (`storageReady`, `apiReady`, `schema`).
    Ready(Value),
    /// It answered with this failure.
    Failed(String),
    /// No answer yet: the lane's code (`lane::Unanswered::code`), and how
    /// long the check it waited for had been running.
    Unanswered { code: &'static str, running: Duration },
}

impl StorageCheck {
    /// The result of a check that runs `check` on the health lane: the one
    /// already running, or a new one when none is.
    pub async fn check(&self, check: impl FnOnce() -> anyhow::Result<Value> + Send + 'static) -> Storage {
        let (since, answer) = {
            let mut running = self.running.lock().unwrap();
            // Polled once here: one that finished while nobody waited is
            // not handed out again, however long ago that was.
            match running.as_ref().filter(|(_, answer)| answer.clone().now_or_never().is_none()) {
                Some((since, answer)) => (*since, answer.clone()),
                None => match self.lane.submit(move || check().map_err(|error| format!("{error:#}"))) {
                    Ok(answered) => {
                        let started = (Instant::now(), answered.shared());
                        *running = Some(started.clone());
                        started
                    }
                    Err(unanswered) => return Storage::Unanswered { code: unanswered.code(), running: Duration::ZERO },
                },
            }
        };
        match tokio::time::timeout(WAIT, answer).await {
            Ok(Ok(Ok(ready))) => Storage::Ready(ready),
            Ok(Ok(Err(error))) => Storage::Failed(error),
            Ok(Err(_)) => Storage::Unanswered { code: crate::lane::Unanswered::Failed.code(), running: since.elapsed() },
            Err(_) => Storage::Unanswered { code: crate::lane::Unanswered::Late.code(), running: since.elapsed() },
        }
    }
}

/// The answer's status and body: `identity` with the storage check's result.
pub fn answer(mut identity: Value, storage: Storage) -> (bool, Value) {
    let fields = match storage {
        Storage::Ready(ready) => {
            if let (Some(answer), Some(ready)) = (identity.as_object_mut(), ready.as_object()) {
                answer.extend(ready.clone());
            }
            return (true, identity);
        }
        Storage::Failed(error) => json!({
            "error": error,
            "storage": {"state": "failed", "detail": error},
        }),
        Storage::Unanswered { code, running } => json!({
            "storage": {
                "state": "unanswered",
                "code": code,
                "checkRunningMs": running.as_millis() as u64,
                "detail": format!("The storage check gave no answer within {} s; whether storage is ready is unknown", WAIT.as_secs()),
            },
        }),
    };
    identity["storageReady"] = json!(false);
    identity["apiReady"] = json!(false);
    if let (Some(answer), Some(fields)) = (identity.as_object_mut(), fields.as_object()) {
        answer.extend(fields.clone());
    }
    (false, identity)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Barrier,
    };

    #[tokio::test]
    async fn requests_during_a_check_share_it_and_a_stuck_one_is_answered_as_unknown() {
        let check = Arc::new(StorageCheck::default());
        assert!(matches!(check.check(|| Ok(json!({"storageReady": true}))).await, Storage::Ready(_)));
        let runs = Arc::new(AtomicUsize::new(0));
        let release = Arc::new(Barrier::new(2));
        let (r, n) = (release.clone(), runs.clone());
        let started = Instant::now();
        let first = {
            let check = check.clone();
            tokio::spawn(async move {
                check.check(move || {
                    n.fetch_add(1, Ordering::SeqCst);
                    r.wait();
                    Ok(json!({"storageReady": true}))
                }).await
            })
        };
        tokio::time::sleep(Duration::from_millis(50)).await;
        // Joins the stuck check instead of queueing its own.
        let n = runs.clone();
        let second = check.check(move || {
            n.fetch_add(1, Ordering::SeqCst);
            Ok(json!({"storageReady": true}))
        }).await;
        let first = first.await.unwrap();
        for answer in [&first, &second] {
            assert!(matches!(answer, Storage::Unanswered { code: "notFinished", .. }), "{answer:?}");
        }
        assert!(started.elapsed() < WAIT * 2, "each waits its budget once, together");
        let Storage::Unanswered { running, .. } = second else { unreachable!() };
        assert!(running >= Duration::from_millis(50), "how long the shared check had run: {running:?}");
        assert_eq!(runs.load(Ordering::SeqCst), 1, "one check ran, not one per request");
        release.wait();
        // Once it ended, the next request starts a fresh check, not the
        // stuck one's late answer that nobody waited for.
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(matches!(check.check(|| Ok(json!({"storageReady": true, "schema": 1}))).await, Storage::Ready(v) if v["schema"] == 1));
        assert_eq!(runs.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn only_a_passed_check_answers_ready() {
        let identity = || json!({"product": "yuzuno", "workspaceId": "w-1"});
        let (ok, body) = answer(identity(), Storage::Ready(json!({"storageReady": true, "apiReady": true, "schema": 9})));
        assert!(ok);
        assert_eq!((body["storageReady"].clone(), body["apiReady"].clone(), body["schema"].clone(), body["workspaceId"].clone()), (json!(true), json!(true), json!(9), json!("w-1")));
        for storage in [Storage::Failed("Workspace schema differs".into()), Storage::Unanswered { code: "notFinished", running: Duration::from_secs(3) }] {
            let (ok, body) = answer(identity(), storage);
            assert!(!ok);
            // Never ready while not proven; the desktop, phone and update
            // helper also read the status.
            assert_eq!((body["storageReady"].clone(), body["apiReady"].clone()), (json!(false), json!(false)), "{body}");
            assert_eq!(body["product"], "yuzuno", "the identity stays");
            assert_eq!(body["workspaceId"], "w-1");
        }
    }
}

#[cfg(test)]
#[path = "health_tests.rs"]
mod router_tests;
