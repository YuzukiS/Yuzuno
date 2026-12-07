//! Expensive reads that a client may give up on (YN-258).
//!
//! Store work runs on Tokio's blocking pool, and a job that started runs to
//! its end even when its caller has gone (`db`). Every API request runs in a
//! task of its own (`server::run_to_completion`), so a write, an approval's
//! reply, a receipt or an update is never left half-done by a client that
//! went away. That is right for operations, but a few routes are only a view
//! a client asked for: the Workspace, a conversation's window, a search, a
//! page of inputs, one Turn's or Item's full values, the catch-up list. A
//! client polls them, may time out (the web page's 10 s), and asks again.
//! Without a bound, a burst of them can take every blocking thread, and work
//! that has to run (writes, Agents' events) waits behind views nobody reads.
//!
//! Those routes, and only those, read through [`Reads::read`]:
//!
//! - at most [`PERMITS`] of them hold a permit at once: waiting for a
//!   blocking thread or running on one. The rest of the pool stays for
//!   writes, Agents' own work and everything else;
//! - one that has no permit after [`WAIT`] is answered `read_busy`
//!   (503, `Retry-After`), not queued without end;
//! - one whose client left before it started is not started, while it waits
//!   for a permit or for a blocking thread.
//!
//! A read that started finishes: nothing here stops store work half-way,
//! and one that gives up waiting for a record lock (`SnapshotWait`) does so
//! before it holds it. What each listed read may write, checked one by one,
//! is never something a person asked for:
//!
//! - the Workspace: nothing.
//! - an Agent's detail (its window), a search, a page of inputs, one Turn's
//!   or Item's full values or original: an active Agent's streamed output,
//!   already held in memory, written to its rows first; and for the window,
//!   the search and the inputs, the window index's missing rows
//!   (`record_rows::window::fill`).
//! - the catch-up list: held output too, through `Store::turn` for each
//!   completion it lists, whose record lock it waits for without a bound
//!   (one of the reads YN-258 r6 leaves unbounded).
//!
//! The store's own tick (`Store::stream_tick`) and its close (`Store::flush`)
//! write held output whether a read does or not, and the next read fills a
//! missing index row: skipping a read loses neither (reads_tests.rs).
//!
//! One Core process serves one Workspace, and each Workspace has its own
//! permits, so the bound is the process's (tests open many Workspaces in one
//! process, each with its own).

use std::{
    future::Future,
    sync::{atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering}, Arc},
    time::Duration,
};

use anyhow::Result;
use serde_json::{json, Value};
use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore};

use crate::store::Store;

/// Listed reads holding a blocking thread, or waiting for one, at once: half
/// of the pool (`db::MAX_BLOCKING_THREADS`), so a burst of views leaves the
/// other half to everything that must run.
pub const PERMITS: usize = crate::db::MAX_BLOCKING_THREADS / 2;

/// How long a listed read waits for a permit before it is answered
/// `read_busy`: as long as a started read waits for a write (`SNAPSHOT_WAIT`,
/// SQLite's own `BUSY_TIMEOUT`), and well inside the web page's 10 s.
pub const WAIT: Duration = crate::store::SNAPSHOT_WAIT;

/// `Retry-After` of a `read_busy` answer: the web page's first busy pause
/// (`read-pacing.ts`), after the read already waited `WAIT`.
pub const RETRY_AFTER_SECONDS: u64 = 1;

/// A listed read that found no permit in time. Retryable.
#[derive(Debug)]
pub struct ReadBusy;
impl std::fmt::Display for ReadBusy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Core is busy with other reads; try again shortly")
    }
}
impl std::error::Error for ReadBusy {}

/// A listed read whose client left before it started. Nobody reads the answer.
#[derive(Debug)]
pub struct ClientLeft;
impl std::fmt::Display for ClientLeft {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "The client left before this read started")
    }
}
impl std::error::Error for ClientLeft {}

/// Whether the client of the request being served is still waiting.
#[derive(Clone, Default)]
pub struct Client(Arc<ClientState>);

#[derive(Default)]
struct ClientState {
    left: AtomicBool,
    leaves: Notify,
}

impl Client {
    pub fn left(&self) -> bool {
        self.0.left.load(Ordering::Acquire)
    }

    /// Ends once the client has left.
    async fn leaves(&self) {
        loop {
            // Created before the check, so a leave between the two still wakes it.
            let leaves = self.0.leaves.notified();
            if self.left() {
                return;
            }
            leaves.await;
        }
    }
}

/// Held by the future that answers the client: dropped before it is
/// `answered` (hyper dropped the request: the client went away), it says
/// the client left.
pub struct Waiting(Option<Client>);

impl Waiting {
    pub fn new(client: Client) -> Self {
        Self(Some(client))
    }

    pub fn answered(mut self) {
        self.0 = None;
    }
}

impl Drop for Waiting {
    fn drop(&mut self) {
        if let Some(client) = self.0.take() {
            client.0.left.store(true, Ordering::Release);
            client.0.leaves.notify_waiters();
        }
    }
}

tokio::task_local! {
    static CLIENT: Client;
}

/// Runs `future` (a request's handler) as serving `client`, so the listed
/// reads it makes can tell when that client left.
pub async fn serving<F: Future>(client: Client, future: F) -> F::Output {
    CLIENT.scope(client, future).await
}

/// A Workspace's permits for listed reads and what they did.
pub struct Reads {
    permits: Arc<Semaphore>,
    waiting: AtomicUsize,
    started: AtomicU64,
    busy: AtomicU64,
    left: AtomicU64,
}

impl Default for Reads {
    fn default() -> Self {
        Self {
            permits: Arc::new(Semaphore::new(PERMITS)),
            waiting: AtomicUsize::new(0),
            started: AtomicU64::new(0),
            busy: AtomicU64::new(0),
            left: AtomicU64::new(0),
        }
    }
}

impl Reads {
    /// A listed read's store work, on the blocking pool once it has a permit;
    /// see the module. Its errors include [`ReadBusy`] and [`ClientLeft`].
    pub(crate) async fn read<T: Send + 'static>(
        &self,
        ws: &crate::workspace::Workspace,
        job: impl FnOnce(&Store) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let client = CLIENT.try_with(Client::clone).ok();
        let permit = self.permit(client.as_ref()).await?;
        // The permit goes with the job: held while it waits for a thread and
        // runs, and released only once it ended, even if the handler left.
        let (started, left) = (Arc::new(AtomicBool::new(false)), client);
        let ran = started.clone();
        let answer = ws.stored(move |store| {
            let _permit = permit;
            if left.as_ref().is_some_and(Client::left) {
                return Err(ClientLeft.into());
            }
            ran.store(true, Ordering::Release);
            job(store)
        }).await;
        if started.load(Ordering::Acquire) {
            self.started.fetch_add(1, Ordering::Relaxed);
        } else if answer.as_ref().err().is_some_and(|error| error.is::<ClientLeft>()) {
            self.left.fetch_add(1, Ordering::Relaxed);
        }
        answer
    }

    async fn permit(&self, client: Option<&Client>) -> Result<OwnedSemaphorePermit> {
        if client.is_some_and(Client::left) {
            self.left.fetch_add(1, Ordering::Relaxed);
            return Err(ClientLeft.into());
        }
        self.waiting.fetch_add(1, Ordering::Relaxed);
        let leaves = async {
            match client {
                Some(client) => client.leaves().await,
                None => std::future::pending().await,
            }
        };
        let taken = tokio::select! {
            biased;
            permit = self.permits.clone().acquire_owned() => Ok(permit.expect("the permits are never closed")),
            () = leaves => {
                self.left.fetch_add(1, Ordering::Relaxed);
                Err(ClientLeft.into())
            }
            () = tokio::time::sleep(WAIT) => {
                self.busy.fetch_add(1, Ordering::Relaxed);
                Err(ReadBusy.into())
            }
        };
        self.waiting.fetch_sub(1, Ordering::Relaxed);
        taken
    }

    /// What `/api/diagnostics/runtime` shows as `reads`.
    pub fn report(&self) -> Value {
        json!({
            "permits": PERMITS,
            "held": PERMITS - self.permits.available_permits(),
            "waiting": self.waiting.load(Ordering::Relaxed),
            "started": self.started.load(Ordering::Relaxed),
            "busy": self.busy.load(Ordering::Relaxed),
            "clientLeft": self.left.load(Ordering::Relaxed),
            "waitMs": WAIT.as_millis() as u64,
            "note": "The reads a client may give up on (the Workspace, a conversation's window, search and inputs, \
full values, catch-up): permits held now and reads waiting for one now; since startedAt, how many started, \
were answered read_busy after waitMs, or were not started as their client left.",
        })
    }
}

#[cfg(test)]
#[path = "reads_tests.rs"]
mod router_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::Instant;

    fn all_held(reads: &Reads) -> OwnedSemaphorePermit {
        reads.permits.clone().try_acquire_many_owned(PERMITS as u32).unwrap()
    }

    #[test]
    fn half_the_blocking_pool_and_the_snapshot_wait() {
        assert_eq!(PERMITS, 16);
        assert_eq!(WAIT, Duration::from_secs(3));
    }

    #[tokio::test(start_paused = true)]
    async fn a_read_that_finds_no_permit_in_its_wait_is_busy() {
        let reads = Reads::default();
        let _held = all_held(&reads);
        let start = Instant::now();
        let error = reads.permit(None).await.unwrap_err();
        assert!(error.is::<ReadBusy>(), "{error}");
        assert_eq!(start.elapsed(), WAIT);
        let report = reads.report();
        assert_eq!((report["busy"].as_u64(), report["waiting"].as_u64(), report["held"].as_u64()), (Some(1), Some(0), Some(PERMITS as u64)));
    }

    #[tokio::test(start_paused = true)]
    async fn a_permit_freed_within_the_wait_is_taken() {
        let reads = Reads::default();
        let held = all_held(&reads);
        tokio::spawn(async move {
            tokio::time::sleep(WAIT - Duration::from_millis(1)).await;
            drop(held);
        });
        let start = Instant::now();
        let permit = reads.permit(None).await.unwrap();
        assert!(start.elapsed() < WAIT);
        assert_eq!(reads.report()["held"], 1);
        drop(permit);
        assert_eq!(reads.report()["held"], 0);
        assert_eq!(reads.report()["busy"], 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_client_that_leaves_while_its_read_waits_for_a_permit_is_let_go_at_once() {
        let reads = Arc::new(Reads::default());
        let _held = all_held(&reads);
        let client = Client::default();
        let waiting = Waiting::new(client.clone());
        let asking = {
            let reads = reads.clone();
            tokio::spawn(async move { reads.permit(Some(&client)).await.map(drop) })
        };
        while reads.report()["waiting"] != 1 {
            tokio::task::yield_now().await;
        }
        let start = Instant::now();
        drop(waiting);
        let error = asking.await.unwrap().unwrap_err();
        assert!(error.is::<ClientLeft>(), "{error}");
        assert_eq!(start.elapsed(), Duration::ZERO);
        let report = reads.report();
        assert_eq!((report["clientLeft"].as_u64(), report["waiting"].as_u64(), report["held"].as_u64()), (Some(1), Some(0), Some(PERMITS as u64)));
    }

    #[tokio::test]
    async fn a_client_that_left_before_its_read_asked_takes_no_permit() {
        let reads = Reads::default();
        let client = Client::default();
        drop(Waiting::new(client.clone()));
        assert!(client.left());
        assert!(reads.permit(Some(&client)).await.unwrap_err().is::<ClientLeft>());
        assert_eq!(reads.report()["held"], 0);
        assert_eq!(reads.report()["clientLeft"], 1);
    }

    #[test]
    fn an_answered_client_never_left() {
        let client = Client::default();
        Waiting::new(client.clone()).answered();
        assert!(!client.left());
    }
}
