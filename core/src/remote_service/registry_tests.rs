//! The Workspace's remote sessions (YN-83 S1 PR4b; design v4 PR4 items 3,
//! 5, 6, 7, 11 and 12, and the Lead's 8447): who may start one, when each
//! closes, what a stop and a backoff hold, and what an edit, a removal, a
//! drain or a shutdown does; and the remote Jobs held on a machine (S2 PR4).
//! Sessions are fake Links this test drives, the records a list it holds,
//! and time a clock it moves: no process starts.

use super::link::{Ended, FakeLink, JobsScan, Link, Phase, Stamped, Terminal};
use super::protocol::{After, Attempt, Code, CpuSource, Exit, Hello, MemorySource, Platform};
use super::registry::{answer, hold_jobs, CheckTicket, Clock, Closed, Closing, Hold, Host, Notice, Registry, Timing, JOBS_FRESH};
use crate::remote::RemoteMachine;
use crate::updates::admission::Admission;
use anyhow::Result;
use futures_util::future::BoxFuture;
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{watch, Notify, Semaphore};

const SECOND: Duration = Duration::from_secs(1);

/// Time that moves only when the test says so.
#[derive(Clone)]
struct TestClock(Arc<ClockState>);

struct ClockState {
    base: Instant,
    offset: Mutex<Duration>,
    moved: Notify,
}

impl TestClock {
    fn new() -> TestClock {
        TestClock(Arc::new(ClockState { base: Instant::now(), offset: Mutex::new(Duration::ZERO), moved: Notify::new() }))
    }

    fn advance(&self, by: Duration) {
        *self.0.offset.lock().unwrap() += by;
        self.0.moved.notify_waiters();
    }
}

impl Clock for TestClock {
    fn now(&self) -> Instant {
        self.0.base + *self.0.offset.lock().unwrap()
    }

    fn sleep_until(&self, at: Instant) -> BoxFuture<'static, ()> {
        let clock = self.clone();
        Box::pin(async move {
            loop {
                let moved = clock.0.moved.notified();
                tokio::pin!(moved);
                moved.as_mut().enable();
                if clock.now() >= at {
                    return;
                }
                moved.await;
            }
        })
    }
}

/// A session this test started, by machine and generation.
struct Started {
    id: String,
    fake: FakeLink,
}

type Sessions = Arc<Mutex<Vec<Started>>>;

struct TestHost {
    registry: Registry,
    admission: Arc<Admission>,
    /// None: the store cannot be read.
    machines: Mutex<Option<Vec<RemoteMachine>>>,
    /// While set, a read of the records waits for a permit.
    hold_reads: Mutex<Option<Arc<Semaphore>>>,
    sessions: Sessions,
    /// Runs as each session starts.
    on_start: Mutex<Option<Box<dyn Fn() + Send>>>,
    local: Option<String>,
}

impl Host for TestHost {
    fn registry(&self) -> &Registry {
        &self.registry
    }

    fn admission(&self) -> &Arc<Admission> {
        &self.admission
    }

    fn registered(&self) -> BoxFuture<'_, Result<Vec<RemoteMachine>>> {
        Box::pin(async move {
            let hold = self.hold_reads.lock().unwrap().clone();
            if let Some(hold) = hold {
                let _permit = hold.acquire().await.unwrap();
            }
            self.machines.lock().unwrap().clone().ok_or_else(|| anyhow::anyhow!("the store could not be read"))
        })
    }

    fn start(&self, machine: &RemoteMachine, generation: u64) -> Result<Link> {
        let (link, fake) = Link::fake(generation);
        self.sessions.lock().unwrap().push(Started { id: machine.id.clone(), fake });
        if let Some(hook) = &*self.on_start.lock().unwrap() {
            hook();
        }
        Ok(link)
    }

    fn local_host(&self) -> Option<String> {
        self.local.clone()
    }
}

fn machine(id: &str, target: &str, root: &str) -> RemoteMachine {
    RemoteMachine {
        id: id.into(),
        name: format!("{id} box"),
        target: target.into(),
        codex: "codex".into(),
        default_cwd: "/srv/synthetic/work".into(),
        data_root: Some(root.into()),
        ..Default::default()
    }
}

fn lab(machines: Vec<RemoteMachine>) -> (Arc<TestHost>, TestClock, Sessions) {
    let clock = TestClock::new();
    let sessions: Sessions = Arc::default();
    let host = Arc::new(TestHost {
        registry: Registry::new(Timing::PRODUCTION, Arc::new(clock.clone())),
        admission: Arc::new(Admission::default()),
        machines: Mutex::new(Some(machines)),
        hold_reads: Mutex::new(None),
        sessions: sessions.clone(),
        on_start: Mutex::new(None),
        local: None,
    });
    (host, clock, sessions)
}

async fn get(host: &Arc<TestHost>) -> Vec<Value> {
    answer(host).await.unwrap()["machines"].as_array().unwrap().clone()
}

fn state(rows: &[Value], id: &str) -> (String, Value) {
    let row = rows.iter().find(|row| row["id"] == id).unwrap_or_else(|| panic!("{id} in {rows:?}"));
    (row["state"].as_str().unwrap().to_owned(), row["code"].clone())
}

fn starts(sessions: &Sessions, id: &str) -> usize {
    sessions.lock().unwrap().iter().filter(|started| started.id == id).count()
}

/// The `n`th session started on `id`.
fn with<T>(sessions: &Sessions, id: &str, n: usize, f: impl FnOnce(&mut FakeLink) -> T) -> T {
    let mut sessions = sessions.lock().unwrap();
    let started = sessions.iter_mut().filter(|started| started.id == id).nth(n).unwrap_or_else(|| panic!("session {n} of {id}"));
    f(&mut started.fake)
}

/// Core asked it to close, or dropped its Link.
fn closed(sessions: &Sessions, id: &str, n: usize) -> bool {
    with(sessions, id, n, |fake| !matches!(fake.closing.try_recv(), Err(tokio::sync::oneshot::error::TryRecvError::Empty)))
}

fn hello(sessions: &Sessions, clock: &TestClock, id: &str, n: usize) {
    let now = clock.now();
    with(sessions, id, n, |fake| {
        let value = Hello {
            session_id: "ab".repeat(16),
            host_id: None,
            boot_id: None,
            account_key: None,
            platform: Platform::Linux,
            python: "3.12.4".into(),
            cpu: Some(CpuSource::ProcStat),
            memory: Some(MemorySource::Meminfo),
            why: vec![],
            lock: true,
        };
        fake.state.send_modify(|state| {
            state.phase = Phase::Online;
            state.hello = Some(Arc::new(Stamped { value, received: now }));
            state.last_frame = Some(now);
        });
    });
}

/// The session ends: `after`, with `code`, its child reaped or not.
fn end(sessions: &Sessions, id: &str, n: usize, after: After, code: Option<Code>, reaped: bool) {
    with(sessions, id, n, |fake| {
        if reaped {
            fake.reaped.send_replace(true);
        }
        let generation = fake.state.borrow().generation;
        let terminal = Terminal {
            generation,
            after,
            code,
            ended: Ended::RemoteEnded,
            exit: if reaped { Exit::Code(0) } else { Exit::Unknown },
            bye: None,
            uploaded: false,
            reap: fake.reap.clone(),
        };
        fake.state.send_modify(|state| {
            state.phase = Phase::Ended;
            state.terminal = Some(Arc::new(terminal));
        });
    });
}

/// Waits (real time, bounded) for the registry's own tasks to get there.
async fn eventually(what: &str, done: impl Fn() -> bool) {
    let until = Instant::now() + Duration::from_secs(10);
    while !done() {
        assert!(Instant::now() < until, "never: {what}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// Lets the registry's tasks run after the clock moved or a session spoke.
async fn settle() {
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
    tokio::time::sleep(Duration::from_millis(20)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn gets_at_once_start_each_machine_once_and_answer_without_waiting() {
    let (host, _clock, sessions) = lab(vec![machine("m1", "box-a", "/srv/a"), machine("m2", "box-b", "/srv/b")]);
    let calls: Vec<_> = (0..8).map(|_| tokio::spawn({ let host = host.clone(); async move { get(&host).await } })).collect();
    for call in calls {
        let rows = call.await.unwrap();
        // No handshake is waited for: the answer says it is connecting.
        assert!(rows.iter().all(|row| row["state"] == "connecting"), "{rows:?}");
    }
    assert_eq!((starts(&sessions, "m1"), starts(&sessions, "m2")), (1, 1));
    get(&host).await;
    assert_eq!((starts(&sessions, "m1"), starts(&sessions, "m2")), (1, 1));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sixty_seconds_after_the_last_interest_every_session_closes_by_itself() {
    let (host, clock, sessions) = lab(vec![machine("m1", "box-a", "/srv/a"), machine("m2", "box-b", "/srv/b")]);
    get(&host).await;
    hello(&sessions, &clock, "m1", 0);
    settle().await;
    clock.advance(59 * SECOND);
    settle().await;
    // A GET just before the end keeps it.
    get(&host).await;
    clock.advance(59 * SECOND);
    settle().await;
    assert!(!closed(&sessions, "m1", 0) && !closed(&sessions, "m2", 0));
    // Exactly 60 s after that GET: online and still connecting alike, with
    // no GET to see it (and no spinning at that instant).
    clock.advance(SECOND);
    eventually("both closed", || closed(&sessions, "m1", 0) && closed(&sessions, "m2", 0)).await;
    // A proven clean end is idle, and the next interest starts it again.
    end(&sessions, "m1", 0, After::Clean, None, true);
    settle().await;
    assert_eq!(state(&host.registry.peek()["machines"].as_array().unwrap().clone(), "m1").0, "idle");
    let rows = get(&host).await;
    assert_eq!(state(&rows, "m1").0, "connecting");
    assert_eq!(starts(&sessions, "m1"), 2);
    // m2 closed before its hello: its end was not proven clean, so it stops.
    end(&sessions, "m2", 0, After::Stop, Some(Code::UncleanExit), true);
    let rows = get(&host).await;
    assert_eq!(state(&rows, "m2"), ("unavailable".into(), "unclean_exit".into()));
    assert_eq!(starts(&sessions, "m2"), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_backoff_doubles_ends_idle_without_the_interest_and_resets_only_on_a_hello() {
    let (host, clock, sessions) = lab(vec![machine("m1", "box-a", "/srv/a")]);
    let retry = |rows: &[Value]| rows[0]["retryAt"].as_str().map(str::to_owned);
    get(&host).await;
    end(&sessions, "m1", 0, After::Backoff, Some(Code::SshUnreachable), true);
    let rows = get(&host).await;
    assert_eq!(state(&rows, "m1"), ("offline".into(), "ssh_unreachable".into()));
    let first = chrono::DateTime::parse_from_rfc3339(&retry(&rows).unwrap()).unwrap();
    let seen = chrono::DateTime::parse_from_rfc3339(rows[0]["observedAt"].as_str().unwrap()).unwrap();
    assert_eq!((first - seen).num_milliseconds(), 1000, "{rows:?}");
    // A GET during the backoff starts nothing.
    get(&host).await;
    assert_eq!(starts(&sessions, "m1"), 1);
    // It ends while the interest lasts: started again, with no GET.
    clock.advance(SECOND);
    eventually("the retry", || starts(&sessions, "m1") == 2).await;
    end(&sessions, "m1", 1, After::Backoff, Some(Code::SshUnreachable), true);
    settle().await;
    let rows = host.registry.peek()["machines"].as_array().unwrap().clone();
    let (at, seen) = (retry(&rows).unwrap(), rows[0]["observedAt"].as_str().unwrap().to_owned());
    let wait = chrono::DateTime::parse_from_rfc3339(&at).unwrap() - chrono::DateTime::parse_from_rfc3339(&seen).unwrap();
    assert_eq!(wait.num_milliseconds(), 2000, "doubled: {rows:?}");
    // Past the interest by then: idle, nothing started.
    clock.advance(61 * SECOND);
    settle().await;
    eventually("idle", || state(&host.registry.peek()["machines"].as_array().unwrap().clone(), "m1").0 == "idle").await;
    assert_eq!(starts(&sessions, "m1"), 2);
    // A new interest starts it, and does not reset the count: 4 s next.
    get(&host).await;
    assert_eq!(starts(&sessions, "m1"), 3);
    end(&sessions, "m1", 2, After::Backoff, Some(Code::SshUnreachable), true);
    let rows = get(&host).await;
    let wait = chrono::DateTime::parse_from_rfc3339(&retry(&rows).unwrap()).unwrap()
        - chrono::DateTime::parse_from_rfc3339(rows[0]["observedAt"].as_str().unwrap()).unwrap();
    assert_eq!(wait.num_milliseconds(), 4000, "{rows:?}");
    // A session that says hello does: the next failure waits 1 s again.
    clock.advance(4 * SECOND);
    eventually("the retry", || starts(&sessions, "m1") == 4).await;
    hello(&sessions, &clock, "m1", 3);
    settle().await;
    end(&sessions, "m1", 3, After::Clean, None, true);
    get(&host).await;
    end(&sessions, "m1", 4, After::Backoff, Some(Code::SshUnreachable), true);
    let rows = get(&host).await;
    let wait = chrono::DateTime::parse_from_rfc3339(&retry(&rows).unwrap()).unwrap()
        - chrono::DateTime::parse_from_rfc3339(rows[0]["observedAt"].as_str().unwrap()).unwrap();
    assert_eq!(wait.num_milliseconds(), 1000, "{rows:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stop_holds_until_a_later_check_reaches_the_machine_as_it_is() {
    let m1 = machine("m1", "box-a", "/srv/a");
    let (host, clock, sessions) = lab(vec![m1.clone()]);
    get(&host).await;
    // Checks started before the stop, of another root, or after it but failing.
    let before = host.registry.check_started(&m1);
    end(&sessions, "m1", 0, After::Stop, Some(Code::UncleanExit), true);
    let other_root = host.registry.check_started(&machine("m1", "box-a", "/srv/old"));
    let other_target = host.registry.check_started(&machine("m1", "box-old", "/srv/a"));
    let _failed = host.registry.check_started(&m1);
    // Three interests, the interest's end and a backoff's time: nothing starts.
    for _ in 0..3 {
        let rows = get(&host).await;
        assert_eq!(state(&rows, "m1"), ("unavailable".into(), "unclean_exit".into()));
    }
    clock.advance(120 * SECOND);
    settle().await;
    get(&host).await;
    for ticket in [&before, &other_root, &other_target] {
        host.registry.check_reached(&host.registry.hold().await, ticket);
        assert_eq!(state(&get(&host).await, "m1").0, "unavailable", "{ticket:?}");
    }
    assert_eq!(starts(&sessions, "m1"), 1);
    // One started after the stop, of the machine as it is, that reached it.
    let after: CheckTicket = host.registry.check_started(&m1);
    host.registry.check_reached(&host.registry.hold().await, &after);
    let rows = get(&host).await;
    assert_eq!(state(&rows, "m1").0, "connecting");
    assert_eq!(starts(&sessions, "m1"), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_target_or_root_is_another_session_and_the_old_ones_news_changes_nothing() {
    let (host, clock, sessions) = lab(vec![machine("m1", "box-a", "/srv/a")]);
    get(&host).await;
    hello(&sessions, &clock, "m1", 0);
    end(&sessions, "m1", 0, After::Stop, Some(Code::Protocol), true);
    assert_eq!(state(&get(&host).await, "m1").0, "unavailable");
    // A new name or budget changes nothing: still stopped, nothing closed.
    let mut renamed = machine("m1", "box-a", "/srv/a");
    renamed.name = "renamed".into();
    renamed.max_jobs = Some(3);
    *host.machines.lock().unwrap() = Some(vec![renamed.clone()]);
    let rows = get(&host).await;
    assert_eq!((state(&rows, "m1").0.as_str(), rows[0]["name"].as_str()), ("unavailable", Some("renamed")));
    // A new data root: the stop goes, and a new session starts.
    let moved = machine("m1", "box-a", "/srv/b");
    {
        let held = host.registry.hold().await;
        *host.machines.lock().unwrap() = Some(vec![moved.clone()]);
        host.registry.saved(&held, &moved);
    }
    let rows = get(&host).await;
    assert_eq!(state(&rows, "m1").0, "connecting");
    assert_eq!(starts(&sessions, "m1"), 2);
    hello(&sessions, &clock, "m1", 1);
    get(&host).await;
    // A new target while it is online: closed, and nothing of it is shown.
    let pointed = machine("m1", "box-c", "/srv/b");
    {
        let held = host.registry.hold().await;
        *host.machines.lock().unwrap() = Some(vec![pointed.clone()]);
        host.registry.saved(&held, &pointed);
    }
    assert!(closed(&sessions, "m1", 1));
    let rows = host.registry.peek()["machines"].as_array().unwrap().clone();
    assert_eq!((rows[0]["state"].clone(), rows[0]["platform"].clone(), rows[0]["load"].clone()), ("idle".into(), Value::Null, Value::Null));
    // Until its child is reaped, nothing starts for the new target.
    assert_eq!(state(&get(&host).await, "m1").0, "idle");
    assert_eq!(starts(&sessions, "m1"), 2);
    // It ends unclean, reaped: that stop was the old session's, not the new record's.
    end(&sessions, "m1", 1, After::Stop, Some(Code::UncleanExit), true);
    settle().await;
    let rows = get(&host).await;
    assert_eq!(state(&rows, "m1").0, "connecting", "{rows:?}");
    assert_eq!(starts(&sessions, "m1"), 3);
    // Nor does its news after that change the new session.
    hello(&sessions, &clock, "m1", 1);
    settle().await;
    let rows = get(&host).await;
    assert_eq!((state(&rows, "m1").0.as_str(), rows[0]["platform"].clone()), ("connecting", Value::Null), "{rows:?}");
    assert_eq!(starts(&sessions, "m1"), 3);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unreaped_child_holds_its_machine_through_edits_removal_and_the_same_id_again() {
    let m1 = machine("m1", "box-a", "/srv/a");
    let (host, _clock, sessions) = lab(vec![m1.clone()]);
    get(&host).await;
    // Ended unclean, the child not reaped yet.
    end(&sessions, "m1", 0, After::Stop, Some(Code::UncleanExit), false);
    get(&host).await;
    // A new target clears the stop, but the old child still holds it.
    let pointed = machine("m1", "box-b", "/srv/a");
    *host.machines.lock().unwrap() = Some(vec![pointed.clone()]);
    let rows = get(&host).await;
    assert_eq!(state(&rows, "m1").0, "idle");
    assert_eq!(starts(&sessions, "m1"), 1);
    // Removed: no longer listed, still held.
    {
        let held = host.registry.hold().await;
        *host.machines.lock().unwrap() = Some(vec![]);
        host.registry.removed(&held, "m1");
    }
    assert!(get(&host).await.is_empty());
    // Back under the same id, as it was: still held.
    *host.machines.lock().unwrap() = Some(vec![m1.clone()]);
    let rows = get(&host).await;
    assert_eq!(state(&rows, "m1").0, "idle");
    assert_eq!(starts(&sessions, "m1"), 1);
    // Only a real wait that returned opens it.
    with(&sessions, "m1", 0, |fake| fake.reaped.send_replace(true));
    let rows = get(&host).await;
    assert_eq!(state(&rows, "m1").0, "connecting");
    assert_eq!(starts(&sessions, "m1"), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_removal_waits_for_a_get_that_read_the_records_and_one_after_it_starts_nothing() {
    let (host, _clock, sessions) = lab(vec![machine("m1", "box-a", "/srv/a")]);
    let reads = Arc::new(Semaphore::new(0));
    *host.hold_reads.lock().unwrap() = Some(reads.clone());
    // A GET reads the records and waits there, holding the gate.
    let reading = tokio::spawn({ let host = host.clone(); async move { get(&host).await } });
    settle().await;
    // A removal meanwhile waits for it; it commits only after.
    let removal = tokio::spawn({
        let host = host.clone();
        async move {
            let held = host.registry.hold().await;
            *host.machines.lock().unwrap() = Some(vec![]);
            host.registry.removed(&held, "m1");
        }
    });
    settle().await;
    assert!(!removal.is_finished());
    assert_eq!(host.machines.lock().unwrap().as_ref().map(Vec::len), Some(1));
    reads.add_permits(1);
    let rows = reading.await.unwrap();
    removal.await.unwrap();
    // The GET saw it registered and started it; the removal then closed it.
    assert_eq!((state(&rows, "m1").0.as_str(), starts(&sessions, "m1")), ("connecting", 1));
    assert!(closed(&sessions, "m1", 0));
    // A GET after the removal reads the records without it: nothing starts.
    reads.add_permits(100);
    assert!(get(&host).await.is_empty());
    assert_eq!(starts(&sessions, "m1"), 1);
    // A record the store cannot read now starts nothing and records nothing.
    let (host, clock, sessions) = lab(vec![machine("m2", "box-b", "/srv/b")]);
    *host.machines.lock().unwrap() = None;
    assert!(answer(&host).await.is_err());
    assert_eq!((starts(&sessions, "m2"), host.registry.interest()), (0, None));
    // Nor does a backoff that ends then.
    *host.machines.lock().unwrap() = Some(vec![machine("m2", "box-b", "/srv/b")]);
    get(&host).await;
    end(&sessions, "m2", 0, After::Backoff, Some(Code::SshUnreachable), true);
    settle().await;
    *host.machines.lock().unwrap() = None;
    clock.advance(SECOND);
    eventually("idle", || state(&host.registry.peek()["machines"].as_array().unwrap().clone(), "m2").0 == "idle").await;
    assert_eq!(starts(&sessions, "m2"), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_drain_starts_nothing_closes_every_session_and_reopening_keeps_stops_and_interest() {
    let (host, clock, sessions) =
        lab(vec![machine("m1", "box-a", "/srv/a"), machine("m2", "box-b", "/srv/b"), machine("m3", "box-c", "/srv/c")]);
    get(&host).await;
    let interest = host.registry.interest();
    hello(&sessions, &clock, "m1", 0);
    end(&sessions, "m2", 0, After::Stop, Some(Code::SshAuth), true);
    end(&sessions, "m3", 0, After::Backoff, Some(Code::SshUnreachable), true);
    settle().await;
    host.admission.begin_drain("update").unwrap();
    // The session is asked to close, with no GET.
    eventually("m1 closed", || closed(&sessions, "m1", 0)).await;
    end(&sessions, "m1", 0, After::Clean, None, true);
    // Neither the backoff's end nor a GET starts anything, and no interest is recorded.
    clock.advance(2 * SECOND);
    eventually("m3 idle", || state(&host.registry.peek()["machines"].as_array().unwrap().clone(), "m3").0 == "idle").await;
    let rows = get(&host).await;
    assert_eq!((state(&rows, "m1").0.as_str(), state(&rows, "m3").0.as_str()), ("idle", "idle"), "{rows:?}");
    assert_eq!(host.registry.interest(), interest);
    assert_eq!((starts(&sessions, "m1"), starts(&sessions, "m3")), (1, 1));
    // Reopened: the stop stays, and the interest is what it was.
    host.admission.reopen("update").unwrap();
    assert_eq!(state(&host.registry.peek()["machines"].as_array().unwrap().clone(), "m2"), ("unavailable".into(), "ssh_auth".into()));
    assert_eq!(host.registry.interest(), interest);
    // The next GET starts what may start, by the usual rules.
    let rows = get(&host).await;
    assert_eq!((state(&rows, "m1").0.as_str(), state(&rows, "m2").0.as_str(), state(&rows, "m3").0.as_str()), ("connecting", "unavailable", "connecting"));
    // A drain that begins while a GET starts sessions: the one starting is
    // closed at once, and none after it starts.
    let (host, _clock, sessions) = lab(vec![machine("m1", "box-a", "/srv/a"), machine("m2", "box-b", "/srv/b")]);
    let admission = host.admission.clone();
    *host.on_start.lock().unwrap() = Some(Box::new(move || {
        let _ = admission.begin_drain("update");
    }));
    get(&host).await;
    assert_eq!((starts(&sessions, "m1"), starts(&sessions, "m2")), (1, 0));
    assert!(closed(&sessions, "m1", 0));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_admissions_other_changes_never_wake_the_registry_and_a_drain_does() {
    let (host, _clock, sessions) = lab(vec![machine("m1", "box-a", "/srv/a")]);
    get(&host).await;
    settle().await;
    let before = host.registry.steps();
    // Every permit's end notifies the admission's waiters.
    for _ in 0..1000 {
        drop(host.admission.enter_completion().unwrap());
    }
    settle().await;
    assert!(host.registry.steps() - before <= 1, "{} steps for 1000 permits", host.registry.steps() - before);
    assert!(!closed(&sessions, "m1", 0));
    host.admission.begin_drain("update").unwrap();
    eventually("closed by the drain", || closed(&sessions, "m1", 0)).await;
}

/// Core's shutdown (Ctrl+C, SIGTERM or an update's Stop) sends true on its
/// watch, then runs its other steps first: the HTTP server's graceful end,
/// OpenCode's stop. None of them is run here, as if they hung. From the
/// moment the watch says so, nothing starts here again and every session is
/// asked to close; `close_all` only waits for them later.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn once_core_shuts_down_nothing_starts_here_and_every_session_is_asked_to_close() {
    let (host, clock, sessions) =
        lab(vec![machine("m1", "box-a", "/srv/a"), machine("m2", "box-b", "/srv/b"), machine("m3", "box-c", "/srv/c")]);
    let (shutdown, watched) = watch::channel(false);
    host.registry.follow_shutdown(watched);
    get(&host).await;
    hello(&sessions, &clock, "m1", 0);
    end(&sessions, "m2", 0, After::Backoff, Some(Code::SshUnreachable), true);
    end(&sessions, "m3", 0, After::Clean, None, true);
    settle().await;
    let interest = host.registry.interest();
    shutdown.send_replace(true);
    // At once: a GET starts nothing (m3 is idle) and records nothing.
    let rows = get(&host).await;
    assert_eq!(starts(&sessions, "m3"), 1, "{rows:?}");
    assert_eq!(host.registry.interest(), interest);
    // The online session is asked to close, with no close_all.
    eventually("m1 asked to close", || closed(&sessions, "m1", 0)).await;
    // m2's backoff ends within the interest: still nothing starts.
    clock.advance(2 * SECOND);
    eventually("m2 idle", || state(&host.registry.peek()["machines"].as_array().unwrap().clone(), "m2").0 == "idle").await;
    get(&host).await;
    assert_eq!((starts(&sessions, "m1"), starts(&sessions, "m2"), starts(&sessions, "m3")), (1, 1, 1));
}

/// A start already under way when Core's shutdown is sent: its session is
/// closed as soon as it is registered, its gate stays closed until a real
/// wait, and no start after it is tried.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_start_under_way_as_core_shuts_down_is_closed_at_once_and_its_gate_stays_closed() {
    let (host, _clock, sessions) = lab(vec![machine("m1", "box-a", "/srv/a"), machine("m2", "box-b", "/srv/b")]);
    let (shutdown, watched) = watch::channel(false);
    host.registry.follow_shutdown(watched);
    *host.on_start.lock().unwrap() = Some(Box::new(move || {
        shutdown.send_replace(true);
    }));
    get(&host).await;
    assert_eq!((starts(&sessions, "m1"), starts(&sessions, "m2")), (1, 0));
    assert!(closed(&sessions, "m1", 0));
    assert!(!with(&sessions, "m1", 0, |fake| fake.reap.is_reaped()));
    // Its end is still waited for, and nothing is taken for reaped.
    let closing = tokio::spawn({ let host = host.clone(); async move { host.registry.close_all(Closing::Shutdown, Duration::MAX).await } });
    settle().await;
    end(&sessions, "m1", 0, After::Stop, Some(Code::UncleanExit), false);
    settle().await;
    assert!(!closing.is_finished());
    with(&sessions, "m1", 0, |fake| fake.reaped.send_replace(true));
    let done = tokio::time::timeout(Duration::from_secs(5), closing).await.expect("ended once reaped").unwrap();
    assert_eq!(done, Closed { waited: 1, unreaped: 0 });
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_registry_lets_its_workspace_go_and_its_sessions_close_with_it() {
    let (host, _clock, sessions) = lab(vec![machine("m1", "box-a", "/srv/a")]);
    get(&host).await;
    assert!(host.registry.managing());
    let admission = host.admission.clone();
    let weak = Arc::downgrade(&host);
    drop(host);
    // Nothing kept it (the managing task upgrades its Weak only for a step):
    // the sessions were dropped with it, which closes them, and the managing
    // task ended (it held the admission). The last reference may be that
    // step's, let go on a worker thread: the Weak sees none from that moment,
    // before the host's drop has reached its Links, so their close is waited
    // for too.
    eventually("the host dropped", || weak.upgrade().is_none()).await;
    eventually("its session closed", || closed(&sessions, "m1", 0)).await;
    eventually("the managing task ended", || Arc::strong_count(&admission) == 1).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn closing_waits_14_s_in_all_however_many_machines_and_takes_nothing_for_ended() {
    let machines: Vec<RemoteMachine> = (0..6).map(|n| machine(&format!("m{n}"), &format!("box-{n}"), &format!("/srv/{n}"))).collect();
    let (host, clock, sessions) = lab(machines);
    get(&host).await;
    let closing = tokio::spawn({ let host = host.clone(); async move { host.registry.close_all(Closing::Shutdown, Duration::MAX).await } });
    settle().await;
    for n in 0..6 {
        assert!(closed(&sessions, &format!("m{n}"), 0), "m{n}");
    }
    clock.advance(Timing::PRODUCTION.closing() - Duration::from_millis(1));
    settle().await;
    assert!(!closing.is_finished());
    clock.advance(Duration::from_millis(1));
    let done = tokio::time::timeout(Duration::from_secs(5), closing).await.expect("ended at 14 s").unwrap();
    assert_eq!(done, Closed { waited: 6, unreaped: 6 });
    // Shut down: nothing starts again, and nothing was taken for reaped.
    let rows = get(&host).await;
    assert_eq!(rows.len(), 6);
    assert!(sessions.lock().unwrap().iter().all(|started| !started.fake.reap.is_reaped()));
    assert_eq!(starts(&sessions, "m0"), 1);
    // Sessions that end at once: no waiting. A detach leaves the usual rules.
    let (host, _clock, sessions) = lab(vec![machine("m1", "box-a", "/srv/a")]);
    get(&host).await;
    let closing = tokio::spawn({ let host = host.clone(); async move { host.registry.close_all(Closing::Detach, Duration::MAX).await } });
    eventually("asked to close", || closed(&sessions, "m1", 0)).await;
    end(&sessions, "m1", 0, After::Clean, None, true);
    let done = tokio::time::timeout(Duration::from_secs(5), closing).await.expect("no wait").unwrap();
    assert_eq!(done, Closed { waited: 1, unreaped: 0 });
    get(&host).await;
    assert_eq!(starts(&sessions, "m1"), 2);
}

fn attempt(n: u32) -> Attempt {
    Attempt::new(&format!("{n:08x}-0000-4000-8000-000000000000"), "7c9e6679-7425-40de-944b-e07fc1f90ae7").unwrap()
}

/// What one pass of the Jobs loop holds: these attempts on `id`, none elsewhere.
fn holding(id: &str, attempts: &[Attempt]) -> BTreeMap<String, Hold> {
    BTreeMap::from([(id.to_owned(), Hold { attempts: attempts.to_vec(), gpu: false })])
}

/// Whether the `n`th session on `id` was last asked to read the GPUs.
fn gpu_asked(sessions: &Sessions, id: &str, n: usize) -> Option<bool> {
    with(sessions, id, n, |fake| *fake.gpu_wanted.borrow())
}

/// What the `n`th session on `id` was last asked to scan.
fn asked(sessions: &Sessions, id: &str, n: usize) -> Option<(u64, Vec<Attempt>)> {
    with(sessions, id, n, |fake| fake.wanted.borrow().as_ref().map(|want| (want.set, want.attempts.to_vec())))
}

/// YN-83 S2 PR4: Jobs held on a machine start a session there with no GET,
/// keep it open past the interest while they are held, ask it for their set,
/// and close it 60 s after the last went.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn jobs_alone_start_a_session_ask_it_for_their_set_and_close_it_60_s_after_the_last() {
    let (host, clock, sessions) = lab(vec![machine("m1", "box-a", "/srv/a"), machine("m2", "box-b", "/srv/b")]);
    // No GET has read the records yet: the hold reads them itself.
    hold_jobs(&host, holding("m1", &[attempt(1)])).await;
    assert_eq!((starts(&sessions, "m1"), starts(&sessions, "m2")), (1, 0));
    assert_eq!(host.registry.interest(), None, "no interest is recorded");
    let (set, list) = asked(&sessions, "m1", 0).unwrap();
    assert_eq!(list, vec![attempt(1)]);
    // Every pass holds the same attempts: the same set, nothing started again.
    for _ in 0..3 {
        hold_jobs(&host, holding("m1", &[attempt(1)])).await;
    }
    assert_eq!((starts(&sessions, "m1"), asked(&sessions, "m1", 0).unwrap().0), (1, set));
    hello(&sessions, &clock, "m1", 0);
    settle().await;
    // Long past any interest: open while they are held.
    clock.advance(180 * SECOND);
    settle().await;
    hold_jobs(&host, holding("m1", &[attempt(1)])).await;
    assert!(!closed(&sessions, "m1", 0));
    // Another attempt is a new set.
    hold_jobs(&host, holding("m1", &[attempt(1), attempt(2)])).await;
    let (second, list) = asked(&sessions, "m1", 0).unwrap();
    assert!(second > set);
    assert_eq!(list, vec![attempt(1), attempt(2)]);
    // The last goes: asked for none, open 60 s more, then closed by itself.
    hold_jobs(&host, BTreeMap::new()).await;
    let (third, list) = asked(&sessions, "m1", 0).unwrap();
    assert!(third > second && list.is_empty());
    clock.advance(59 * SECOND);
    settle().await;
    hold_jobs(&host, BTreeMap::new()).await;
    assert!(!closed(&sessions, "m1", 0));
    clock.advance(SECOND);
    eventually("closed 60 s after the last Job", || closed(&sessions, "m1", 0)).await;
    end(&sessions, "m1", 0, After::Clean, None, true);
    settle().await;
    assert_eq!(state(&host.registry.peek()["machines"].as_array().unwrap().clone(), "m1").0, "idle");
    // Held again: a new session, asked at once for the new set.
    hold_jobs(&host, holding("m1", &[attempt(3)])).await;
    assert_eq!(starts(&sessions, "m1"), 2);
    assert_eq!(asked(&sessions, "m1", 1).unwrap().1, vec![attempt(3)]);
    // Jobs held on m1 never started anything on m2.
    assert_eq!(starts(&sessions, "m2"), 0);
    // A GET's interest that ends while Jobs are held closes nothing; once
    // both are gone it closes at the later end.
    get(&host).await;
    clock.advance(61 * SECOND);
    settle().await;
    assert!(!closed(&sessions, "m1", 1));
    get(&host).await;
    clock.advance(30 * SECOND);
    hold_jobs(&host, BTreeMap::new()).await;
    clock.advance(30 * SECOND);
    settle().await;
    assert!(!closed(&sessions, "m1", 1), "60 s after the last Job is the later end");
    clock.advance(30 * SECOND);
    eventually("closed at the later end", || closed(&sessions, "m1", 1)).await;
}

/// Jobs held there change none of S1's rules: a stop holds until a manual
/// check, a backoff waits its time (and is retried while they are held), a
/// drain closes and starts nothing, Core's shutdown starts nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn jobs_held_there_keep_every_stop_backoff_drain_and_shutdown_rule() {
    let m1 = machine("m1", "box-a", "/srv/a");
    let (host, clock, sessions) = lab(vec![m1.clone()]);
    let held = || holding("m1", &[attempt(1)]);
    hold_jobs(&host, held()).await;
    end(&sessions, "m1", 0, After::Stop, Some(Code::UncleanExit), true);
    settle().await;
    for _ in 0..3 {
        hold_jobs(&host, held()).await;
    }
    clock.advance(120 * SECOND);
    settle().await;
    hold_jobs(&host, held()).await;
    assert_eq!(starts(&sessions, "m1"), 1, "an unclean end is not restarted for Jobs");
    assert_eq!(state(&host.registry.peek()["machines"].as_array().unwrap().clone(), "m1"), ("unavailable".into(), "unclean_exit".into()));
    // A check that started after the stop and reached the machine as it is.
    let ticket = host.registry.check_started(&m1);
    host.registry.check_reached(&host.registry.hold().await, &ticket);
    hold_jobs(&host, held()).await;
    assert_eq!(starts(&sessions, "m1"), 2);
    assert_eq!(asked(&sessions, "m1", 1).unwrap().1, vec![attempt(1)]);
    // A backoff: nothing starts before its time, then it is retried with no GET.
    end(&sessions, "m1", 1, After::Backoff, Some(Code::SshUnreachable), true);
    settle().await;
    hold_jobs(&host, held()).await;
    assert_eq!(starts(&sessions, "m1"), 2);
    clock.advance(SECOND);
    eventually("the retry", || starts(&sessions, "m1") == 3).await;
    // A drain closes it; nothing starts until it reopens.
    host.admission.begin_drain("update").unwrap();
    eventually("closed by the drain", || closed(&sessions, "m1", 2)).await;
    end(&sessions, "m1", 2, After::Clean, None, true);
    settle().await;
    hold_jobs(&host, held()).await;
    assert_eq!(starts(&sessions, "m1"), 3);
    host.admission.reopen("update").unwrap();
    hold_jobs(&host, held()).await;
    assert_eq!(starts(&sessions, "m1"), 4);
    // Core shuts down: closed, and nothing starts again.
    let (shutdown, watched) = watch::channel(false);
    host.registry.follow_shutdown(watched);
    shutdown.send_replace(true);
    eventually("asked to close", || closed(&sessions, "m1", 3)).await;
    end(&sessions, "m1", 3, After::Clean, None, true);
    settle().await;
    hold_jobs(&host, held()).await;
    assert_eq!(starts(&sessions, "m1"), 4);
}

/// What the Jobs side reads: the set it holds and the current session's
/// newest scan, never an older generation's.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_views_hold_the_current_sessions_scan_only() {
    let (host, clock, sessions) = lab(vec![machine("m1", "box-a", "/srv/a")]);
    assert!(host.registry.jobs_views().is_empty());
    hold_jobs(&host, holding("m1", &[attempt(1), attempt(2)])).await;
    let (set, _) = asked(&sessions, "m1", 0).unwrap();
    let view = host.registry.jobs_views().remove("m1").unwrap();
    assert_eq!((view.set, view.attempts.to_vec(), view.root.as_str(), view.scan.is_none()), (set, vec![attempt(1), attempt(2)], "/srv/a", true));
    assert_eq!(view.notice(&attempt(1), clock.now()), Notice::default());
    hello(&sessions, &clock, "m1", 0);
    let now = clock.now();
    let scan = |set: u64, why| {
        Arc::new(Stamped { value: JobsScan { set, age: Duration::from_millis(500), why, changed: BTreeMap::from([(attempt(2), now)]) }, received: now })
    };
    with(&sessions, "m1", 0, |fake| fake.state.send_modify(|state| state.jobs = Some(scan(set, None))));
    let view = host.registry.jobs_views().remove("m1").unwrap();
    // Fresh, answered and of the set held: covered; its change kept.
    assert_eq!(view.notice(&attempt(1), now), Notice { covered: true, changed: None });
    assert_eq!(view.notice(&attempt(2), now), Notice { covered: true, changed: Some(now) });
    assert_eq!(view.notice(&attempt(3), now).covered, false, "not in the set");
    // Its age counts: JOBS_FRESH from when it was scanned, not received.
    assert!(view.notice(&attempt(1), now + JOBS_FRESH - Duration::from_millis(500)).covered);
    assert!(!view.notice(&attempt(1), now + JOBS_FRESH - Duration::from_millis(499)).covered);
    // Another set, or unanswered: not covered, the change still known.
    with(&sessions, "m1", 0, |fake| fake.state.send_modify(|state| state.jobs = Some(scan(set + 1, None))));
    assert_eq!(host.registry.jobs_views()["m1"].notice(&attempt(2), now), Notice { covered: false, changed: Some(now) });
    with(&sessions, "m1", 0, |fake| fake.state.send_modify(|state| state.jobs = Some(scan(set, Some(super::protocol::JobsWhy::Unanswered)))));
    assert!(!host.registry.jobs_views()["m1"].notice(&attempt(1), now).covered);
    // Ended: not covered, and once settled no view at all; a new session's
    // view starts empty.
    with(&sessions, "m1", 0, |fake| fake.state.send_modify(|state| state.jobs = Some(scan(set, None))));
    end(&sessions, "m1", 0, After::Clean, None, true);
    let ended = host.registry.jobs_views();
    assert!(ended.get("m1").is_none_or(|view| !view.notice(&attempt(1), now).covered));
    settle().await;
    hold_jobs(&host, holding("m1", &[attempt(1), attempt(2)])).await;
    assert_eq!(starts(&sessions, "m1"), 2);
    let view = host.registry.jobs_views().remove("m1").unwrap();
    assert!(view.scan.is_none());
    // The last Job went: its view holds an empty set for the 60 s after.
    hold_jobs(&host, BTreeMap::new()).await;
    assert_eq!(host.registry.jobs_views()["m1"].attempts.len(), 0);
}

/// YN-83 S2 PR5: a Job asking for a GPU there, even one only queued, keeps
/// a session open and has it read the GPUs; with none, the readings are
/// asked off, and the session closes 60 s after.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_job_asking_for_a_gpu_keeps_a_session_reading_and_none_turns_it_off() {
    let (host, clock, sessions) = lab(vec![machine("m1", "box-a", "/srv/a"), machine("m2", "box-b", "/srv/b")]);
    let gpu = |attempts: &[Attempt], gpu: bool| BTreeMap::from([("m1".to_owned(), Hold { attempts: attempts.to_vec(), gpu })]);
    // Attempts alone: the readings are never asked for.
    hold_jobs(&host, gpu(&[attempt(1)], false)).await;
    assert_eq!(gpu_asked(&sessions, "m1", 0), None);
    hello(&sessions, &clock, "m1", 0);
    settle().await;
    // A queued GPU Job, no attempt sent yet: on.
    hold_jobs(&host, gpu(&[], true)).await;
    assert_eq!(gpu_asked(&sessions, "m1", 0), Some(true));
    clock.advance(180 * SECOND);
    settle().await;
    hold_jobs(&host, gpu(&[], true)).await;
    assert!(!closed(&sessions, "m1", 0), "open while a GPU Job waits");
    // Its view shows the newest reading only while one asks for a GPU.
    let now = clock.now();
    with(&sessions, "m1", 0, |fake| fake.state.send_modify(|state| {
        state.gpu = Some(Arc::new(Stamped { value: super::protocol::Gpu { devices: Some(vec![]), age: Duration::ZERO, why: None }, received: now }))
    }));
    assert!(host.registry.jobs_views()["m1"].gpu.is_some());
    // None asks any more: off, and closed 60 s after.
    hold_jobs(&host, BTreeMap::new()).await;
    assert_eq!(gpu_asked(&sessions, "m1", 0), Some(false));
    assert!(host.registry.jobs_views()["m1"].gpu.is_none());
    clock.advance(59 * SECOND);
    settle().await;
    assert!(!closed(&sessions, "m1", 0));
    clock.advance(SECOND);
    eventually("closed 60 s after the last", || closed(&sessions, "m1", 0)).await;
    end(&sessions, "m1", 0, After::Clean, None, true);
    settle().await;
    // A GPU Job alone starts a session, asked on at once; m2 has none.
    hold_jobs(&host, gpu(&[], true)).await;
    assert_eq!((starts(&sessions, "m1"), gpu_asked(&sessions, "m1", 1), starts(&sessions, "m2")), (2, Some(true), 0));
}

/// A hello naming `host` as its host id (and no account key).
fn hello_from(sessions: &Sessions, clock: &TestClock, id: &str, n: usize, host: &str) {
    let now = clock.now();
    with(sessions, id, n, |fake| {
        let value = Hello {
            session_id: "ab".repeat(16),
            host_id: Some(host.into()),
            boot_id: None,
            account_key: None,
            platform: Platform::Linux,
            python: "3.12.4".into(),
            cpu: Some(CpuSource::ProcStat),
            memory: Some(MemorySource::Meminfo),
            why: vec![],
            lock: true,
        };
        fake.state.send_modify(|state| {
            state.phase = Phase::Online;
            state.hello = Some(Arc::new(Stamped { value, received: now }));
            state.last_frame = Some(now);
        });
    });
}

/// R-93: the connection to a session holding the data root's lock is lost
/// while a GPU Job waits there. The machine is started again by itself
/// after the backoff, with no check, and the new session is asked for the
/// GPUs and the attempts held there at once; the answer says why it waits.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_lost_link_comes_back_by_itself_and_reads_the_gpus_again() {
    let (host, clock, sessions) = lab(vec![machine("m1", "box-a", "/srv/a")]);
    let held = || BTreeMap::from([("m1".to_owned(), Hold { attempts: vec![attempt(1)], gpu: true })]);
    hold_jobs(&host, held()).await;
    hello_from(&sessions, &clock, "m1", 0, &"a".repeat(32));
    settle().await;
    assert_eq!(gpu_asked(&sessions, "m1", 0), Some(true));
    end(&sessions, "m1", 0, After::Backoff, Some(Code::LinkLost), true);
    settle().await;
    hold_jobs(&host, held()).await;
    let rows = host.registry.peek()["machines"].as_array().unwrap().clone();
    assert_eq!(state(&rows, "m1"), ("offline".into(), "link_lost".into()));
    assert!(rows[0]["retryAt"].is_string(), "{rows:?}");
    assert_eq!(starts(&sessions, "m1"), 1, "not before the backoff ends");
    clock.advance(SECOND);
    eventually("started again with no check", || starts(&sessions, "m1") == 2).await;
    assert_eq!(gpu_asked(&sessions, "m1", 1), Some(true));
    assert_eq!(asked(&sessions, "m1", 1).unwrap().1, vec![attempt(1)]);
    hello_from(&sessions, &clock, "m1", 1, &"a".repeat(32));
    settle().await;
    assert_eq!(state(&host.registry.peek()["machines"].as_array().unwrap().clone(), "m1").0, "online");
    // The lock held by this Core's earlier session, or another Core's: each
    // backs off and says so.
    for (code, word) in [(Code::SessionRunning, "session_running"), (Code::RootInUse, "root_in_use")] {
        let n = starts(&sessions, "m1") - 1;
        end(&sessions, "m1", n, After::Backoff, Some(code), true);
        settle().await;
        hold_jobs(&host, held()).await;
        assert_eq!(state(&host.registry.peek()["machines"].as_array().unwrap().clone(), "m1"), ("offline".into(), word.into()));
        clock.advance(60 * SECOND);
        eventually("retried", || starts(&sessions, "m1") == n + 2).await;
    }
}

/// R-93: a session started again by itself must not read another machine
/// for this one. A hello naming another host than the one before on this
/// target and data root is closed at once, and the machine stops as
/// `host_changed` until a check reaches it; the next hello may then name it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_session_naming_another_host_stops_until_a_check() {
    let m1 = machine("m1", "box-a", "/srv/a");
    let (host, clock, sessions) = lab(vec![m1.clone()]);
    get(&host).await;
    hello_from(&sessions, &clock, "m1", 0, &"a".repeat(32));
    settle().await;
    end(&sessions, "m1", 0, After::Backoff, Some(Code::LinkLost), true);
    settle().await;
    clock.advance(SECOND);
    eventually("started again", || starts(&sessions, "m1") == 2).await;
    hello_from(&sessions, &clock, "m1", 1, &"b".repeat(32));
    eventually("closed", || closed(&sessions, "m1", 1)).await;
    // Its child ends and is reaped, as a closed session's does; no session
    // starts again while it was not.
    end(&sessions, "m1", 1, After::Clean, None, true);
    let rows = get(&host).await;
    assert_eq!(state(&rows, "m1"), ("unavailable".into(), "host_changed".into()));
    assert_eq!(host.registry.jobs_views().len(), 0, "nothing it said is read");
    clock.advance(120 * SECOND);
    get(&host).await;
    assert_eq!(starts(&sessions, "m1"), 2, "a GET or time never clears it");
    let ticket = host.registry.check_started(&m1);
    host.registry.check_reached(&host.registry.hold().await, &ticket);
    get(&host).await;
    assert_eq!(starts(&sessions, "m1"), 3);
    hello_from(&sessions, &clock, "m1", 2, &"b".repeat(32));
    settle().await;
    assert_eq!(state(&get(&host).await, "m1").0, "online");
    // A changed data root is another machine: no comparison with before.
    let mut moved = m1.clone();
    moved.data_root = Some("/srv/other".into());
    *host.machines.lock().unwrap() = Some(vec![moved]);
    get(&host).await;
    eventually("the old session closed", || closed(&sessions, "m1", 2)).await;
    end(&sessions, "m1", 2, After::Clean, None, true);
    get(&host).await;
    let n = starts(&sessions, "m1") - 1;
    hello_from(&sessions, &clock, "m1", n, &"c".repeat(32));
    settle().await;
    assert_eq!(state(&get(&host).await, "m1").0, "online");
}
