//! Lanes of their own (YN-258): a named thread apart from Tokio's blocking
//! pool, for the few reads that must still answer while that pool is full:
//! /api/health's storage check and the diagnostics reports.
//!
//! A lane is one thread and a bounded queue; the thread starts with the
//! lane's first job and ends when the lane is dropped. A job asked for while the queue
//! is full is refused at once (`Unanswered::Full`): nothing queues without
//! limit, and no request ever starts a thread of its own. Whoever asks waits
//! at most its budget (`Unanswered::Late`). A thread cannot be interrupted,
//! so a job its caller stopped waiting for still runs, and the lane takes
//! the next one only after it; its callers learn that from their budget, not
//! from a thread that hangs with them.
use std::{
    panic::AssertUnwindSafe,
    sync::{mpsc, Mutex, OnceLock},
    time::Duration,
};
use tokio::sync::oneshot;

type Job = Box<dyn FnOnce() + Send>;

/// Why a lane gave no answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unanswered {
    /// Its queue was full: the job was not queued.
    Full,
    /// Queued or running, but not finished within the budget.
    Late,
    /// The job panicked, or the lane's thread could not be started.
    Failed,
}

impl Unanswered {
    /// The word health and diagnostics answers use for it.
    pub fn code(self) -> &'static str {
        match self {
            Unanswered::Full => "laneFull",
            Unanswered::Late => "notFinished",
            Unanswered::Failed => "failed",
        }
    }
}

pub struct Lane {
    name: &'static str,
    capacity: usize,
    /// None when its thread could not be started.
    sender: OnceLock<Option<Mutex<mpsc::SyncSender<Job>>>>,
}

/// A Workspace's lane for `/api/diagnostics/runtime` and
/// `/api/diagnostics/memory`, apart from its health check's
/// (`health::StorageCheck`): a report that does not end holds no storage
/// check. Asked for by a person reading diagnostics; four waiting is already
/// more than one page sends at once (web/src/diagnostics.ts reads each once).
pub const fn diagnostics() -> Lane {
    Lane::new("yz-diag", 4)
}

impl Lane {
    pub const fn new(name: &'static str, capacity: usize) -> Self {
        Self { name, capacity, sender: OnceLock::new() }
    }

    fn sender(&self) -> Option<&Mutex<mpsc::SyncSender<Job>>> {
        self.sender
            .get_or_init(|| {
                let (sender, jobs) = mpsc::sync_channel::<Job>(self.capacity);
                let started = std::thread::Builder::new().name(self.name.to_owned()).spawn(move || {
                    for job in jobs {
                        // A panicking job drops its answer; the lane goes on.
                        let _ = std::panic::catch_unwind(AssertUnwindSafe(job));
                    }
                });
                match started {
                    Ok(_) => Some(Mutex::new(sender)),
                    Err(error) => {
                        eprintln!("Core could not start its {} thread: {error}", self.name);
                        None
                    }
                }
            })
            .as_ref()
    }

    /// Queues `job` and hands back where its answer will come, or refuses
    /// it at once when the queue is full. Its CPU counts under the asking
    /// future's label, as a store job's does (runtime_diag.rs).
    pub fn submit<T: Send + 'static>(&self, job: impl FnOnce() -> T + Send + 'static) -> Result<oneshot::Receiver<T>, Unanswered> {
        let sender = self.sender().ok_or(Unanswered::Failed)?;
        let (answer, answered) = oneshot::channel();
        let label = crate::runtime_diag::current_label();
        let job: Job = Box::new(move || {
            let _ = answer.send(crate::runtime_diag::store_job(label, job));
        });
        match sender.lock().unwrap().try_send(job) {
            Ok(()) => Ok(answered),
            Err(mpsc::TrySendError::Full(_)) => Err(Unanswered::Full),
            Err(mpsc::TrySendError::Disconnected(_)) => Err(Unanswered::Failed),
        }
    }

    /// `job` on this lane, waited for at most `budget`.
    pub async fn run<T: Send + 'static>(&self, budget: Duration, job: impl FnOnce() -> T + Send + 'static) -> Result<T, Unanswered> {
        let answered = self.submit(job)?;
        match tokio::time::timeout(budget, answered).await {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(_)) => Err(Unanswered::Failed),
            Err(_) => Err(Unanswered::Late),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};

    #[tokio::test]
    async fn a_lane_answers_within_its_budget_and_refuses_beyond_its_queue() {
        let lane: &'static Lane = Box::leak(Box::new(Lane::new("yz-test-lane", 1)));
        assert_eq!(lane.run(Duration::from_secs(5), || 7).await, Ok(7));
        // Hold the thread: one job runs and waits, one more fits the queue.
        let (hold, release) = (Arc::new(Barrier::new(2)), Arc::new(Barrier::new(2)));
        let (h, r) = (hold.clone(), release.clone());
        let running = lane.submit(move || {
            h.wait();
            r.wait();
            1
        }).unwrap();
        hold.wait();
        // The queued job says when the lane's thread takes it, apart from
        // its answer, which goes to a caller that stops waiting below.
        let (taken, taken_rx) = oneshot::channel();
        let queued = lane.submit(move || {
            let _ = taken.send(());
            2
        }).unwrap();
        assert_eq!(lane.submit(|| 3).err(), Some(Unanswered::Full), "nothing queues beyond the lane's capacity");
        assert_eq!(lane.run(Duration::from_millis(50), || 4).await, Err(Unanswered::Full));
        // A caller that waits for the queued job gives up at its budget...
        assert_eq!(tokio::time::timeout(Duration::from_millis(50), queued).await.ok(), None);
        // ...and the lane serves again once the held job ends. Its answer
        // comes before the thread takes the queued job, so the queue has
        // room only once that job has been taken.
        release.wait();
        assert_eq!(running.await, Ok(1));
        assert!(matches!(tokio::time::timeout(Duration::from_secs(5), taken_rx).await, Ok(Ok(()))), "the lane's thread takes the queued job");
        assert_eq!(lane.run(Duration::from_secs(5), || 5).await, Ok(5));
    }

    #[tokio::test]
    async fn a_job_that_panics_fails_alone_and_the_lane_goes_on() {
        let lane: &'static Lane = Box::leak(Box::new(Lane::new("yz-test-panic", 2)));
        assert_eq!(lane.run(Duration::from_secs(5), || -> u8 { panic!("job failed") }).await, Err(Unanswered::Failed));
        assert_eq!(lane.run(Duration::from_secs(5), || 9).await, Ok(9));
    }

    #[tokio::test]
    async fn a_late_answer_is_late_not_lost_for_the_lane() {
        let lane: &'static Lane = Box::leak(Box::new(Lane::new("yz-test-late", 2)));
        let release = Arc::new(Barrier::new(2));
        let r = release.clone();
        assert_eq!(lane.run(Duration::from_millis(20), move || { r.wait(); }).await, Err(Unanswered::Late));
        release.wait();
        assert_eq!(lane.run(Duration::from_secs(5), || "next").await, Ok("next"));
    }
}
