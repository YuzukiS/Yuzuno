//! Home widgets' scheduler and the user's own actions on them (YN-296 slice
//! 1c; design §6, with the lead's bounds in task comments 15581, 15602,
//! 15612 and 15640).
//!
//! - **Slots.** A widget's interval is aligned to the Unix epoch; a slot of a
//!   grant is written at most once. A Core that slept or was stopped makes up
//!   the slot it wakes in once, counting the slots it did not look at after
//!   the widget was due (`catchup`); a retry read when it is due is a
//!   scheduled read. The last slot a grant wrote is kept apart from its runs
//!   (store.rs `done_through`), so a slot pruned with its runs is still never
//!   written again after a restart, a clock set back or a catch-up.
//! - **One read per request.** A widget runs once at a time; reads of the
//!   same source with the same keys (fetch.rs `Plan::dedup`) share one
//!   request while it is under way, and reads at once are bounded in all
//!   and per host (limits.rs). A request a source asked to wait for is not
//!   sent again before then, by a run, a refresh or a trial: the wait counts
//!   from when the answer came, and is one time for every read of the
//!   request (`Service::read`). A backoff counts from then too, so the time
//!   a read waited for its turn or for the source is not taken from it.
//! - **Failures** (design §6.4): a key refused, missing or changed pauses the
//!   widget (`auth`) until the user acts; a source's Retry-After is waited
//!   for; any other failure backs off, interval × 2^(n−1) up to
//!   `maxBackoffMinutes`, and one that would fail again pauses the widget as
//!   failing after `pauseAfterFailures` in a row. A failure keeps the last
//!   good snapshot. A definition a later Core reads and this one cannot (one
//!   a newer Core enabled before a rollback: a later spec; spec.rs
//!   `Unsupported`) pauses its widget as failing at its first run
//!   (`spec_unsupported`), sending nothing and running nothing, and resuming
//!   it is refused (`spec_version`) until the user enables a version this
//!   Core reads. Any other failure Core has before reading is tried again
//!   after a minute (`core_error`).
//! - **The user's actions.** Enable (at least `minIntervalMinutes`, at most
//!   `maxActive` active), resume, pause, delete, refresh now and trial are
//!   the user's alone (routes.rs refuses an Agent's credential). A refresh
//!   joins a run going, is the last good read within `refreshCooldownSeconds`,
//!   and never goes before a wait the source asked for; a trial of the same
//!   version within the cooldown is refused. Pausing, enabling or deleting
//!   stops the run it replaced, never one started since (`cancel_before`);
//!   the late result of a run replaced is never written (store.rs).
//! - **Usage widgets** (quota_source.rs, PR2) run on the same slots but send
//!   nothing: a run shows the quota reader's readings of the accounts
//!   granted, at the readings' own time, and a trial wakes the reader for
//!   what it finds missing or stale. Neither waits for a request's turn.
//! - **Chains** (spec 2, design r2 §3, PR 2-1): a run reads each step in
//!   order (`read_chain`), each URL with what the steps before it kept, and
//!   a step's failure is named after it (`http_500@geo`). Every request,
//!   after any wait for its turn, and every use of a cached value is checked
//!   right before (guard.rs): a run whose widget was paused, enabled again
//!   or deleted, or whose key was set again, sends nothing more. A run that
//!   read with its grant's keys, of spec 1 too, writes its answer only while
//!   each of them is still the version granted, checked under the database
//!   writer with the keys held steady to the write (guard.rs `written`):
//!   one set again or removed meanwhile pauses the widget for its key. A spec 2
//!   run is bounded by the user's run limits (limits.rs `RunLimits`): its
//!   steps, its time and its answers' bytes together. Reads of the same
//!   request share only its answer: each run keeps its own values of it. A
//!   step with `cacheMinutes` keeps its values in memory (`Kept`) for its
//!   grant, epoch, mapping and request alone; a refresh the user asks for
//!   and a trial read every step anew, and a trial keeps nothing.
//! - **Trials of spec 2** (design r2 §5.2): Core checks the offer the page
//!   names before anything is resolved or sent (authorize.rs `trial`), one
//!   trial of a version runs at once (`trial_running`), and one that read
//!   every step and showed what Home would, with its offer unchanged to its
//!   end, gives the one-time ID that enables it (guard.rs `TrialBook`); one
//!   whose offer changed meanwhile is `stale` and gives none.
//! - **Transforms** (design r2 §4, PR 2-4, transform.rs). A version with one
//!   runs it only where transforms may run now (transform.rs `Capability`:
//!   the platform open, the user's switch on, the runner there and trusted),
//!   checked before anything is read: else a run sends nothing, starts
//!   nothing and pauses its widget as failing (`transforms_off`, or the
//!   runner's code), keeping its last good snapshot, and a trial, an enable
//!   and a resume are refused, while chains and fixed reads go on as ever.
//!   Once its reads are done a run or a trial waits for one of the runner's
//!   turns and the runner's file is read and checked; then the run or trial
//!   guard and the user's switch are read together, in one read of the
//!   database, and the runner starts with nothing awaited after that read
//!   (runner.rs `Gate`): a widget paused, enabled again or deleted, a key
//!   set again, or transforms turned off before it starts nothing. What
//!   commits after that read is not this check's to stop: a pause or a
//!   delete aborts the run, killing a runner it started, and a trial's
//!   result is checked against its offer again (`trial`). A run stopped
//!   while its transform runs kills the runner (runner.rs `Running`) and
//!   writes nothing. A trial
//!   runs the code once, only as its page confirmed it (authorize.rs
//!   `Confirm`). Turning transforms off pauses every active widget whose
//!   version runs one, stopping its run; turning them on resumes none
//!   (`save_run_limits`).
use super::{
    authorize::{self, Chain, Tried},
    chain::{self, Fault, Values},
    choices::{self, Chosen},
    fetch,
    fetch::{Class, Failure, Plan, Reader, Reading},
    guard::{self, Stop, TrialBook},
    limits::{self, Limits, RunLimits},
    map::{self, Mapped},
    quota_source::{self, Shown},
    runner::{self, Gate, ProcessRunner, Runner},
    secrets::{Keys, Redactor},
    spec::{self, Spec, Transform},
    store::{self, Authorization, Grant, OnFailure, Outcome, Paused, Point, Run, State, Then, Trigger, Widget},
    transform::{self, Capability, Closed, Failed},
    view,
};
use crate::workspace::Workspace;
use anyhow::{bail, ensure, Context as _, Result};
use chrono::{DateTime, TimeZone as _, Utc};
use futures_util::future::{BoxFuture, FutureExt as _, Shared, WeakShared};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};
use tokio::{sync::Semaphore, task::AbortHandle};

/// The longest the scheduler sleeps (as the card refresh's `LOOK`); a Core
/// that starts spreads the reads due over as long.
pub(crate) const LOOK: Duration = Duration::from_secs(30);
/// A failure Core itself had before reading, tried again after this.
const AFTER_CORE_ERROR: Duration = Duration::from_secs(60);
/// Why a run of a definition of a later spec than this Core reads failed.
const SPEC_UNSUPPORTED: &str = "spec_unsupported";
/// Steps' values cached at most, in all; the one nearest its end goes first.
const KEPT_MOST: usize = 256;

/// How a read ended, the same for every read that shared it: what it got,
/// and when the answer came, which a source's wait and a backoff count from.
type Ended = (Result<Reading, Failure>, DateTime<Utc>);
type Read = BoxFuture<'static, Flown>;
/// The check right before a request is sent (guard.rs), as the run or trial
/// that sends it makes it.
type Check = Arc<dyn Fn() -> BoxFuture<'static, Result<(), Stop>> + Send + Sync>;

/// How a request under way ended: sent and answered, or stopped by the
/// check of the read that would have sent it, before it was sent.
#[derive(Clone)]
enum Flown {
    Sent(Ended),
    Stopped(Stop),
}

/// The scheduler's state in memory (`Workspace::widgets`).
#[derive(Default)]
pub(crate) struct Service {
    started: OnceLock<()>,
    pub(crate) wake: tokio::sync::Notify,
    inner: Mutex<Inner>,
    /// A test's network (fetch.rs `TestNet`); without one, a test reads
    /// nothing, and never the public network.
    #[cfg(test)]
    pub(crate) test: Mutex<Option<super::fetch::TestNet>>,
    /// While set, the background loop looks at nothing: a test ticks itself.
    #[cfg(test)]
    pub(crate) hold: std::sync::atomic::AtomicBool,
    /// Where a test holds Core between two steps, to come between them.
    #[cfg(test)]
    pub(crate) gaps: Mutex<HashMap<&'static str, Gap>>,
    /// The IDs of trials of spec 2 that may enable their version.
    pub(crate) tried: TrialBook,
    /// The searches of lists the user chooses, and their adds (choices.rs).
    pub(crate) searches: choices::Searches,
    /// How many times a run used a step's cached values, for a test.
    #[cfg(test)]
    pub(crate) cache_hits: std::sync::atomic::AtomicUsize,
    /// What runs transforms: the runner process this Core was given
    /// (runner.rs `ProcessRunner::from_env`), or a test's stand-in.
    runner: OnceLock<Arc<dyn Runner>>,
    /// A test's own platform for transforms (`set_platform`): open or
    /// closed whatever this Core was built for, or, unset, as it was built
    /// (runner.rs `TRANSFORM_PLATFORMS`). A test's alone: nothing in a build
    /// that is not a test's opens or closes one.
    #[cfg(test)]
    platform: Mutex<Option<bool>>,
}

/// A test's hold at one step: Core says it `reached` it, then waits for `go`.
#[cfg(test)]
pub(crate) struct Gap {
    pub(crate) reached: tokio::sync::oneshot::Sender<()>,
    pub(crate) go: tokio::sync::oneshot::Receiver<()>,
}

#[derive(Default)]
struct Inner {
    /// Each widget's run going now.
    running: HashMap<String, Going>,
    /// Reads under way, by request (`Plan::dedup`).
    flights: HashMap<String, WeakShared<Read>>,
    /// Until when a request may not be sent, as its source asked.
    gates: HashMap<String, DateTime<Utc>>,
    /// When each version of a widget was last tried.
    trials: HashMap<(String, i64), Instant>,
    /// The versions being tried now.
    trying: HashSet<(String, i64)>,
    /// Steps' values kept for their `cacheMinutes`.
    kept: HashMap<Kept, Cached>,
    all: Option<(u32, Arc<Semaphore>)>,
    hosts: HashMap<String, (u32, Arc<Semaphore>)>,
}

/// What a step's cached values are kept apart by (design r2 §3.4): its
/// widget's grant and epoch, the step, what it keeps of an answer, and the
/// request (its URL, headers and keys, fetch.rs `Plan::dedup`). Another
/// widget, grant or epoch, another mapping or another key never reads them.
#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct Kept {
    widget: String,
    grant: String,
    epoch: i64,
    step: String,
    mapping: String,
    request: String,
}

struct Cached {
    values: Values,
    until: Instant,
}

/// Why a read was not sent.
enum NotSent {
    /// Its source asked not to be read before then.
    Gated(DateTime<Utc>),
    /// The check right before it stopped it (guard.rs).
    Stopped(Stop),
}

/// A trial going: the version is not tried again until it ends.
struct Trying {
    service: Arc<Service>,
    key: (String, i64),
}

impl Drop for Trying {
    fn drop(&mut self) {
        self.service.inner.lock().unwrap().trying.remove(&self.key);
    }
}

struct Going {
    run_id: String,
    /// The widget's epoch the run started under (store.rs).
    epoch: i64,
    abort: AbortHandle,
}

fn permits(slot: &mut Option<(u32, Arc<Semaphore>)>, size: u32) -> Arc<Semaphore> {
    match slot {
        Some((held, semaphore)) if *held == size => semaphore.clone(),
        _ => {
            let semaphore = Arc::new(Semaphore::new(size.max(1) as usize));
            *slot = Some((size, semaphore.clone()));
            semaphore
        }
    }
}

impl Service {
    /// Holds here while a test has a gap at `at` (`Gap`); nothing in a build
    /// that is not a test's.
    pub(super) async fn gap(&self, at: &'static str) {
        #[cfg(test)]
        {
            let gap = self.gaps.lock().unwrap().remove(at);
            if let Some(Gap { reached, go }) = gap {
                let _ = reached.send(());
                let _ = go.await;
            }
        }
        #[cfg(not(test))]
        let _ = at;
    }

    /// What runs this Core's transforms.
    fn runner(&self) -> Arc<dyn Runner> {
        self.runner.get_or_init(|| Arc::new(ProcessRunner::from_env())).clone()
    }

    /// A test's runner, set before anything runs a transform.
    #[cfg(test)]
    pub(crate) fn use_runner(&self, runner: Arc<dyn Runner>) {
        assert!(self.runner.set(runner).is_ok(), "a test sets its runner once, before anything runs a transform");
    }

    /// Whether transforms are open on this Core's platform (runner.rs
    /// `TRANSFORM_PLATFORMS`).
    fn platform_open(&self) -> bool {
        #[cfg(test)]
        if let Some(open) = *self.platform.lock().unwrap() {
            return open;
        }
        runner::platform_open()
    }

    /// A test's Core takes its platform as open, or as closed, for
    /// transforms from now on, whatever it was built for: what a test of
    /// either state asserts holds on every platform CI runs it on.
    #[cfg(test)]
    pub(crate) fn set_platform(&self, open: bool) {
        *self.platform.lock().unwrap() = Some(open);
    }

    /// Whether a transform may run now with `run_limits` (design r2 §4.10):
    /// the first of the platform, the user's switch and the runner's check
    /// that fails. A platform not open checks nothing more.
    pub(crate) async fn transforms(&self, run_limits: &RunLimits) -> Result<(), Closed> {
        if !self.platform_open() {
            return Err(Closed::Unsupported);
        }
        if !run_limits.transforms_on() {
            return Err(Closed::Off);
        }
        self.runner().check().await.map_err(Closed::Runner)
    }

    /// The run of a widget going now.
    pub(crate) fn going(&self, widget_id: &str) -> Option<String> {
        self.inner.lock().unwrap().running.get(widget_id).map(|going| going.run_id.clone())
    }

    /// Stops the run of a widget going now, whatever it started under: the
    /// widget is gone. Its request goes with it unless another read shares it.
    /// Its cached values go too.
    fn cancel(&self, widget_id: &str) {
        let mut inner = self.inner.lock().unwrap();
        inner.kept.retain(|kept, _| kept.widget != widget_id);
        if let Some(going) = inner.running.remove(widget_id) {
            going.abort.abort();
        }
    }

    /// Stops the run of a widget going under an epoch before `epoch`: the run
    /// an enable, a pause or a resume that left the widget at `epoch`
    /// replaced, never one started since under the epoch it left.
    fn cancel_before(&self, widget_id: &str, epoch: i64) {
        let mut inner = self.inner.lock().unwrap();
        // No run under an earlier epoch reads them again.
        inner.kept.retain(|kept, _| kept.widget != widget_id || kept.epoch >= epoch);
        if inner.running.get(widget_id).is_some_and(|going| going.epoch < epoch) {
            if let Some(going) = inner.running.remove(widget_id) {
                going.abort.abort();
            }
        }
    }

    fn finished(&self, widget_id: &str, run_id: &str) {
        let mut inner = self.inner.lock().unwrap();
        if inner.running.get(widget_id).is_some_and(|going| going.run_id == run_id) {
            inner.running.remove(widget_id);
        }
    }

    fn gated(&self, dedup: &str, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
        self.inner.lock().unwrap().gates.get(dedup).copied().filter(|until| *until > now)
    }

    fn gate(&self, dedup: &str, until: DateTime<Utc>) {
        let mut inner = self.inner.lock().unwrap();
        let now = Utc::now();
        inner.gates.retain(|_, at| *at > now);
        let at = inner.gates.entry(dedup.to_owned()).or_insert(until);
        *at = (*at).max(until);
    }

    fn reader(&self, limits: &Limits) -> Option<Reader> {
        #[cfg(test)]
        let test = Some(self.test.lock().unwrap().clone()?);
        Some(Reader {
            timeout: limits.timeout(),
            max_bytes: limits.max_bytes(),
            #[cfg(test)]
            test,
        })
    }

    /// Reads `plan`, sharing a read of the same request under way, waiting
    /// for its turn or sent. Not sent, with the time it waits for, while its
    /// source asked not to be read before then: checked under the same lock
    /// a read is shared under, and a wait the answer asks for is set before
    /// the read ends, so no read of the request starts between the two. Not
    /// sent either when `check` (guard.rs) stops it: right before it is
    /// sent, after its wait for its turn, as the read that sends it checks;
    /// and right before a read shares it. A read shared whose sender was
    /// stopped before sending reads anew, with its own check.
    async fn read(self: &Arc<Self>, plan: Plan, limits: &Limits, check: Check) -> Result<Ended, NotSent> {
        let plan = Arc::new(plan);
        loop {
            let (flight, shared) = {
                let mut inner = self.inner.lock().unwrap();
                match inner.flights.get(&plan.dedup).and_then(WeakShared::upgrade) {
                    Some(flight) => (flight, true),
                    None => {
                        if let Some(until) = self.gated_in(&inner, &plan.dedup) {
                            return Err(NotSent::Gated(until));
                        }
                        let flight = self.flight(&mut inner, plan.clone(), limits, check.clone());
                        if let Some(weak) = flight.downgrade() {
                            inner.flights.insert(plan.dedup.clone(), weak);
                        }
                        (flight, false)
                    }
                }
            };
            if shared {
                check().await.map_err(NotSent::Stopped)?;
            }
            match self.landed(flight).await {
                Flown::Sent(ended) => return Ok(ended),
                Flown::Stopped(stop) if !shared => return Err(NotSent::Stopped(stop)),
                // Its sender stopped before it was sent: this read sends it, if its own check lets it.
                Flown::Stopped(_) => {}
            }
        }
    }

    /// The request of `plan`, sent once it has its turn among all reads and
    /// its host's, and `check` lets it.
    fn flight(self: &Arc<Self>, inner: &mut Inner, plan: Arc<Plan>, limits: &Limits, check: Check) -> Shared<Read> {
        let all = permits(&mut inner.all, limits.concurrency);
        let host = host_permits(&mut inner.hosts, plan.targets().join(","), limits.per_host_concurrency);
        let reader = self.reader(limits);
        let service = Arc::downgrade(self);
        let read: Read = async move {
            let _all = all.acquire_owned().await;
            let _host = host.acquire_owned().await;
            if let Some(service) = service.upgrade() {
                service.gap("turn").await;
            }
            if let Err(stop) = check().await {
                // No read shares it from now: one that shared it reads anew.
                if let Some(service) = service.upgrade() {
                    service.inner.lock().unwrap().flights.remove(&plan.dedup);
                }
                return Flown::Stopped(stop);
            }
            let read = match reader {
                Some(reader) => reader.read(&plan).await,
                None => Err(Failure::Connect),
            };
            let at = Utc::now();
            if let (Err(failure), Some(service)) = (&read, service.upgrade()) {
                if let Some(until) = asked_until(failure, at) {
                    service.gate(&plan.dedup, until);
                }
            }
            Flown::Sent((read, at))
        }
        .boxed();
        read.shared()
    }

    fn gated_in(&self, inner: &Inner, dedup: &str) -> Option<DateTime<Utc>> {
        inner.gates.get(dedup).copied().filter(|until| *until > Utc::now())
    }

    async fn landed(&self, flight: Shared<Read>) -> Flown {
        let ended = flight.await;
        self.inner.lock().unwrap().flights.retain(|_, weak| weak.upgrade().is_some());
        ended
    }

    /// A step's values cached under `kept`, while they last.
    fn cached(&self, kept: &Kept) -> Option<Values> {
        self.inner.lock().unwrap().kept.get(kept).filter(|cached| cached.until > Instant::now()).map(|cached| cached.values.clone())
    }

    /// Keeps a step's values for `minutes`.
    fn keep(&self, kept: Kept, values: Values, minutes: u32) {
        let mut inner = self.inner.lock().unwrap();
        let now = Instant::now();
        inner.kept.retain(|_, cached| cached.until > now);
        while inner.kept.len() >= KEPT_MOST {
            let Some(first) = inner.kept.iter().min_by_key(|(_, cached)| cached.until).map(|(kept, _)| kept.clone()) else { break };
            inner.kept.remove(&first);
        }
        inner.kept.insert(kept, Cached { values, until: now + Duration::from_secs(u64::from(minutes) * 60) });
    }

    /// A test's cached values made `by` older.
    #[cfg(test)]
    pub(crate) fn age_kept(&self, by: Duration) {
        for cached in self.inner.lock().unwrap().kept.values_mut() {
            // On a machine up for less than `by`, as long ago as it goes: past already.
            cached.until = cached.until.checked_sub(by).unwrap_or_else(Instant::now);
        }
    }

    /// How many steps' values are cached now.
    #[cfg(test)]
    pub(crate) fn kept_count(&self) -> usize {
        let now = Instant::now();
        self.inner.lock().unwrap().kept.values().filter(|cached| cached.until > now).count()
    }
}

/// Until when `failure`, an answer that came `at`, asked not to be read
/// again: a 429's or a 503's Retry-After, from when it came (fetch.rs turns
/// a date into the time left then).
fn asked_until(failure: &Failure, at: DateTime<Utc>) -> Option<DateTime<Utc>> {
    match failure {
        Failure::RateLimited { retry_after: Some(wait), .. } => chrono::Duration::from_std(*wait).ok().map(|wait| at + wait),
        _ => None,
    }
}

fn host_permits(hosts: &mut HashMap<String, (u32, Arc<Semaphore>)>, host: String, size: u32) -> Arc<Semaphore> {
    match hosts.get(&host) {
        Some((held, semaphore)) if *held == size => semaphore.clone(),
        _ => {
            let semaphore = Arc::new(Semaphore::new(size.max(1) as usize));
            hosts.insert(host, (size, semaphore.clone()));
            semaphore
        }
    }
}

/// The slot `at` is in, for an interval of `minutes`.
pub(crate) fn slot_of(at: DateTime<Utc>, minutes: u32) -> DateTime<Utc> {
    let step = i64::from(minutes.max(1)) * 60;
    Utc.timestamp_opt(at.timestamp().div_euclid(step) * step, 0).single().unwrap_or(at)
}

/// A slot as runs and `done_through` keep it: one fixed-width UTC form, so
/// text order is time order.
pub(crate) fn slot_text(at: DateTime<Utc>) -> String {
    at.format("%Y-%m-%dT%H:%M:%SZ").to_string()
}

fn parse(text: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(text).ok().map(|at| at.with_timezone(&Utc))
}

/// How long the `n`th failure in a row backs off: interval × 2^(n−1), at
/// most `max_minutes`.
pub(crate) fn backoff(minutes: u32, failures_before: i64, max_minutes: u32) -> chrono::Duration {
    let factor = 1i64 << failures_before.clamp(0, 20);
    chrono::Duration::minutes(i64::from(minutes).saturating_mul(factor).min(i64::from(max_minutes)))
}

/// The interval a widget runs at: its definition's, and never shorter than
/// the limits allow now.
fn interval(spec: &Spec, limits: &Limits) -> u32 {
    spec.interval_minutes.max(limits.min_interval_minutes)
}

pub(super) fn announce(ws: &Workspace) {
    let _ = ws.changes.send(json!({"type": "workspace.changed", "scope": "widgets"}));
}

/// Whether a transform may run now (`Service::transforms`), with the user's
/// run limits as they are.
async fn transforms_now(ws: &Arc<Workspace>) -> Result<(), Closed> {
    if !ws.widgets.platform_open() {
        return Err(Closed::Unsupported);
    }
    match ws.stored(|store| limits::run_limits(&*store.db.read()?)).await {
        Ok(run_limits) => ws.widgets.transforms(&run_limits).await,
        // Not read: as off, which runs nothing.
        Err(_) => Err(Closed::Off),
    }
}

/// What the list and an Agent read of transforms (design r2 §4.10, §5.5).
pub(crate) async fn capability(ws: &Arc<Workspace>) -> Capability {
    transforms_now(ws).await.err().map_or(Capability::Ready, |closed| closed.capability())
}

/// Refused with `closed`'s code when version `version` of `widget_id`
/// runs a transform: drafted and shown, it is neither enabled nor resumed
/// while none may run. A version not there or not read is left to the
/// caller's own refusal.
fn runs_code_only_if(db: &rusqlite::Connection, widget_id: &str, version: i64, closed: Option<&Closed>) -> Result<()> {
    let Some(closed) = closed else { return Ok(()) };
    let Some(stored) = store::version(db, widget_id, version)? else { return Ok(()) };
    if spec::parse(&stored.spec).is_ok_and(|spec| spec.transform.is_some()) {
        return Err(closed.refusal(&format!("version {version} of widget {widget_id}")));
    }
    Ok(())
}

/// An active widget with what its schedule needs.
struct Due {
    /// Its list the user chooses is empty: nothing to read (choices.rs).
    idle: bool,
    widget: Widget,
    minutes: u32,
    done_through: Option<String>,
}

/// What a look at the widgets started, and when one is due next.
pub(crate) struct Ticked {
    pub(crate) started: Vec<Run>,
    pub(crate) next: Option<DateTime<Utc>>,
}

/// One look at every active widget at `now`: each due starts its run, the
/// slot it is in, unless that slot was written already. With `spread`, each
/// read waits up to `LOOK` first, as a Core that starts does.
pub(crate) async fn tick(ws: &Arc<Workspace>, now: DateTime<Utc>, spread: bool) -> Result<Ticked> {
    let active = ws.stored(|store| {
        let db = store.db.read()?;
        let limits = limits::get(&db)?;
        let mut due = Vec::new();
        for widget in store::list(&db)?.into_iter().filter(|widget| widget.state == State::Active) {
            let Some(grant) = &widget.grant else { continue };
            let Some(version) = store::version(&db, &widget.id, grant.version)? else { continue };
            let parsed = spec::parse(&version.spec).ok();
            let minutes = parsed.as_ref().map_or(limits.min_interval_minutes, |spec| interval(spec, &limits));
            let idle = match &parsed {
                Some(spec) => choices::of(&db, &widget.id, spec)?.is_some_and(|(_, list)| list.items.is_empty()),
                None => false,
            };
            let done_through = store::done_through(&db, &grant.id)?;
            due.push(Due { idle, widget, minutes, done_through });
        }
        Ok(due)
    })
    .await?;
    let mut ticked = Ticked { started: Vec::new(), next: None };
    for Due { idle, widget, minutes, done_through } in active {
        let Some(next_due) = widget.next_due.as_deref().and_then(parse) else { continue };
        let ready = widget.retry_at.as_deref().and_then(parse).map_or(next_due, |retry| retry.max(next_due));
        if ready > now {
            ticked.next = Some(ticked.next.map_or(ready, |next| next.min(ready)));
            continue;
        }
        if ws.widgets.going(&widget.id).is_some() {
            continue;
        }
        let step = chrono::Duration::minutes(minutes.into());
        let slot = slot_of(now, minutes);
        // An empty list reads nothing: on to the next slot, with no run, until a place is added.
        if idle {
            let (id, epoch, after) = (widget.id.clone(), widget.epoch, slot + step);
            let text = slot_text(after);
            ws.stored(move |store| store::advance(&*store.db.write()?, &id, epoch, &text)).await?;
            ticked.next = Some(ticked.next.map_or(after, |next| next.min(after)));
            continue;
        }
        let through = done_through.as_deref().and_then(parse);
        if through.is_some_and(|through| slot <= through) {
            // Written already: on to the slot after the last one written.
            let after = slot.max(through.unwrap_or(slot)) + step;
            let (id, epoch, text) = (widget.id.clone(), widget.epoch, slot_text(after));
            ws.stored(move |store| store::advance(&*store.db.write()?, &id, epoch, &text)).await?;
            ticked.next = Some(ticked.next.map_or(after, |next| next.min(after)));
            continue;
        }
        // Slots a Core asleep or stopped did not look at after the widget was
        // due (its next slot, or a retry's time): a retry read when it is due
        // misses none.
        let missed = ((slot - slot_of(ready, minutes)).num_seconds() / step.num_seconds()).max(0);
        let trigger = if missed > 0 { Trigger::Catchup } else { Trigger::Schedule };
        let (id, text) = (widget.id.clone(), slot_text(slot));
        let Some(run) = ws.stored(move |store| store::start_run(&*store.db.write()?, &id, &text, trigger, missed)).await? else {
            continue;
        };
        ws.widgets.gap("launch").await;
        let delay = if spread { Duration::from_millis((uuid::Uuid::new_v4().as_u128() % LOOK.as_millis()) as u64) } else { Duration::ZERO };
        launch(ws, run.clone(), delay);
        ticked.started.push(run);
    }
    Ok(ticked)
}

/// Starts `run` on a task of its own, known as the widget's run going.
fn launch(ws: &Arc<Workspace>, run: Run, delay: Duration) {
    let service = ws.widgets.clone();
    let mut inner = service.inner.lock().unwrap();
    let task = ws.clone();
    let (widget_id, run_id, epoch) = (run.widget_id.clone(), run.id.clone(), run.epoch);
    let handle = crate::runtime_diag::spawn("widget run", async move {
        if let Err(error) = execute(&task, &run, delay).await {
            eprintln!("Home widget {}: {error:#}", run.widget_id);
        }
        task.widgets.finished(&run.widget_id, &run.id);
        announce(&task);
    });
    // A run started under an earlier epoch than the run going never takes
    // its place: the widget has left that epoch, so the run finds itself
    // superseded and sends nothing. A run going under an earlier epoch is
    // replaced by this one, and stops.
    match inner.running.get(&widget_id) {
        Some(going) if going.epoch > epoch => {}
        _ => {
            if let Some(earlier) = inner.running.insert(widget_id, Going { run_id, epoch, abort: handle.abort_handle() }) {
                earlier.abort.abort();
            }
        }
    }
}

/// What a run found before reading: what to read it with, or a definition
/// of a later spec than this Core reads.
enum Ready {
    Run(Box<Prepared>),
    Unsupported,
    /// Its list the user chooses is empty (choices.rs).
    Idle,
}

/// What a run is read and shown with.
struct Prepared {
    spec: Spec,
    failures: i64,
    previous: Option<Value>,
    /// The run's grant's history, for a transform that takes it.
    history: Vec<Point>,
    limits: Limits,
    run_limits: RunLimits,
    reads: Reads,
}

/// What a run reads: its requests planned under its grant, or what a usage
/// widget's accounts show from the quota reader's readings.
enum Reads {
    Request(Result<Box<Chain>>),
    Usage(Result<Shown, Failure>),
}

async fn execute(ws: &Arc<Workspace>, run: &Run, delay: Duration) -> Result<()> {
    if !delay.is_zero() {
        tokio::time::sleep(delay).await;
    }
    let (id, keys) = (run.widget_id.clone(), Keys::of(&ws.data_dir));
    let (run_grant, run_epoch) = (run.grant_id.clone(), run.epoch);
    // `current` is false once the widget left the grant and epoch the run started under.
    let prepared = ws.stored(move |store| {
        let db = store.db.read()?;
        let widget = store::widget(&db, &id)?.with_context(|| format!("not_found: no widget {id}"))?;
        let grant = widget.grant.clone().with_context(|| format!("not_enabled: widget {id} has no grant"))?;
        let version = store::version(&db, &id, grant.version)?.with_context(|| format!("not_found: no version {}", grant.version))?;
        let current = widget.state == State::Active && grant.id == run_grant && widget.epoch == run_epoch;
        let spec = match spec::parse(&version.spec) {
            Ok(spec) => spec,
            Err(error) if error.is::<spec::Unsupported>() => return Ok((current, Ready::Unsupported)),
            Err(error) => return Err(error),
        };
        let reads = if spec.is_quota() {
            Reads::Usage(quota_source::show(&db, &keys.routing(), &grant.account)?)
        } else {
            Reads::Request(authorize::refresh(&db, &keys, &widget).map(Box::new))
        };
        if let Reads::Request(Ok(chain)) = &reads {
            if chain.chosen.as_ref().is_some_and(|chosen| chosen.ids.is_empty()) {
                return Ok((current, Ready::Idle));
            }
        }
        let history = if spec.transform.is_some() { store::grant_history(&db, &run_grant)? } else { Vec::new() };
        Ok((current, Ready::Run(Box::new(Prepared {
            spec,
            failures: widget.failures,
            previous: store::snapshot(&db, &id)?.map(|snapshot| snapshot.body),
            history,
            limits: limits::get(&db)?,
            run_limits: limits::run_limits(&db)?,
            reads,
        }))))
    })
    .await;
    // A version with a transform reads nothing while none may run (design r2 §4.10).
    let closed = match &prepared {
        Ok((true, Ready::Run(prepared))) if prepared.spec.transform.is_some() => ws.widgets.transforms(&prepared.run_limits).await.err(),
        _ => None,
    };
    // The list it read with, whose late read is of another list once it changed.
    let chosen = match &prepared {
        Ok((_, Ready::Run(prepared))) => match &prepared.reads {
            Reads::Request(Ok(chain)) => chain.chosen.clone(),
            _ => None,
        },
        _ => None,
    };
    // `sent`: it read with its grant's keys (not a usage widget's readings).
    let (outcome, then, points, sent) = match prepared {
        Err(error) => {
            eprintln!("Home widget {}: {error:#}", run.widget_id);
            let (outcome, then) = core_error();
            (outcome, then, 0, false)
        }
        // Paused, enabled again or restored since it started: nothing is sent.
        Ok((false, _)) => (Outcome::Cancelled { reason: store::SUPERSEDED.into() }, Then::default(), 0, false),
        // No later run could read it either: it pauses now, sending nothing,
        // and keeps its last good snapshot. The pause is written only while
        // the widget is still under this run's grant and epoch (store.rs `commit`).
        // Its list is empty: it sends nothing and writes nothing.
        Ok((true, Ready::Idle)) => (Outcome::Cancelled { reason: choices::EMPTY.into() }, Then::default(), 0, false),
        Ok((true, Ready::Unsupported)) => {
            eprintln!("Home widget {}: its definition is one a later Core reads, not this one; paused", run.widget_id);
            let then = Then { next_due: None, failure: Some(OnFailure::Pause(Paused::Failing)) };
            (Outcome::Failed { reason: SPEC_UNSUPPORTED.into() }, then, 0, false)
        }
        // It sends nothing and starts nothing, and pauses as failing, keeping its last good snapshot.
        Ok((true, Ready::Run(_))) if closed.is_some() => {
            let reason = closed.as_ref().map_or(transform::OFF, Closed::code);
            let then = Then { next_due: None, failure: Some(OnFailure::Pause(Paused::Failing)) };
            (Outcome::Failed { reason: reason.into() }, then, 0, false)
        }
        Ok((true, Ready::Run(prepared))) => {
            let points = prepared.limits.history_points as usize;
            let sent = matches!(prepared.reads, Reads::Request(Ok(_)));
            let (outcome, then) = read_and_map(ws, run, *prepared).await;
            (outcome, then, points, sent)
        }
    };
    ws.widgets.gap("commit").await;
    let (run_id, widget_id, grant_id, epoch) = (run.id.clone(), run.widget_id.clone(), run.grant_id.clone(), run.epoch);
    let keys = Keys::of(&ws.data_dir);
    ws.stored(move |store| {
        let db = store.db.write()?;
        // The list changed since it was read (a place added, removed or moved): what was read is not written.
        let (outcome, then) = match &chosen {
            Some(chosen) if choices::revision(&db, &widget_id, &chosen.name)? != chosen.revision => {
                (Outcome::Cancelled { reason: store::SUPERSEDED.into() }, Then::default())
            }
            _ => (outcome, then),
        };
        if !sent {
            return store::commit(&db, &run_id, outcome, points, &then);
        }
        // Lock order: the database writer, then the key file's (secrets.rs
        // `Keys::steady`), each taken without a wait for the network; a key
        // change takes the key file's alone.
        keys.steady(|keys| {
            let (outcome, then) = checked_write(guard::written(&db, keys, &widget_id, &grant_id, epoch), outcome, then);
            store::commit(&db, &run_id, outcome, points, &then)
        })
    })
    .await?;
    Ok(())
}

/// What a run that read with its grant's keys writes, as `check` (guard.rs
/// `written`) finds the keys: what it ended with, while they are the
/// versions granted. Else it writes nothing it read: the widget pauses for
/// its key, as when a step finds it (`secret_changed`, `secret_missing`),
/// not as an ordinary failure that is tried again. A run that ended
/// cancelled, or paused for a key already, keeps its own reason.
fn checked_write(check: Result<(), Stop>, outcome: Outcome, then: Then) -> (Outcome, Then) {
    let kept = matches!(outcome, Outcome::Cancelled { .. }) || matches!(then.failure, Some(OnFailure::Pause(Paused::Auth)));
    match check {
        Ok(()) | Err(Stop::Superseded) => (outcome, then),
        _ if kept => (outcome, then),
        Err(Stop::Key(failure)) => {
            (Outcome::Failed { reason: failure.code() }, Then { next_due: None, failure: Some(OnFailure::Pause(Paused::Auth)) })
        }
        Err(Stop::Core) => core_error(),
    }
}

/// A failure Core itself had before reading: tried again after a minute.
fn core_error() -> (Outcome, Then) {
    let at = Utc::now() + chrono::Duration::seconds(AFTER_CORE_ERROR.as_secs() as i64);
    (Outcome::Failed { reason: "core_error".into() }, Then { next_due: None, failure: Some(OnFailure::Retry { at: at.to_rfc3339() }) })
}

/// A failure's reason as a run keeps it: its code, and the step it was at
/// unless that is the source (`http_500@geo`).
fn reason(code: String, step: Option<&str>) -> String {
    match step {
        Some(step) => format!("{code}@{step}"),
        None => code,
    }
}

/// How a run's reads ended short of an answer to show.
enum Ending {
    /// A step failed, its answer having come `at`; `request` is the request
    /// it sent, when it sent one.
    Failed { fault: Fault, step: Option<String>, at: DateTime<Utc>, request: Option<String> },
    /// A step's source asked not to be read before `until`: not sent.
    Gated { until: DateTime<Utc>, step: Option<String> },
    /// The check before a step stopped the run (guard.rs).
    Stopped { stop: Stop, step: Option<String> },
}

/// A run or trial guard (guard.rs) as one read of the database: what a
/// `Check` asks each time it is called, and what a transform's gate asks
/// with the user's switch in the same read.
type Guard = Arc<dyn Fn(&rusqlite::Connection) -> Result<(), Stop> + Send + Sync>;

/// `guard`, read each time the check is called.
fn checked(ws: &Arc<Workspace>, guard: Guard) -> Check {
    let ws = ws.clone();
    Arc::new(move || {
        let (ws, guard) = (ws.clone(), guard.clone());
        async move { ws.stored(move |store| Ok(guard(&*store.db.read()?))).await.unwrap_or(Err(Stop::Core)) }.boxed()
    })
}

/// The run guard for the step `read` of a read of widget `widget_id` under
/// `grant_id` at `epoch` (guard.rs `run`), with the list it sends still the
/// revision `chosen` read (guard.rs `listed`).
fn run_guard(ws: &Arc<Workspace>, widget_id: &str, grant_id: &str, epoch: i64, chosen: Option<&Chosen>, read: &chain::Read) -> Guard {
    let (data_dir, id, grant, chosen) = (ws.data_dir.clone(), widget_id.to_owned(), grant_id.to_owned(), chosen.cloned());
    let (slots, host) = (read.slots(), read.host().to_owned());
    Arc::new(move |db| {
        guard::run(db, &Keys::of(&data_dir), &id, &grant, epoch, &slots, &host)?;
        guard::listed(db, &id, chosen.as_ref())
    })
}

/// The trial guard for the step `read` (guard.rs `trial`), with the list it
/// sends still the revision `chosen` read (guard.rs `listed`).
fn trial_guard(ws: &Arc<Workspace>, widget_id: &str, version: i64, account: &str, chosen: Option<&Chosen>, read: &chain::Read) -> Guard {
    let (data_dir, id, account, slots, chosen) = (ws.data_dir.clone(), widget_id.to_owned(), account.to_owned(), read.slots(), chosen.cloned());
    Arc::new(move |db| {
        guard::trial(db, &Keys::of(&data_dir), &id, version, &account, &slots)?;
        guard::listed(db, &id, chosen.as_ref())
    })
}

/// The run guard for the step `read` of `run`, read each time it is called.
fn run_check(ws: &Arc<Workspace>, run: &Run, chosen: Option<&Chosen>, read: &chain::Read) -> Check {
    checked(ws, run_guard(ws, &run.widget_id, &run.grant_id, run.epoch, chosen, read))
}

/// The trial guard for the step `read` of a read of no list, read each time
/// it is called.
fn trial_check(ws: &Arc<Workspace>, widget_id: &str, version: i64, account: &str, read: &chain::Read) -> Check {
    checked(ws, trial_guard(ws, widget_id, version, account, None, read))
}

/// A run's reads, in order, under its grant (design r2 §3): each URL takes
/// what the steps before it kept, and each request and each use of cached
/// values is checked right before (guard.rs). A spec 2 run reads at most
/// `maxSteps` steps and `maxRunKiB` of answers in all; its caller bounds its
/// time. The source's answer, when it came and the values the steps before
/// it kept, or how the run ended short of one.
async fn read_chain(ws: &Arc<Workspace>, run: &Run, chain: &Chain, limits: &Limits, run_limits: &RunLimits)
    -> Result<(Reading, DateTime<Utc>, Values), Ending> {
    if chain.chained && chain.reads.len() > run_limits.max_steps as usize {
        return Err(Ending::Failed { fault: Fault::Steps, step: None, at: Utc::now(), request: None });
    }
    let last = chain.reads.len().saturating_sub(1);
    let (mut kept, mut bytes) = (Values::new(), 0usize);
    for (i, read) in chain.reads.iter().enumerate() {
        ws.widgets.gap("step").await;
        let step = read.named().map(str::to_owned);
        let failed = |fault: Fault, at: DateTime<Utc>| Ending::Failed { fault, step: read.named().map(str::to_owned), at, request: None };
        let plan = chain.plan(i, &kept).map_err(|fault| failed(fault, Utc::now()))?;
        let check = run_check(ws, run, chain.chosen.as_ref(), read);
        // A step before the source keeps its values for its `cacheMinutes`,
        // for this grant, epoch, mapping and request alone.
        let cache = read.cache_minutes.filter(|_| i < last).map(|minutes| (Kept {
            widget: run.widget_id.clone(),
            grant: run.grant_id.clone(),
            epoch: run.epoch,
            step: read.id.clone(),
            mapping: read.mapping(),
            request: plan.dedup.clone(),
        }, minutes));
        // A refresh the user asks for reads every step anew.
        if let Some(values) = cache.as_ref().filter(|_| run.trigger != Trigger::Manual).and_then(|(kept, _)| ws.widgets.cached(kept)) {
            check().await.map_err(|stop| Ending::Stopped { stop, step: step.clone() })?;
            #[cfg(test)]
            ws.widgets.cache_hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            kept.extend(values);
            continue;
        }
        let request = plan.dedup.clone();
        let (answer, at) = match ws.widgets.read(plan, limits, check).await {
            Ok(ended) => ended,
            Err(NotSent::Gated(until)) => return Err(Ending::Gated { until, step }),
            Err(NotSent::Stopped(stop)) => return Err(Ending::Stopped { stop, step }),
        };
        let reading = answer.map_err(|failure| Ending::Failed { fault: Fault::Read(failure), step: step.clone(), at, request: Some(request) })?;
        bytes += reading.bytes;
        if chain.chained && bytes > run_limits.max_bytes() {
            return Err(failed(Fault::RunTooLarge, at));
        }
        if i == last {
            return Ok((reading, at, kept));
        }
        read.keep_from(&reading.body, &mut kept).map_err(|fault| failed(fault, at))?;
        if let Some((key, minutes)) = cache {
            ws.widgets.keep(key, read.kept_of(&kept), minutes);
        }
    }
    Err(Ending::Failed { fault: Fault::Steps, step: None, at: Utc::now(), request: None })
}

async fn read_and_map(ws: &Arc<Workspace>, run: &Run, prepared: Prepared) -> (Outcome, Then) {
    let Prepared { spec, failures, previous, history, limits, run_limits, reads } = prepared;
    let minutes = interval(&spec, &limits);
    // After a good read of a slot, the next slot; a refresh keeps the slot due.
    let next_due = || (run.trigger != Trigger::Manual).then(|| parse(&run.slot))
        .flatten().map(|slot| slot_text(slot + chrono::Duration::minutes(minutes.into())));
    // A backoff counts from `at`, when the answer came (or now, for a read
    // never sent): the time a read waited for its turn, the host or the
    // source is not taken from it.
    let later = |at: DateTime<Utc>| at + backoff(minutes, failures, limits.max_backoff_minutes);
    let failed = |fault: &Fault, step: Option<&str>, at: DateTime<Utc>| {
        let asked = match fault {
            Fault::Read(failure) => asked_until(failure, at),
            _ => None,
        };
        let then = match fault.class() {
            Class::Auth => OnFailure::Pause(Paused::Auth),
            Class::RateLimited => OnFailure::Retry { at: asked.unwrap_or_else(|| later(at)).to_rfc3339() },
            Class::Temporary => OnFailure::Retry { at: later(at).to_rfc3339() },
            Class::Permanent => OnFailure::Permanent { at: later(at).to_rfc3339(), pause_after: limits.pause_after_failures.into() },
        };
        (Outcome::Failed { reason: reason(fault.code(), step) }, Then { next_due: None, failure: Some(then) })
    };
    let chain = match reads {
        // A usage widget sends nothing: it shows the readings, at their time.
        Reads::Usage(Ok(Shown { observed_at, body })) => {
            return (Outcome::Ok { observed_at, body, point: None }, Then { next_due: next_due(), failure: None });
        }
        Reads::Usage(Err(failure)) => return failed(&Fault::Read(failure), None, Utc::now()),
        Reads::Request(Ok(chain)) => chain,
        Reads::Request(Err(error)) => {
            return failed(&Fault::Read(error.downcast_ref::<Failure>().cloned().unwrap_or(Failure::SourceRefused)), None, Utc::now());
        }
    };
    let read = read_chain(ws, run, &chain, &limits, &run_limits);
    let ended = if chain.chained {
        tokio::time::timeout(run_limits.timeout(), read).await
            .unwrap_or_else(|_| Err(Ending::Failed { fault: Fault::RunTimeout, step: None, at: Utc::now(), request: None }))
    } else {
        read.await
    };
    let (reading, at, kept) = match ended {
        Ok(ended) => ended,
        // Not sent: the request waits until then, as its source asked.
        Err(Ending::Gated { until, step }) => {
            let then = OnFailure::Retry { at: until.to_rfc3339() };
            return (Outcome::Failed { reason: reason("rate_limited".into(), step.as_deref()) }, Then { next_due: None, failure: Some(then) });
        }
        // Paused, enabled again or deleted since it started: nothing more is sent, and nothing written.
        Err(Ending::Stopped { stop: Stop::Superseded, .. }) => return (Outcome::Cancelled { reason: store::SUPERSEDED.into() }, Then::default()),
        Err(Ending::Stopped { stop: Stop::Key(failure), step }) => return failed(&Fault::Read(failure), step.as_deref(), Utc::now()),
        Err(Ending::Stopped { stop: Stop::Core, .. }) => return core_error(),
        Err(Ending::Failed { fault, step, at, request }) => {
            let (outcome, then) = failed(&fault, step.as_deref(), at);
            // A 429 without a Retry-After: its request waits as this widget backs off.
            if let (Class::RateLimited, Some(request), Some(OnFailure::Retry { at: retry })) = (fault.class(), &request, &then.failure) {
                if let Some(until) = parse(retry) {
                    ws.widgets.gate(request, until);
                }
            }
            return (outcome, then);
        }
    };
    if let Some(view) = &spec.view {
        return match view::snapshot(view, &reading.body, run_limits.max_view_bytes(), chain.chosen.as_ref()) {
            Err(failure) => {
                let then = OnFailure::Permanent { at: later(at).to_rfc3339(), pause_after: limits.pause_after_failures.into() };
                (Outcome::Failed { reason: failure.code().into() }, Then { next_due: None, failure: Some(then) })
            }
            Ok(body) => (Outcome::Ok { observed_at: reading.observed_at, body, point: None }, Then { next_due: next_due(), failure: None }),
        };
    }
    let Some(code) = &spec.transform else {
        return match map::map(&spec.display, &reading.body, previous.as_ref()) {
            Err(failure) => {
                let then = OnFailure::Permanent { at: later(at).to_rfc3339(), pause_after: limits.pause_after_failures.into() };
                (Outcome::Failed { reason: failure.code().into() }, Then { next_due: None, failure: Some(then) })
            }
            Ok(mapped) => {
                (Outcome::Ok { observed_at: reading.observed_at, body: mapped.body, point: mapped.point }, Then { next_due: next_due(), failure: None })
            }
        };
    };
    let guard = run_guard(ws, &run.widget_id, &run.grant_id, run.epoch, chain.chosen.as_ref(), &chain.reads[chain.reads.len() - 1]);
    let taken = Taken { answer: &reading.body, kept: &kept, history: &history, points: limits.history_points as usize };
    match transformed(ws, code, taken, previous.as_ref(), &run_limits, &chain.redactor(), guard).await {
        Transformed::Shown(_, mapped) => {
            (Outcome::Ok { observed_at: reading.observed_at, body: mapped.body, point: mapped.point }, Then { next_due: next_due(), failure: None })
        }
        Transformed::Stopped(Stop::Superseded) => (Outcome::Cancelled { reason: store::SUPERSEDED.into() }, Then::default()),
        Transformed::Stopped(Stop::Key(failure)) => failed(&Fault::Read(failure), None, Utc::now()),
        Transformed::Stopped(Stop::Core) => core_error(),
        // A run keeps the code alone, never the detail (design r2 §4.8).
        Transformed::Failed(failed) => {
            let then = match failed.class() {
                runner::Class::Pause => OnFailure::Pause(Paused::Failing),
                runner::Class::Temporary | runner::Class::Permanent => {
                    OnFailure::Permanent { at: later(Utc::now()).to_rfc3339(), pause_after: limits.pause_after_failures.into() }
                }
            };
            (Outcome::Failed { reason: failed.code().into() }, Then { next_due: None, failure: Some(then) })
        }
    }
}

/// What a transform's input is taken from (transform.rs `input`): the
/// source's answer as read, the values the steps kept, and the grant's
/// history, of which it takes the newest `points`.
struct Taken<'a> {
    answer: &'a Value,
    kept: &'a Values,
    history: &'a [Point],
    points: usize,
}

/// How a transform ended.
enum Transformed {
    /// What it returned, redacted, and what Home shows of it.
    Shown(Value, Mapped),
    Failed(Failed),
    /// The run or trial guard, checked right before it would start, stopped
    /// it: nothing started.
    Stopped(Stop),
}

/// Runs `transform` on what a run or a trial read (transform.rs `input`)
/// once the runner has a turn for it and its file is checked, if `guard`,
/// the run or trial guard, and the user's switch, read together in one read
/// of the database, let it start then (runner.rs `Gate`); and checks what
/// it returned (transform.rs `shown`), each metric with its value in
/// `previous`.
async fn transformed(ws: &Arc<Workspace>, transform: &Transform, taken: Taken<'_>, previous: Option<&Value>, run_limits: &RunLimits,
    redactor: &Redactor, guard: Guard) -> Transformed {
    let input = match transform::input(transform, taken.answer, taken.kept, taken.history, taken.points, run_limits.max_input_bytes()) {
        Ok(input) => input,
        Err(failed) => return Transformed::Failed(failed),
    };
    let request = runner::Request { code: transform.code.clone(), input, limits: run_limits.transform() };
    // How the check right before the start stopped it, if it did.
    let stopped = Arc::new(Mutex::new(None));
    let gate: Gate<'static> = {
        let (stopped, ws) = (stopped.clone(), ws.clone());
        async move {
            // The guard and the switch as they are now, in one read of the
            // database; the runner starts with nothing awaited after it.
            let now = ws.stored(move |store| {
                let db = store.db.read()?;
                Ok((guard(&db), limits::run_limits(&db).is_ok_and(|run_limits| run_limits.transforms_on())))
            })
            .await;
            let shut = match now {
                Ok((Err(stop), _)) => Transformed::Stopped(stop),
                Ok((Ok(()), true)) => return true,
                // Turned off since this run or trial began, or not read: it starts nothing.
                Ok((Ok(()), false)) => Transformed::Failed(Failed::Off),
                Err(_) => Transformed::Stopped(Stop::Core),
            };
            *stopped.lock().unwrap() = Some(shut);
            false
        }
        .boxed()
    };
    ws.widgets.gap("transform").await;
    let runner = ws.widgets.runner();
    match runner.run(&request, gate).await {
        Ok(Some(output)) => match transform::shown(&output, previous, redactor, request.limits.max_output_bytes as usize) {
            Ok((output, mapped)) => Transformed::Shown(output, mapped),
            Err(failed) => Transformed::Failed(failed),
        },
        Ok(None) => stopped.lock().unwrap().take().unwrap_or(Transformed::Stopped(Stop::Superseded)),
        Err(failure) => Transformed::Failed(Failed::Runner(failure)),
    }
}

/// How a refresh the user asked for was answered (design §6.2).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Refreshed {
    pub(crate) run_id: String,
    /// `joined`: the run going; `coalesced`: the last good read, within the
    /// cooldown; `started`: a new run.
    pub(crate) how: &'static str,
}

/// The user's "refresh now": no second request while one is going or within
/// the cooldown of a good read, and none before the time a source asked to
/// wait or a failure backs off to (`rate_limited`). It reads every step
/// anew, cached values or not.
pub(crate) async fn refresh_now(ws: &Arc<Workspace>, widget_id: &str) -> Result<Refreshed> {
    let (id, keys) = (widget_id.to_owned(), Keys::of(&ws.data_dir));
    let (widget, limits, last, requests) = ws.stored(move |store| {
        let db = store.db.read()?;
        let widget = store::widget(&db, &id)?;
        // The requests it would send whatever the steps before keep, to keep
        // to a wait another widget's read of one was asked for.
        let requests = widget.as_ref().and_then(|widget| authorize::refresh(&db, &keys, widget).ok())
            .map(|chain| chain.fixed_requests()).unwrap_or_default();
        Ok((widget, limits::get(&db)?, store::last_ok(&db, &id)?, requests))
    })
    .await?;
    let widget = widget.with_context(|| format!("not_found: no widget {widget_id}"))?;
    ensure!(widget.state == State::Active, "not_active: widget {widget_id} is not running; the user resumes or enables it first");
    if let Some(run_id) = ws.widgets.going(widget_id) {
        return Ok(Refreshed { run_id, how: "joined" });
    }
    let now = Utc::now();
    if let Some((run_id, at)) = last {
        let cooldown = chrono::Duration::from_std(limits.cooldown())?;
        if parse(&at).is_some_and(|at| now - at < cooldown) {
            return Ok(Refreshed { run_id, how: "coalesced" });
        }
    }
    let held = requests.iter().filter_map(|dedup| ws.widgets.gated(dedup, now)).max();
    if let Some(until) = widget.retry_at.as_deref().and_then(parse).into_iter().chain(held).filter(|until| *until > now).max() {
        bail!("rate_limited: widget {widget_id} is not read again before {}; a refresh does not go before it", until.to_rfc3339());
    }
    let (id, slot) = (widget_id.to_owned(), format!("manual-{}", now.timestamp_millis()));
    match ws.stored(move |store| store::start_run(&*store.db.write()?, &id, &slot, Trigger::Manual, 0)).await? {
        Some(run) => {
            let run_id = run.id.clone();
            launch(ws, run, Duration::ZERO);
            announce(ws);
            Ok(Refreshed { run_id, how: "started" })
        }
        None => match ws.widgets.going(widget_id) {
            Some(run_id) => Ok(Refreshed { run_id, how: "joined" }),
            None => bail!("not_active: widget {widget_id} is not running"),
        },
    }
}

/// What the user's trial of a version read, for their page alone: kept
/// nowhere. `answer` is the source's answer with every key sent redacted.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Trial {
    pub(crate) ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) observed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) answer: Option<Value>,
    /// What Home would show, or why it could not (`mapping_*`,
    /// `transform_*`, `runner_*`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) snapshot: Option<Value>,
    /// What the transform returned, redacted, when it returned an output.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) output: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error: Option<String>,
    /// What the engine or the runner said of a transform's failure, redacted,
    /// at most 200 characters: for the trial's page alone, never kept.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) retry_at: Option<String>,
    /// A usage widget's trial woke the quota reader for what it found missing
    /// or stale: try again once it has read.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) reading: bool,
    /// Each step read before the source, in order, as far as the trial went.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) steps: Vec<TrialStep>,
    /// A spec 2 trial that read every step and showed what Home would, its
    /// offer as it was from its start to its end: the ID that enables this
    /// version, once, within 30 minutes (guard.rs `TrialBook`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) trial_id: Option<String>,
    /// Its version or a key changed while it read: nothing more was sent,
    /// and what it read enables nothing.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) stale: bool,
}

/// A step a trial read before its source: its answer, with every key sent
/// redacted, and the values it kept of it, or why it gave none.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TrialStep {
    pub(crate) id: String,
    pub(crate) host: String,
    pub(crate) ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) answer: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) kept: Option<BTreeMap<String, Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error: Option<String>,
}

impl Trial {
    fn failed(error: String, retry_at: Option<String>, steps: Vec<TrialStep>) -> Trial {
        Trial {
            ok: false,
            observed_at: None,
            answer: None,
            snapshot: None,
            output: None,
            error: Some(error),
            detail: None,
            retry_at,
            reading: false,
            steps,
            trial_id: None,
            stale: false,
        }
    }
}

/// The user's one read of a version, checked before anything is resolved
/// or sent (authorize.rs `trial`, with `asked`, the trial's body, for a spec
/// 2 version), and each step again right before it is sent. A version with
/// a transform is tried only while transforms may run (`transforms_off`,
/// `runner_*`), and only as its page confirmed its code (authorize.rs
/// `Confirm`), checked in that order (design r2 §5.2, steps 4–5). Refused
/// while the version is being tried (`trial_running`), within the cooldown
/// of its last trial (`cooldown`) and before a wait its source asked for
/// (`rate_limited`). It never reads or keeps a cached value.
pub(crate) async fn trial(ws: &Arc<Workspace>, widget_id: &str, version: i64, asked: Option<Value>) -> Result<Trial> {
    let (id, keys) = (widget_id.to_owned(), Keys::of(&ws.data_dir));
    let (tried, limits, run_limits) = ws.stored(move |store| {
        let db = store.db.read()?;
        let stored = store::version(&db, &id, version)?.with_context(|| format!("not_found: widget {id} has no version {version}"))?;
        let tried = if spec::parse(&stored.spec)?.is_quota() {
            let (spec, scope, confirm) = authorize::asked(&db, &keys, &id, version, asked.as_ref())?;
            (spec, None, scope, confirm)
        } else {
            let Tried { spec, chain, scope, confirm } = authorize::trial(&db, &keys, &id, version, asked.as_ref())?;
            (spec, Some(chain), scope, confirm)
        };
        Ok((tried, limits::get(&db)?, limits::run_limits(&db)?))
    })
    .await?;
    let (spec, chain, scope, confirm) = tried;
    if spec.transform.is_some() {
        if let Err(closed) = ws.widgets.transforms(&run_limits).await {
            return Err(closed.refusal(&format!("version {version} of widget {widget_id}")));
        }
        confirm.context("code_not_confirmed: a trial of code names the offer it shows")?.check(widget_id)?;
    }
    let _trying = {
        let mut inner = ws.widgets.inner.lock().unwrap();
        let key = (widget_id.to_owned(), version);
        ensure!(!inner.trying.contains(&key),
            "trial_running: version {version} of widget {widget_id} is being tried now; its answer goes to the page that tried it");
        if let Some(last) = inner.trials.get(&key).filter(|last| last.elapsed() < limits.cooldown()) {
            let wait = limits.cooldown().saturating_sub(last.elapsed()).as_secs().max(1);
            bail!("cooldown: version {version} of widget {widget_id} was just tried; try again in {wait} s");
        }
        inner.trials.retain(|_, at| at.elapsed() < Duration::from_secs(300));
        inner.trials.insert(key.clone(), Instant::now());
        inner.trying.insert(key.clone());
        Trying { service: ws.widgets.clone(), key }
    };
    let mut tried = match chain {
        None => usage_trial(ws, spec).await?,
        Some(chain) => {
            // As the trial found the keys before its first request: for spec 2, the offer the page named.
            let account = scope.as_ref().map_or_else(|| chain.account.clone(), |scope| scope.account.clone());
            let read = read_trial(ws, widget_id, version, Against::Version(&account), &spec, &chain, &limits, &run_limits);
            if chain.chained {
                match tokio::time::timeout(run_limits.timeout(), read).await {
                    Ok(tried) => tried?,
                    Err(_) => Trial::failed(Fault::RunTimeout.code(), None, Vec::new()),
                }
            } else {
                read.await?
            }
        }
    };
    if let Some(scope) = scope {
        // The offer checked again once it read.
        let (id, keys, then) = (widget_id.to_owned(), Keys::of(&ws.data_dir), scope.clone());
        let held = ws.stored(move |store| Ok(authorize::offer(&*store.db.read()?, &keys, &id, version).is_ok_and(|now| now.scope(&id) == then)))
            .await.unwrap_or(false);
        tried.stale |= !held;
        if tried.ok && tried.error.is_none() && !tried.stale {
            tried.trial_id = Some(ws.widgets.tried.record(scope));
        }
    }
    Ok(tried)
}

/// What each step of a trial's reads is checked against right before it is
/// sent, and before its transform starts.
#[derive(Clone, Copy)]
enum Against<'a> {
    /// The user's trial of a version: it is still there, with the keys
    /// `account` names (guard.rs `trial`) and its list still the revision
    /// it read.
    Version(&'a str),
    /// A place added to an active widget (choices.rs `add`): the run guard of
    /// the grant and epoch it is added under, with the list still the
    /// revision the new list was made from (lead comment 17196 §1).
    Grant { grant: &'a str, epoch: i64 },
}

/// The new list of a place added to widget `widget_id`, active under
/// `grant` at `epoch` (choices.rs `add`): read once as a trial reads it,
/// each step checked as a run's is (`Against::Grant`), and bounded by the
/// run timeout as a trial is; one that outlasts it is `run_timeout`.
#[allow(clippy::too_many_arguments)]
pub(super) async fn read_added(ws: &Arc<Workspace>, widget_id: &str, grant: &Grant, epoch: i64, spec: &Spec, chain: &Chain,
    limits: &Limits, run_limits: &RunLimits) -> Result<Trial> {
    let against = Against::Grant { grant: &grant.id, epoch };
    let read = read_trial(ws, widget_id, grant.version, against, spec, chain, limits, run_limits);
    match tokio::time::timeout(run_limits.timeout(), read).await {
        Ok(tried) => tried,
        Err(_) => Ok(Trial::failed(Fault::RunTimeout.code(), None, Vec::new())),
    }
}

/// A trial's reads, in order, as a run's are (`read_chain`), each checked
/// right before it is sent as `against` says, but with no cached value read
/// or kept.
#[allow(clippy::too_many_arguments)]
async fn read_trial(ws: &Arc<Workspace>, widget_id: &str, version: i64, against: Against<'_>, spec: &Spec, chain: &Chain,
    limits: &Limits, run_limits: &RunLimits) -> Result<Trial> {
    let guard_of = |read: &chain::Read| match against {
        Against::Version(account) => trial_guard(ws, widget_id, version, account, chain.chosen.as_ref(), read),
        Against::Grant { grant, epoch } => run_guard(ws, widget_id, grant, epoch, chain.chosen.as_ref(), read),
    };
    if chain.chained && chain.reads.len() > run_limits.max_steps as usize {
        return Ok(Trial::failed(Fault::Steps.code(), None, Vec::new()));
    }
    let last = chain.reads.len().saturating_sub(1);
    let (mut kept, mut bytes, mut steps) = (Values::new(), 0usize, Vec::new());
    for (i, read) in chain.reads.iter().enumerate() {
        let step = read.named();
        // A step before the source that gave nothing, shown with its answer if it had one.
        let ended = |mut steps: Vec<TrialStep>, code: String, answer: Option<Value>| {
            if i < last {
                steps.push(TrialStep { id: read.id.clone(), host: read.host().into(), ok: false, answer, kept: None, error: Some(code.clone()) });
            }
            Trial::failed(reason(code, step), None, steps)
        };
        let plan = match chain.plan(i, &kept) {
            Ok(plan) => plan,
            Err(fault) => return Ok(ended(steps, fault.code(), None)),
        };
        let dedup = plan.dedup.clone();
        let check = checked(ws, guard_of(read));
        let (answer, at) = match ws.widgets.read(plan, limits, check).await {
            Ok(ended) => ended,
            Err(NotSent::Gated(until)) if i == 0 => return Err(Gated(until).into()),
            Err(NotSent::Gated(until)) => return Ok(Trial { retry_at: Some(until.to_rfc3339()), ..ended(steps, "rate_limited".into(), None) }),
            Err(NotSent::Stopped(Stop::Core)) => return Ok(Trial::failed("core_error".into(), None, steps)),
            // The version or a key changed since the trial began: nothing more is sent.
            Err(NotSent::Stopped(_)) => return Ok(Trial { stale: true, ..ended(steps, "offer_changed".into(), None) }),
        };
        let reading = match answer {
            Ok(reading) => reading,
            Err(failure) => {
                let retry_at = match &failure {
                    Failure::RateLimited { retry_after, .. } => {
                        let wait = retry_after.unwrap_or(limits.cooldown()).max(limits.cooldown());
                        let until = at + chrono::Duration::from_std(wait)?;
                        ws.widgets.gate(&dedup, until);
                        Some(until.to_rfc3339())
                    }
                    _ => None,
                };
                return Ok(Trial { retry_at, ..ended(steps, failure.code(), None) });
            }
        };
        bytes += reading.bytes;
        if chain.chained && bytes > run_limits.max_bytes() {
            return Ok(ended(steps, Fault::RunTooLarge.code(), None));
        }
        if i == last {
            if let Some(view) = &spec.view {
                let shown = view::snapshot(view, &reading.body, run_limits.max_view_bytes(), chain.chosen.as_ref());
                return Ok(Trial {
                    ok: true,
                    observed_at: Some(reading.observed_at),
                    error: shown.as_ref().err().map(|failure| failure.code().to_owned()),
                    snapshot: shown.ok(),
                    output: None,
                    detail: None,
                    answer: Some(reading.body),
                    retry_at: None,
                    reading: false,
                    steps,
                    trial_id: None,
                    stale: false,
                });
            }
            let Some(code) = &spec.transform else {
                let mapped = map::map(&spec.display, &reading.body, None);
                return Ok(Trial {
                    ok: true,
                    observed_at: Some(reading.observed_at),
                    snapshot: mapped.as_ref().ok().map(|mapped| mapped.body.clone()),
                    output: None,
                    error: mapped.err().map(|failure| failure.code().to_owned()),
                    detail: None,
                    answer: Some(reading.body),
                    retry_at: None,
                    reading: false,
                    steps,
                    trial_id: None,
                    stale: false,
                });
            };
            // A trial reads under no grant: its transform has no history.
            let (guard, redactor) = (guard_of(read), chain.redactor());
            let taken = Taken { answer: &reading.body, kept: &kept, history: &[], points: 0 };
            let (snapshot, output, error, detail) = match transformed(ws, code, taken, None, run_limits, &redactor, guard).await {
                Transformed::Shown(output, mapped) => (Some(mapped.body), Some(output), None, None),
                Transformed::Failed(failed) => (None, None, Some(failed.code().to_owned()), failed.detail(&redactor)),
                Transformed::Stopped(Stop::Core) => return Ok(Trial::failed("core_error".into(), None, steps)),
                // The version or a key changed since the trial began: nothing started.
                Transformed::Stopped(_) => return Ok(Trial { stale: true, ..Trial::failed("offer_changed".into(), None, steps) }),
            };
            return Ok(Trial {
                ok: true,
                observed_at: Some(reading.observed_at),
                snapshot,
                output,
                error,
                detail,
                answer: Some(reading.body),
                retry_at: None,
                reading: false,
                steps,
                trial_id: None,
                stale: false,
            });
        }
        if let Err(fault) = read.keep_from(&reading.body, &mut kept) {
            return Ok(ended(steps, fault.code(), Some(reading.body)));
        }
        let values = read.kept_of(&kept).into_iter()
            .map(|(name, value)| (name.split_once('.').map_or(name.as_str(), |(_, field)| field).to_owned(), json!(value.value)))
            .collect();
        steps.push(TrialStep { id: read.id.clone(), host: read.host().into(), ok: true, answer: Some(reading.body), kept: Some(values),
            error: None });
    }
    Ok(Trial::failed(Fault::Steps.code(), None, steps))
}

/// A first read not sent before the time its source asked to wait until
/// (`Service::read`): refused as `rate_limited`, with that time for Home to
/// say when to try again (routes.rs `retryAt`).
#[derive(Debug)]
pub(crate) struct Gated(pub(crate) DateTime<Utc>);

impl std::fmt::Display for Gated {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "rate_limited: its source asked not to be read again before {}", self.0.to_rfc3339())
    }
}

impl std::error::Error for Gated {}

/// A read the user asks for that is neither a run nor a trial (choices.rs,
/// a list's search): planned with no key, checked as a trial's step is
/// right before it is sent and after its turn, and not sent before a wait
/// its source asked for (`rate_limited`, with until when). Its answer, or
/// the code of why there is none.
pub(super) async fn read_once(ws: &Arc<Workspace>, widget_id: &str, version: i64, read: &chain::Read, url: String, limits: &Limits)
    -> Result<Reading> {
    let plan = fetch::plan(&read.at(url), &BTreeMap::new())
        .map_err(|failure| anyhow::anyhow!("{}: the read was refused before it was sent", failure.code()))?;
    let dedup = plan.dedup.clone();
    let check = trial_check(ws, widget_id, version, "", read);
    match ws.widgets.read(plan, limits, check).await {
        Ok((Ok(reading), _)) => Ok(reading),
        Ok((Err(Failure::RateLimited { retry_after, .. }), at)) => {
            let until = at + chrono::Duration::from_std(retry_after.unwrap_or(limits.cooldown()).max(limits.cooldown()))?;
            ws.widgets.gate(&dedup, until);
            Err(Gated(until).into())
        }
        Ok((Err(failure), _)) => bail!("{}: the source gave no answer to use", failure.code()),
        Err(NotSent::Gated(until)) => Err(Gated(until).into()),
        Err(NotSent::Stopped(Stop::Core)) => bail!("core_error: the read could not be checked before it was sent"),
        Err(NotSent::Stopped(_)) => bail!("not_found: widget {widget_id} has no version {version} now; nothing was sent"),
    }
}

/// A usage widget's trial: what it would show if enabled now, from the
/// readings kept, with the accounts it would be granted (`answer`). What of
/// its scopes is missing or stale wakes the reader, as a page does; nothing
/// else is read for it.
async fn usage_trial(ws: &Arc<Workspace>, spec: Spec) -> Result<Trial> {
    let routing = Keys::of(&ws.data_dir).routing();
    let tried = ws.stored(move |store| quota_source::trial(&*store.db.read()?, &routing, &spec, Utc::now())).await?;
    let reading = tried.due.any() && ws.routing_quotas.want(tried.due);
    Ok(match tried.shown {
        Ok((shown, accounts)) => Trial {
            ok: true,
            observed_at: Some(shown.observed_at),
            answer: Some(json!({"accounts": accounts})),
            snapshot: Some(shown.body),
            output: None,
            error: None,
            detail: None,
            retry_at: None,
            reading,
            steps: Vec::new(),
            trial_id: None,
            stale: false,
        },
        Err(code) => Trial { reading, ..Trial::failed(code, None, Vec::new()) },
    })
}

/// The user enables a version as they were offered it (authorize.rs
/// `enable`; for spec 2, with its `flowDigest` and the ID of a trial of it),
/// within the limits: an interval of at least `minIntervalMinutes`
/// (`interval`) and at most `maxActive` widgets active (`limit`). The run
/// going under an earlier grant stops.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn enable(ws: &Arc<Workspace>, widget_id: &str, version: i64, hash: String, targets: Vec<String>, account: String,
    flow_digest: Option<String>, trial_id: Option<String>) -> Result<Grant> {
    let (id, keys, service) = (widget_id.to_owned(), Keys::of(&ws.data_dir), ws.widgets.clone());
    let closed = transforms_now(ws).await.err();
    let (grant, epoch) = ws.stored(move |store| {
        let db = store.db.write()?;
        let limits = limits::get(&db)?;
        let stored = store::version(&db, &id, version)?.with_context(|| format!("not_found: widget {id} has no version {version}"))?;
        let spec = spec::parse(&stored.spec)?;
        // Before its trial's ID is taken: one refused here may enable it once transforms may run.
        runs_code_only_if(&db, &id, version, closed.as_ref())?;
        ensure!(spec.interval_minutes >= limits.min_interval_minutes,
            "interval: version {version} reads every {} minutes; the shortest the limits allow is {}", spec.interval_minutes,
            limits.min_interval_minutes);
        within_active(&db, &id, &limits)?;
        let approved = Authorization { version, hash: &hash, targets: &targets, account: &account };
        let grant = authorize::enable(&db, &keys, &service.tried, &id, &approved, flow_digest.as_deref(), trial_id.as_deref())?;
        Ok((grant, epoch_of(&db, &id)?))
    })
    .await?;
    ws.widgets.gap("enable").await;
    ws.widgets.cancel_before(widget_id, epoch);
    ws.widgets.wake.notify_one();
    announce(ws);
    Ok(grant)
}

/// The epoch a widget is at now, in the transaction that changed it.
fn epoch_of(db: &rusqlite::Connection, widget_id: &str) -> Result<i64> {
    Ok(store::widget(db, widget_id)?.map_or(0, |widget| widget.epoch))
}

fn within_active(db: &rusqlite::Connection, widget_id: &str, limits: &Limits) -> Result<()> {
    let active = store::widget(db, widget_id)?.is_some_and(|widget| widget.state == State::Active);
    ensure!(active || store::active_count(db)? < i64::from(limits.max_active),
        "limit: {} widgets are active, the most the limits allow; pause one first", limits.max_active);
    Ok(())
}

/// The user resumes a paused widget under its grant, when nothing it reads
/// with changed (authorize.rs `resume`), within `maxActive`.
pub(crate) async fn resume(ws: &Arc<Workspace>, widget_id: &str) -> Result<bool> {
    let (id, keys) = (widget_id.to_owned(), Keys::of(&ws.data_dir));
    let closed = transforms_now(ws).await.err();
    let (resumed, epoch) = ws.stored(move |store| {
        let db = store.db.write()?;
        if let Some(widget) = store::widget(&db, &id)?.filter(|widget| widget.state == State::Paused) {
            if let Some(grant) = &widget.grant {
                runs_code_only_if(&db, &id, grant.version, closed.as_ref())?;
            }
        }
        within_active(&db, &id, &limits::get(&db)?)?;
        let resumed = authorize::resume(&db, &keys, &id)?;
        Ok((resumed, epoch_of(&db, &id)?))
    })
    .await?;
    ws.widgets.cancel_before(widget_id, epoch);
    ws.widgets.wake.notify_one();
    announce(ws);
    Ok(resumed)
}

/// The user pauses a widget; the run going under the epoch it left stops.
pub(crate) async fn pause(ws: &Arc<Workspace>, widget_id: &str) -> Result<bool> {
    let id = widget_id.to_owned();
    let (paused, epoch) = ws.stored(move |store| {
        let db = store.db.write()?;
        let paused = store::pause(&db, &id, Paused::User, None)?;
        Ok((paused, epoch_of(&db, &id)?))
    })
    .await?;
    ws.widgets.gap("pause").await;
    ws.widgets.cancel_before(widget_id, epoch);
    announce(ws);
    Ok(paused)
}

/// The user's run limits, saved with the fields a page changes
/// (limits.rs `changed_run_limits`). With transforms off, every active
/// widget whose version runs one pauses at once as failing
/// (`transforms_off`), and the run it has going stops, killing its runner;
/// turning them on again resumes none: the user resumes each, which checks
/// the runner and the keys again (design r2 §4.10).
pub(crate) async fn save_run_limits(ws: &Arc<Workspace>, changes: serde_json::Map<String, Value>) -> Result<RunLimits> {
    let (saved, paused) = ws.stored(move |store| {
        let db = store.db.write()?;
        let saved = limits::save_run_limits(&db, limits::changed_run_limits(&db, &changes)?)?;
        let mut paused = Vec::new();
        if !saved.transforms_on() {
            for widget in store::list(&db)?.into_iter().filter(|widget| widget.state == State::Active) {
                let Some(grant) = &widget.grant else { continue };
                let runs_code = store::version(&db, &widget.id, grant.version)?
                    .is_some_and(|version| spec::parse(&version.spec).is_ok_and(|spec| spec.transform.is_some()));
                if runs_code && store::pause_failing(&db, &widget.id, transform::OFF)? {
                    paused.push((widget.id.clone(), epoch_of(&db, &widget.id)?));
                }
            }
        }
        Ok((saved, paused))
    })
    .await?;
    for (id, epoch) in &paused {
        ws.widgets.cancel_before(id, *epoch);
    }
    ws.widgets.wake.notify_one();
    announce(ws);
    Ok(saved)
}

/// The user deletes a widget with everything kept of it; its keys stay.
pub(crate) async fn delete(ws: &Arc<Workspace>, widget_id: &str) -> Result<bool> {
    let id = widget_id.to_owned();
    let deleted = ws.stored(move |store| store::delete(&*store.db.write()?, &id)).await?;
    // Gone first, so no run of it starts after this stop.
    ws.widgets.cancel(widget_id);
    announce(ws);
    Ok(deleted)
}

impl Workspace {
    /// Looks at the widgets at least every `LOOK`, at once when one changes
    /// (`Service::wake`), and when the next one is due. The first look after
    /// Core starts spreads the reads due over `LOOK`.
    pub(crate) fn start_widgets(self: &Arc<Self>) {
        if self.widgets.started.set(()).is_err() {
            return;
        }
        let weak = Arc::downgrade(self);
        crate::runtime_diag::spawn("svc widgets", async move {
            let mut first = true;
            loop {
                let Some(ws) = weak.upgrade() else { break };
                #[cfg(test)]
                let held = ws.widgets.hold.load(std::sync::atomic::Ordering::SeqCst);
                #[cfg(not(test))]
                let held = false;
                let mut sleep = LOOK;
                if !held {
                    let now = Utc::now();
                    match tick(&ws, now, first).await {
                        Ok(ticked) => {
                            if !ticked.started.is_empty() {
                                announce(&ws);
                            }
                            if let Some(next) = ticked.next.and_then(|next| (next - now).to_std().ok()) {
                                sleep = sleep.min(next.max(Duration::from_millis(200)));
                            }
                        }
                        Err(error) => eprintln!("Home widgets: {error:#}"),
                    }
                    first = false;
                }
                let service = ws.widgets.clone();
                drop(ws);
                tokio::select! { _ = service.wake.notified() => {}, _ = tokio::time::sleep(sleep) => {} }
            }
        });
    }
}
