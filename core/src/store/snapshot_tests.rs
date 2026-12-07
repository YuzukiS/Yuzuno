//! Snapshot reads that wait for a write of an Agent's rows (YN-258). Each of
//! the three (`view`, `client_window`, `update_readiness`) gives up with
//! `RecordBusy` once a write keeps the Agent's version odd too long or keeps
//! its record lock, waits without spinning, logs why once, and still reads a
//! normal write whole.
use super::tests::{detail, lab};
use super::*;
use std::sync::mpsc;

/// The three reads that wait for an even version.
const READS: [&str; 3] = ["view", "client_window", "update_readiness"];

/// How long a test waits for a read: longer than Store's own wait (3 s) by
/// enough slack for a loaded runner.
const WITHIN: Duration = Duration::from_secs(6);

/// The Agent's status as `how` reads it.
fn read(store: &Store, how: &str, id: &str) -> Result<String> {
    match how {
        "view" => store.view(id, Sel::Open).map(|d| d.agent.status),
        "client_window" => store.client_window(id, &Default::default())
            .map(|w| w.map(|w| w.detail.agent.status).unwrap_or_else(|missing| format!("{missing:?}"))),
        "update_readiness" => store.update_readiness(id).map(|(agent, _)| agent.status),
        _ => unreachable!("{how}"),
    }
}

/// A read running on a thread of its own, as a blocking job runs it.
struct Running {
    how: &'static str,
    started: Instant,
    done: mpsc::Receiver<(Result<String>, Option<Duration>)>,
    thread: std::thread::JoinHandle<()>,
}

/// How a read ended: what it returned (None if it still ran at `WITHIN`),
/// the CPU time its thread used, and how long it ran.
struct Ended {
    how: &'static str,
    returned: Option<Result<String>>,
    cpu: Option<Duration>,
    wall: Duration,
}

fn start(store: &Arc<Store>, how: &'static str, id: &'static str) -> Running {
    let (sender, done) = mpsc::channel();
    let store = store.clone();
    let thread = std::thread::spawn(move || {
        let cpu = crate::runtime_diag::thread_cpu_ns();
        let returned = read(&store, how, id);
        let cpu = cpu.zip(crate::runtime_diag::thread_cpu_ns()).map(|(from, to)| Duration::from_nanos(to - from));
        let _ = sender.send((returned, cpu));
    });
    Running { how, started: Instant::now(), done, thread }
}

impl Running {
    fn end(self) -> Ended {
        match self.done.recv_timeout(WITHIN.saturating_sub(self.started.elapsed())) {
            Ok((returned, cpu)) => Ended { how: self.how, returned: Some(returned), cpu, wall: self.started.elapsed() },
            // Still reading: its CPU so far, read while the thread lives. It
            // is left running.
            Err(_) => Ended { how: self.how, returned: None, cpu: cpu_of(&self.thread), wall: self.started.elapsed() },
        }
    }
}

/// The CPU time a thread that is still running has used.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn cpu_of(thread: &std::thread::JoinHandle<()>) -> Option<Duration> {
    use std::os::unix::thread::JoinHandleExt;
    let mut clock: libc::clockid_t = 0;
    let mut at = libc::timespec { tv_sec: 0, tv_nsec: 0 };
    // SAFETY: the thread has not been joined, so its handle is valid; each
    // call writes only the value it is given.
    let read = unsafe {
        libc::pthread_getcpuclockid(thread.as_pthread_t(), &mut clock) == 0 && libc::clock_gettime(clock, &mut at) == 0
    };
    read.then(|| Duration::new(at.tv_sec as u64, at.tv_nsec as u32))
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
fn cpu_of(_: &std::thread::JoinHandle<()>) -> Option<Duration> {
    None
}

impl Ended {
    /// The error it gave up with, once it waited without spinning.
    fn refused(self) -> anyhow::Error {
        let Ended { how, returned, cpu, wall } = self;
        let Some(returned) = returned else {
            panic!("{how}: still reading after {wall:?}, with {cpu:?} of CPU");
        };
        let error = match returned {
            Ok(status) => panic!("{how}: read {status:?} although the write never finished"),
            Err(error) => error,
        };
        assert_quiet(how, cpu, wall);
        error
    }

    /// What it read, once it waited without spinning.
    fn read(self) -> String {
        let Ended { how, returned, cpu, wall } = self;
        let returned = returned.unwrap_or_else(|| panic!("{how}: still reading after {wall:?}, with {cpu:?} of CPU"));
        assert_quiet(how, cpu, wall);
        returned.unwrap_or_else(|error| panic!("{how}: {error:#}"))
    }
}

/// A read that waited used little CPU: it slept, rather than spun.
fn assert_quiet(how: &str, cpu: Option<Duration>, wall: Duration) {
    if let Some(cpu) = cpu {
        assert!(cpu < wall / 4, "{how}: used {cpu:?} of CPU in {wall:?} of waiting");
    }
}

/// The busy error a read gave up with: retryable, naming only the Agent.
fn assert_busy(how: &str, error: &anyhow::Error) {
    assert!(error.downcast_ref::<RecordBusy>().is_some_and(|busy| busy.agent == "a"), "{how}: {error:#}");
}

/// A write that never finishes (its `Rewrite` neither done nor dropped)
/// leaves the version odd with no record lock held. Each read gives up
/// within its wait with `RecordBusy`, without spinning or keeping the record
/// lock, and a later read is refused at once.
#[test]
fn reads_give_up_on_a_version_a_write_left_odd() {
    let (_dir, store) = lab();
    store.insert(&detail("a")).unwrap();
    store.insert(&detail("b")).unwrap();
    let store = Arc::new(store);
    std::mem::forget(store.rewrite("a"));
    let reads: Vec<Running> = READS.iter().map(|how| start(&store, how, "a")).collect();
    // While they wait, the record lock is free and another Agent reads at once.
    let lock = store.record_lock("a");
    for _ in 0..5 {
        std::thread::sleep(Duration::from_millis(200));
        assert!(lock.try_lock_for(Duration::from_millis(50)).is_some(), "a waiting read kept the record lock");
        assert_eq!(read(&store, "view", "b").unwrap(), "working");
    }
    drop(lock);
    for read in reads {
        let how = read.how;
        assert_busy(how, &read.end().refused());
    }
    // The write it would wait for is older than the wait: refused at once.
    for how in READS {
        let at = Instant::now();
        assert_busy(how, &read(&store, how, "a").unwrap_err());
        assert!(at.elapsed() < Duration::from_secs(1), "{how} waited {:?} again", at.elapsed());
    }
}

/// A writer stuck in its commit holds the record lock with the version odd.
/// Each read waits for that lock only as long as its wait, then gives up;
/// once the write ends, each reads again.
#[test]
fn reads_give_up_on_a_record_lock_held_too_long() {
    let (_dir, store) = lab();
    store.insert(&detail("a")).unwrap();
    let store = Arc::new(store);
    let lock = store.record_lock("a");
    let held = lock.lock();
    let write = store.rewrite("a");
    let reads: Vec<Running> = READS.iter().map(|how| start(&store, how, "a")).collect();
    for read in reads {
        let how = read.how;
        assert_busy(how, &read.end().refused());
    }
    drop(write);
    drop(held);
    for how in READS {
        assert_eq!(read(&store, how, "a").unwrap(), "working", "{how}");
    }
}

/// A change that commits and then takes a while to show in memory: reads
/// started meanwhile wait for it and see it whole.
#[test]
fn reads_beside_a_slow_write_wait_for_it_and_see_it_whole() {
    let (_dir, store) = lab();
    store.insert(&detail("a")).unwrap();
    let store = Arc::new(store);
    let (committed, in_commit) = mpsc::channel();
    let writer = {
        let store = store.clone();
        std::thread::spawn(move || {
            AFTER_COMMIT.with(|hook| *hook.borrow_mut() = Some(Box::new(move || {
                let _ = committed.send(());
                std::thread::sleep(Duration::from_millis(300));
            })));
            store.record_event("a", "test/idle", &json!({}), Sel::Meta, |d| d.agent.status = "idle".into()).unwrap();
        })
    };
    in_commit.recv().unwrap();
    let reads: Vec<Running> = READS.iter().map(|how| start(&store, how, "a")).collect();
    for read in reads {
        assert_eq!(read.end().read(), "idle");
    }
    writer.join().unwrap();
}

/// A read of the Agent on the thread writing it, between its commit and
/// memory showing it (record lock held, version odd), gives up rather than
/// waiting for its own lock; the write then finishes.
#[test]
fn a_read_inside_a_write_of_the_same_agent_gives_up() {
    let (_dir, store) = lab();
    store.insert(&detail("a")).unwrap();
    let store = Arc::new(store);
    let (sender, inside) = mpsc::channel();
    let (finished, wrote) = mpsc::channel();
    {
        let store = store.clone();
        std::thread::spawn(move || {
            let reader = store.clone();
            AFTER_COMMIT.with(|hook| *hook.borrow_mut() = Some(Box::new(move || {
                let _ = sender.send(reader.view("a", Sel::Open).map(|_| ()).map_err(|error| format!("{error:#}")));
            })));
            let _ = finished.send(store.record_event("a", "test/idle", &json!({}), Sel::Meta, |d| d.agent.status = "idle".into()).is_ok());
        });
    }
    let read = inside.recv_timeout(WITHIN).expect("the read inside the write never ended");
    assert!(read.unwrap_err().contains("Agent a's record is being written"));
    assert!(wrote.recv_timeout(WITHIN).unwrap(), "the write did not finish");
    assert_eq!(read_now(&store, "a"), "idle");
}

fn read_now(store: &Store, id: &str) -> String {
    read(store, "view", id).unwrap()
}

/// A write that fails inside its commit leaves the version even: every read
/// answers at once.
#[test]
fn a_write_that_fails_in_its_commit_leaves_the_record_readable() {
    let (_dir, store) = lab();
    store.insert(&detail("a")).unwrap();
    // Refused after the write began: the Agent is still open.
    assert!(store.delete_closed_agent("a").is_err());
    for how in READS {
        let at = Instant::now();
        assert_eq!(read(&store, how, "a").unwrap(), "working", "{how}");
        assert!(at.elapsed() < Duration::from_secs(1), "{how} waited {:?}", at.elapsed());
    }
    // An Agent that does not exist (or no longer does) answers at once too.
    for how in READS {
        let at = Instant::now();
        let _ = read(&store, how, "none");
        assert!(at.elapsed() < Duration::from_secs(1), "{how} waited {:?}", at.elapsed());
    }
}

/// What kept a read waiting is logged, never shown to the user, and told
/// apart: an open write (where it began), an odd version with no write open,
/// or another cause (here the record lock of an active Agent held with its
/// version even). Each is logged once, however many reads give up on it.
#[test]
fn a_refusal_logs_whether_a_writer_an_odd_version_without_one_or_else_kept_it() {
    let (_dir, store) = lab();
    for id in ["a", "b", "c"] {
        store.insert(&detail(id)).unwrap();
    }
    let store = Arc::new(store);
    std::mem::forget(store.rewrite("a"));
    let opened = line!() - 1;
    store.memory.lock().unwrap().bump_version("b");
    store.hold_for_test("c").unwrap();
    let lock = store.record_lock("c");
    let held = lock.lock();
    let reads = [start(&store, "view", "a"), start(&store, "update_readiness", "b"), start(&store, "client_window", "c")];
    for read in reads {
        let how = read.how;
        let error = read.end().refused();
        assert!(error.downcast_ref::<RecordBusy>().is_some(), "{how}: {error:#}");
        assert!(!format!("{error:#}").contains("snapshot_tests.rs"), "{how}: the write's place is for the log only");
    }
    drop(held);
    let refusals = store.memory.lock().unwrap().refusals.clone();
    match refusals["a"].cause {
        Cause::Writer(at) => assert!(at.file().ends_with("snapshot_tests.rs") && at.line() == opened, "{at}"),
        other => panic!("a: {other:?}"),
    }
    assert_eq!(refusals["b"].cause, Cause::OddWithoutWriter);
    assert_eq!(refusals["c"].cause, Cause::Other("its record lock stayed held"));
    // Refused again for the same write: nothing new to log.
    assert!(read(&store, "view", "a").is_err());
    assert_eq!(store.memory.lock().unwrap().refusals["a"], refusals["a"]);
}

/// Retries after a version change count against the same bounds: a write
/// between every attempt's read and its check ends the read with
/// `RecordBusy` after at most `SNAPSHOT_ATTEMPTS` attempts.
#[test]
fn retries_after_a_version_change_are_bounded_too() {
    let (_dir, store) = lab();
    store.insert(&detail("a")).unwrap();
    let mut attempts = 0;
    let started = Instant::now();
    let read = store.client_window_racing("a", &Default::default(), || {
        attempts += 1;
        drop(store.rewrite("a"));
    });
    let error = read.err().expect("a read whose rows changed on every attempt succeeded");
    assert_busy("client_window", &error);
    assert!(attempts <= SNAPSHOT_ATTEMPTS, "{attempts} attempts");
    assert!(started.elapsed() < WITHIN, "{:?}", started.elapsed());
}

/// The attempt cap is what the pauses fit into the wait: neither bound cuts
/// the other short when attempts are quick.
#[test]
fn the_attempt_cap_is_what_the_pauses_fit_into_the_wait() {
    assert_eq!(SNAPSHOT_WAIT, BUSY_TIMEOUT);
    assert_eq!(SNAPSHOT_ATTEMPTS, 37);
    let paused: u64 = (1..=SNAPSHOT_ATTEMPTS).map(snapshot_pause_ms).sum();
    let wait = SNAPSHOT_WAIT.as_millis() as u64;
    assert!(paused <= wait && paused + snapshot_pause_ms(SNAPSHOT_ATTEMPTS + 1) > wait, "{paused} ms");
    assert_eq!((1..=12).map(snapshot_pause_ms).collect::<Vec<_>>(), [0, 0, 1, 2, 4, 8, 16, 32, 64, 100, 100, 100]);
}

/// A change of an Agent not held in memory makes room for it, which may
/// write another Agent's streamed output. That write is not part of this
/// Agent's: here it is held up behind another writer, and reads of the
/// changed Agent still answer at once (YN-258 r13).
#[test]
fn making_room_for_a_changed_agent_never_keeps_its_reads_waiting() {
    let (_dir, store) = lab();
    for n in 0..MAX_STREAMS {
        let id = format!("streaming-{n}");
        store.insert(&detail(&id)).unwrap();
        super::tests::stream(&store, &id, "item/agentMessage/delta", &json!({"turnId":"t","itemId":"reply","delta":"streamed "}));
    }
    store.insert(&detail("a")).unwrap();
    assert_eq!(store.streamed_records(), MAX_STREAMS);
    assert!(store.hot("a").is_none());
    let store = Arc::new(store);
    let (held, holding) = mpsc::channel();
    let (release, released) = mpsc::channel::<()>();
    let changing = {
        let store = store.clone();
        std::thread::spawn(move || {
            let other = store.clone();
            let mut once = Some((held, released));
            AFTER_COMMIT.with(|hook| *hook.borrow_mut() = Some(Box::new(move || {
                let Some((held, released)) = once.take() else { return };
                // Another writer asks for the writer this change still
                // holds, and so has it next.
                let other = other.clone();
                std::thread::spawn(move || {
                    let _writer = other.db.write().unwrap();
                    held.send(()).unwrap();
                    let _ = released.recv();
                });
                std::thread::sleep(Duration::from_millis(200));
            })));
            store.record_event("a", "test/idle", &json!({}), Sel::Meta, |d| d.agent.status = "idle".into()).unwrap();
        })
    };
    holding.recv_timeout(WITHIN).expect("the other writer never had the writer");
    let at = Instant::now();
    let answer = read(&store, "view", "a");
    let waited = at.elapsed();
    release.send(()).unwrap();
    changing.join().unwrap();
    assert_eq!(answer.map_err(|error| format!("{error:#}")).unwrap(), "idle");
    assert!(waited < Duration::from_secs(1), "the read waited {waited:?}");
    assert_eq!(store.streamed_records(), MAX_STREAMS);
    assert!(store.hot("a").is_some());
}

/// A closed Agent deleted while another thread was given its record lock
/// (it asked during the delete): that lock stays the Agent's one lock, and
/// whoever asks next waits for that thread rather than taking a second lock
/// of its own (YN-258 r14). Once nobody holds it, it goes.
#[test]
fn a_record_lock_given_out_during_a_delete_stays_the_agents_one_lock() {
    let (_dir, store) = lab();
    let mut closed = detail("a");
    closed.agent.status = "offline".into();
    closed.agent.closed_at = Some(now());
    store.insert(&closed).unwrap();
    let store = Arc::new(store);
    let given = store.record_lock("a");
    let holding = given.lock();
    let deleting = {
        let store = store.clone();
        std::thread::spawn(move || store.delete_closed_agent("a"))
    };
    // The map's, this thread's and the delete's.
    let deadline = Instant::now() + WITHIN;
    while Arc::strong_count(&given) < 3 {
        assert!(Instant::now() < deadline, "the delete never asked for the record lock");
        std::thread::sleep(Duration::from_millis(1));
    }
    drop(holding);
    deleting.join().unwrap().unwrap();
    // The thread that was given the lock goes on with it.
    let again = given.lock();
    let next = store.record_lock("a");
    assert!(Arc::ptr_eq(&next, &given), "a second record lock for the same Agent");
    assert!(next.try_lock().is_none());
    drop(again);
    drop((next, given));
    assert!(store.stream_tick(Duration::ZERO).failed.is_empty());
    assert!(!store.records.lock().unwrap().contains_key("a"));
}

/// A delete that nobody waits on leaves no record lock behind.
#[test]
fn a_deleted_agents_record_lock_goes_with_it() {
    let (_dir, store) = lab();
    let mut closed = detail("a");
    closed.agent.closed_at = Some(now());
    store.insert(&closed).unwrap();
    drop(store.record_lock("a"));
    store.delete_closed_agent("a").unwrap();
    assert!(!store.records.lock().unwrap().contains_key("a"));
}
