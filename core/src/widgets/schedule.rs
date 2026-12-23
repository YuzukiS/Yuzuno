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
//!   good snapshot. A definition of a later spec than this Core reads (one a
//!   newer Core enabled before a rollback; spec.rs `Unsupported`) pauses its
//!   widget as failing at its first run (`spec_unsupported`), sending
//!   nothing, and resuming it is refused (`spec_version`) until the user
//!   enables a version this Core reads. Any other failure Core has before
//!   reading is tried again after a minute (`core_error`).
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
use super::{
    authorize,
    fetch::{Class, Failure, Plan, Reader, Reading},
    limits::{self, Limits},
    map,
    quota_source::{self, Shown},
    secrets::Keys,
    spec::{self, Spec},
    store::{self, Authorization, Grant, OnFailure, Outcome, Paused, Run, State, Then, Trigger, Widget},
};
use crate::workspace::Workspace;
use anyhow::{bail, ensure, Context as _, Result};
use chrono::{DateTime, TimeZone as _, Utc};
use futures_util::future::{BoxFuture, FutureExt as _, Shared, WeakShared};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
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

/// How a read ended, the same for every read that shared it: what it got,
/// and when the answer came, which a source's wait and a backoff count from.
type Ended = (Result<Reading, Failure>, DateTime<Utc>);
type Read = BoxFuture<'static, Ended>;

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
    all: Option<(u32, Arc<Semaphore>)>,
    hosts: HashMap<String, (u32, Arc<Semaphore>)>,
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
    async fn gap(&self, at: &'static str) {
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

    /// The run of a widget going now.
    pub(crate) fn going(&self, widget_id: &str) -> Option<String> {
        self.inner.lock().unwrap().running.get(widget_id).map(|going| going.run_id.clone())
    }

    /// Stops the run of a widget going now, whatever it started under: the
    /// widget is gone. Its request goes with it unless another read shares it.
    fn cancel(&self, widget_id: &str) {
        if let Some(going) = self.inner.lock().unwrap().running.remove(widget_id) {
            going.abort.abort();
        }
    }

    /// Stops the run of a widget going under an epoch before `epoch`: the run
    /// an enable, a pause or a resume that left the widget at `epoch`
    /// replaced, never one started since under the epoch it left.
    fn cancel_before(&self, widget_id: &str, epoch: i64) {
        let mut inner = self.inner.lock().unwrap();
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

    /// Reads `plan`, sharing a read of the same request under way. Refused
    /// without sending, with the time it waits for, while its source asked
    /// not to be read before then: checked under the same lock a read is
    /// shared under, and a wait the answer asks for is set before the read
    /// ends, so no read of the request starts between the two.
    async fn read(self: &Arc<Self>, plan: Plan, limits: &Limits) -> Result<Ended, DateTime<Utc>> {
        let flight: Shared<Read> = {
            let mut inner = self.inner.lock().unwrap();
            let under_way = inner.flights.get(&plan.dedup).and_then(WeakShared::upgrade);
            match under_way {
                Some(flight) => flight,
                None => {
                    let now = Utc::now();
                    if let Some(until) = inner.gates.get(&plan.dedup).copied().filter(|until| *until > now) {
                        return Err(until);
                    }
                    let all = permits(&mut inner.all, limits.concurrency);
                    let host = host_permits(&mut inner.hosts, plan.targets().join(","), limits.per_host_concurrency);
                    let reader = self.reader(limits);
                    let (key, service) = (plan.dedup.clone(), Arc::downgrade(self));
                    let read: Read = async move {
                        let read = match reader {
                            Some(reader) => {
                                let _all = all.acquire_owned().await;
                                let _host = host.acquire_owned().await;
                                reader.read(&plan).await
                            }
                            None => Err(Failure::Connect),
                        };
                        let at = Utc::now();
                        if let (Err(failure), Some(service)) = (&read, service.upgrade()) {
                            if let Some(until) = asked_until(failure, at) {
                                service.gate(&plan.dedup, until);
                            }
                        }
                        (read, at)
                    }
                    .boxed();
                    let flight = read.shared();
                    if let Some(weak) = flight.downgrade() {
                        inner.flights.insert(key, weak);
                    }
                    flight
                }
            }
        };
        let ended = flight.await;
        self.inner.lock().unwrap().flights.retain(|_, weak| weak.upgrade().is_some());
        Ok(ended)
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

fn announce(ws: &Workspace) {
    let _ = ws.changes.send(json!({"type": "workspace.changed", "scope": "widgets"}));
}

/// An active widget with what its schedule needs.
struct Due {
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
            let minutes = spec::parse(&version.spec).map(|spec| interval(&spec, &limits)).unwrap_or(limits.min_interval_minutes);
            let done_through = store::done_through(&db, &grant.id)?;
            due.push(Due { widget, minutes, done_through });
        }
        Ok(due)
    })
    .await?;
    let mut ticked = Ticked { started: Vec::new(), next: None };
    for Due { widget, minutes, done_through } in active {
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
}

/// What a run is read and shown with.
struct Prepared {
    spec: Spec,
    failures: i64,
    previous: Option<Value>,
    limits: Limits,
    reads: Reads,
}

/// What a run reads: a request planned under its grant, or what a usage
/// widget's accounts show from the quota reader's readings.
enum Reads {
    Request(Result<Box<Plan>>),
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
        Ok((current, Ready::Run(Box::new(Prepared {
            spec,
            failures: widget.failures,
            previous: store::snapshot(&db, &id)?.map(|snapshot| snapshot.body),
            limits: limits::get(&db)?,
            reads,
        }))))
    })
    .await;
    let (outcome, then, points) = match prepared {
        Err(error) => {
            eprintln!("Home widget {}: {error:#}", run.widget_id);
            let at = Utc::now() + chrono::Duration::seconds(AFTER_CORE_ERROR.as_secs() as i64);
            (Outcome::Failed { reason: "core_error".into() }, Then { next_due: None, failure: Some(OnFailure::Retry { at: at.to_rfc3339() }) }, 0)
        }
        // Paused, enabled again or restored since it started: nothing is sent.
        Ok((false, _)) => (Outcome::Cancelled { reason: store::SUPERSEDED.into() }, Then::default(), 0),
        // No later run could read it either: it pauses now, sending nothing,
        // and keeps its last good snapshot. The pause is written only while
        // the widget is still under this run's grant and epoch (store.rs `commit`).
        Ok((true, Ready::Unsupported)) => {
            eprintln!("Home widget {}: its definition is of a later spec than this Core reads; paused", run.widget_id);
            (Outcome::Failed { reason: SPEC_UNSUPPORTED.into() }, Then { next_due: None, failure: Some(OnFailure::Pause(Paused::Failing)) }, 0)
        }
        Ok((true, Ready::Run(prepared))) => {
            let points = prepared.limits.history_points as usize;
            let (outcome, then) = read_and_map(ws, run, *prepared).await;
            (outcome, then, points)
        }
    };
    ws.widgets.gap("commit").await;
    let run_id = run.id.clone();
    ws.stored(move |store| store::commit(&*store.db.write()?, &run_id, outcome, points, &then)).await?;
    Ok(())
}

async fn read_and_map(ws: &Arc<Workspace>, run: &Run, prepared: Prepared) -> (Outcome, Then) {
    let Prepared { spec, failures, previous, limits, reads } = prepared;
    let minutes = interval(&spec, &limits);
    // After a good read of a slot, the next slot; a refresh keeps the slot due.
    let next_due = || (run.trigger != Trigger::Manual).then(|| parse(&run.slot))
        .flatten().map(|slot| slot_text(slot + chrono::Duration::minutes(minutes.into())));
    // A backoff counts from `at`, when the answer came (or now, for a read
    // never sent): the time a read waited for its turn, the host or the
    // source is not taken from it.
    let later = |at: DateTime<Utc>| at + backoff(minutes, failures, limits.max_backoff_minutes);
    let failed = |failure: &Failure, at: DateTime<Utc>| {
        let then = match failure.class() {
            Class::Auth => OnFailure::Pause(Paused::Auth),
            Class::RateLimited => OnFailure::Retry { at: asked_until(failure, at).unwrap_or_else(|| later(at)).to_rfc3339() },
            Class::Temporary => OnFailure::Retry { at: later(at).to_rfc3339() },
            Class::Permanent => OnFailure::Permanent { at: later(at).to_rfc3339(), pause_after: limits.pause_after_failures.into() },
        };
        (Outcome::Failed { reason: failure.code() }, Then { next_due: None, failure: Some(then) })
    };
    let plan = match reads {
        // A usage widget sends nothing: it shows the readings, at their time.
        Reads::Usage(Ok(Shown { observed_at, body })) => {
            return (Outcome::Ok { observed_at, body, point: None }, Then { next_due: next_due(), failure: None });
        }
        Reads::Usage(Err(failure)) => return failed(&failure, Utc::now()),
        Reads::Request(Ok(plan)) => *plan,
        Reads::Request(Err(error)) => {
            return failed(&error.downcast_ref::<Failure>().cloned().unwrap_or(Failure::SourceRefused), Utc::now());
        }
    };
    let dedup = plan.dedup.clone();
    let (read, at) = match ws.widgets.read(plan, &limits).await {
        Ok(ended) => ended,
        // Not sent: the request waits until then, as its source asked.
        Err(until) => {
            let then = OnFailure::Retry { at: until.to_rfc3339() };
            return (Outcome::Failed { reason: "rate_limited".into() }, Then { next_due: None, failure: Some(then) });
        }
    };
    let reading = match read {
        Ok(reading) => reading,
        Err(failure) => {
            let (outcome, then) = failed(&failure, at);
            // A 429 without a Retry-After: its request waits as this widget backs off.
            if let (Class::RateLimited, Some(OnFailure::Retry { at: retry })) = (failure.class(), &then.failure) {
                if let Some(until) = parse(retry) {
                    ws.widgets.gate(&dedup, until);
                }
            }
            return (outcome, then);
        }
    };
    match map::map(&spec.display, &reading.body, previous.as_ref()) {
        Err(failure) => {
            let then = OnFailure::Permanent { at: later(at).to_rfc3339(), pause_after: limits.pause_after_failures.into() };
            (Outcome::Failed { reason: failure.code().into() }, Then { next_due: None, failure: Some(then) })
        }
        Ok(mapped) => {
            (Outcome::Ok { observed_at: reading.observed_at, body: mapped.body, point: mapped.point }, Then { next_due: next_due(), failure: None })
        }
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
/// wait or a failure backs off to (`rate_limited`).
pub(crate) async fn refresh_now(ws: &Arc<Workspace>, widget_id: &str) -> Result<Refreshed> {
    let (id, keys) = (widget_id.to_owned(), Keys::of(&ws.data_dir));
    let (widget, limits, last, dedup) = ws.stored(move |store| {
        let db = store.db.read()?;
        let widget = store::widget(&db, &id)?;
        // The request it would send, to keep to a wait another widget's read of it was asked for.
        let dedup = widget.as_ref().and_then(|widget| authorize::refresh(&db, &keys, widget).ok()).map(|plan| plan.dedup);
        Ok((widget, limits::get(&db)?, store::last_ok(&db, &id)?, dedup))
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
    let held = dedup.and_then(|dedup| ws.widgets.gated(&dedup, now));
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
    /// What Home would show, or why it could not (`mapping_*`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) snapshot: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) retry_at: Option<String>,
    /// A usage widget's trial woke the quota reader for what it found missing
    /// or stale: try again once it has read.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) reading: bool,
}

/// The user's one read of a version, planned and checked as every read is
/// (authorize.rs `trial`). Refused within the cooldown of the last trial of
/// the same version (`cooldown`) and before a wait its source asked for
/// (`rate_limited`).
pub(crate) async fn trial(ws: &Arc<Workspace>, widget_id: &str, version: i64) -> Result<Trial> {
    let (id, keys) = (widget_id.to_owned(), Keys::of(&ws.data_dir));
    let (plan, spec, limits) = ws.stored(move |store| {
        let db = store.db.read()?;
        let stored = store::version(&db, &id, version)?.with_context(|| format!("not_found: widget {id} has no version {version}"))?;
        let spec = spec::parse(&stored.spec)?;
        let plan = if spec.is_quota() { None } else { Some(authorize::trial(&db, &keys, &id, version)?) };
        Ok((plan, spec, limits::get(&db)?))
    })
    .await?;
    {
        let mut inner = ws.widgets.inner.lock().unwrap();
        let key = (widget_id.to_owned(), version);
        if let Some(last) = inner.trials.get(&key).filter(|last| last.elapsed() < limits.cooldown()) {
            let wait = limits.cooldown().saturating_sub(last.elapsed()).as_secs().max(1);
            bail!("cooldown: version {version} of widget {widget_id} was just tried; try again in {wait} s");
        }
        inner.trials.retain(|_, at| at.elapsed() < Duration::from_secs(300));
        inner.trials.insert(key, Instant::now());
    }
    let Some(plan) = plan else { return usage_trial(ws, spec).await };
    let dedup = plan.dedup.clone();
    match ws.widgets.read(plan, &limits).await {
        Err(until) => bail!("rate_limited: its source asked not to be read again before {}", until.to_rfc3339()),
        Ok((Ok(reading), _)) => {
            let mapped = map::map(&spec.display, &reading.body, None);
            Ok(Trial {
                ok: true,
                observed_at: Some(reading.observed_at),
                snapshot: mapped.as_ref().ok().map(|mapped| mapped.body.clone()),
                error: mapped.err().map(|failure| failure.code().to_owned()),
                answer: Some(reading.body),
                retry_at: None,
                reading: false,
            })
        }
        Ok((Err(failure), at)) => {
            let retry_at = match &failure {
                Failure::RateLimited { retry_after, .. } => {
                    let wait = retry_after.unwrap_or(limits.cooldown()).max(limits.cooldown());
                    let until = at + chrono::Duration::from_std(wait)?;
                    ws.widgets.gate(&dedup, until);
                    Some(until.to_rfc3339())
                }
                _ => None,
            };
            Ok(Trial { ok: false, observed_at: None, answer: None, snapshot: None, error: Some(failure.code()), retry_at, reading: false })
        }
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
            error: None,
            retry_at: None,
            reading,
        },
        Err(code) => Trial { ok: false, observed_at: None, answer: None, snapshot: None, error: Some(code), retry_at: None, reading },
    })
}

/// The user enables a version as they were offered it (authorize.rs
/// `enable`), within the limits: an interval of at least
/// `minIntervalMinutes` (`interval`) and at most `maxActive` widgets active
/// (`limit`). The run going under an earlier grant stops.
pub(crate) async fn enable(ws: &Arc<Workspace>, widget_id: &str, version: i64, hash: String, targets: Vec<String>, account: String)
    -> Result<Grant> {
    let (id, keys) = (widget_id.to_owned(), Keys::of(&ws.data_dir));
    let (grant, epoch) = ws.stored(move |store| {
        let db = store.db.write()?;
        let limits = limits::get(&db)?;
        let stored = store::version(&db, &id, version)?.with_context(|| format!("not_found: widget {id} has no version {version}"))?;
        let spec = spec::parse(&stored.spec)?;
        ensure!(spec.interval_minutes >= limits.min_interval_minutes,
            "interval: version {version} reads every {} minutes; the shortest the limits allow is {}", spec.interval_minutes,
            limits.min_interval_minutes);
        within_active(&db, &id, &limits)?;
        let grant = authorize::enable(&db, &keys, &id, &Authorization { version, hash: &hash, targets: &targets, account: &account })?;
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
    let (resumed, epoch) = ws.stored(move |store| {
        let db = store.db.write()?;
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
