//! YN-296 slice 1c: the scheduler, the user's actions and their routes, in a
//! Workspace of a temporary folder. Reads go to a stand-in on 127.0.0.1
//! through the test network (fetch.rs `TestNet`); the background loop is
//! held, and each test looks at the widgets itself (`schedule::tick`) at the
//! time it gives. Synthetic hosts, keys and values only.
use super::{
    authorize,
    fetch::TestNet,
    limits::{self, Limits},
    schedule::{self, Refreshed},
    secrets::Keys,
    store::{self, Outcome, Paused, RunStatus, State, Then, Trigger},
};
use crate::{
    routing_keys::Secret,
    server,
    updates::public_github::stand_in::{self, Answer},
    workspace::Workspace,
};
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    Router,
};
use chrono::{DateTime, Duration as Span, Timelike as _, Utc};
use serde_json::{json, Value};
use std::{
    net::SocketAddr,
    path::Path,
    sync::{atomic::Ordering, Arc, Mutex},
    time::Duration,
};
use tower::ServiceExt;

pub(super) const CANARY: &str = "sk-test-CANARY-5f1c0d9e7b2a4c8e";
/// A synthetic key of digits only, which a source can echo as a JSON number.
const NUMERIC: &str = "73019284656121";
pub(super) const WEATHER: &str = "weather.example.test";
pub(super) const PRICES: &str = "prices.example.test";

pub(super) fn weather(title: &str, minutes: u32) -> Value {
    weather_at(title, minutes, "/v1/now")
}

/// A weather widget reading `path`: another request to the same host.
pub(super) fn weather_at(title: &str, minutes: u32, path: &str) -> Value {
    json!({"spec":1,"title":title,"intervalMinutes":minutes,"size":"small",
        "source":{"type":"http","url":format!("https://weather.example.test{path}"),"headers":{},"secretHeaders":{}},
        "display":{"metrics":[{"label":"Now","path":"/current/temp","unit":"°C"}],"history":{"path":"/current/temp","label":"Now"}}})
}

fn temp(value: f64) -> Value {
    json!({"current":{"temp":value}})
}

pub(super) fn price(title: &str) -> Value {
    json!({"spec":1,"title":title,"intervalMinutes":15,"size":"wide",
        "source":{"type":"http","url":"https://prices.example.test/v3/simple","headers":{},"secretHeaders":{"x-api-key":"prices-demo"}},
        "display":{"metrics":[{"label":"Coin","path":"/coin/usd"}],"history":{"path":"/coin/usd","label":"Coin"}}})
}

fn good() -> Value {
    json!({"current":{"temp":6.5},"coin":{"usd":101.5}})
}

/// What the stand-in answers, switched by a test.
#[derive(Clone)]
enum Mode {
    Ok(Value),
    Status(u16),
    Limited(u64),
    Slow(Value, u64),
    /// `status`, with a Retry-After if any, `ms` after the request came.
    Late { status: u16, retry_after: Option<String>, ms: u64 },
}

pub(super) struct Lab {
    dir: tempfile::TempDir,
    pub(super) ws: Arc<Workspace>,
    pub(super) server: stand_in::Server,
    mode: Arc<Mutex<Mode>>,
}

fn net(server: &stand_in::Server) -> TestNet {
    TestNet {
        names: [(WEATHER.to_string(), vec!["11.22.33.44".parse().unwrap()]), (PRICES.to_string(), vec!["11.22.33.45".parse().unwrap()])]
            .into(),
        dial: SocketAddr::from(([127, 0, 0, 1], server.port)),
        root: server.root(),
    }
}

fn workspace(dir: &Path, server: &stand_in::Server) -> Arc<Workspace> {
    let ws = Workspace::new(dir.join("data"), dir.display().to_string(), "unused-codex".into()).unwrap();
    ws.widgets.hold.store(true, Ordering::SeqCst);
    *ws.widgets.test.lock().unwrap() = Some(net(server));
    ws
}

pub(super) fn lab() -> Lab {
    let dir = tempfile::tempdir().unwrap();
    let mode = Arc::new(Mutex::new(Mode::Ok(good())));
    let answering = mode.clone();
    let server = stand_in::serve_as(&[WEATHER, PRICES], move |_, _| match answering.lock().unwrap().clone() {
        Mode::Ok(body) => Answer::ok(body.to_string()),
        Mode::Status(status) => Answer::status(status),
        Mode::Limited(seconds) => Answer::status(429).header("Retry-After", seconds.to_string()),
        Mode::Slow(body, ms) => Answer { wait: Duration::from_millis(ms), ..Answer::ok(body.to_string()) },
        Mode::Late { status, retry_after, ms } => {
            let answer = Answer { wait: Duration::from_millis(ms), ..Answer::status(status) };
            match retry_after {
                Some(value) => answer.header("Retry-After", value),
                None => answer,
            }
        }
    });
    let ws = workspace(dir.path(), &server);
    Lab { dir, ws, server, mode }
}

fn code(error: &anyhow::Error) -> String {
    error.to_string().split(':').next().unwrap().to_string()
}

fn at(text: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(text).unwrap().with_timezone(&Utc)
}

/// Waits until the clock reads `then`.
async fn until(then: DateTime<Utc>) {
    tokio::time::sleep((then - Utc::now()).to_std().unwrap_or_default()).await;
}

impl Lab {
    fn answer(&self, mode: Mode) {
        *self.mode.lock().unwrap() = mode;
    }

    pub(super) fn requests(&self) -> usize {
        self.server.requests().len()
    }

    fn keys(&self) -> Keys {
        Keys::of(&self.ws.data_dir)
    }

    pub(super) async fn draft(&self, spec: Value) -> String {
        self.ws.stored(move |store| Ok(authorize::draft(&*store.db.write()?, "user", &spec)?.0)).await.unwrap()
    }

    /// The user enables version 1 as Home offers it.
    pub(super) async fn enable(&self, id: &str) -> anyhow::Result<store::Grant> {
        let (keys, wid) = (self.keys(), id.to_owned());
        let offer = self.ws.stored(move |store| authorize::offer(&*store.db.read()?, &keys, &wid, 1)).await?;
        schedule::enable(&self.ws, id, offer.version, offer.hash, offer.targets, offer.account, None, None).await
    }

    pub(super) async fn widget(&self, id: &str) -> store::Widget {
        let id = id.to_owned();
        self.ws.stored(move |store| Ok(store::widget(&*store.db.read()?, &id)?.unwrap())).await.unwrap()
    }

    pub(super) async fn snapshot(&self, id: &str) -> Option<store::Snapshot> {
        let id = id.to_owned();
        self.ws.stored(move |store| store::snapshot(&*store.db.read()?, &id)).await.unwrap()
    }

    pub(super) async fn history(&self, id: &str) -> Vec<f64> {
        let id = id.to_owned();
        self.ws.stored(move |store| store::history(&*store.db.read()?, &id)).await.unwrap().iter().map(|point| point.value).collect()
    }

    async fn runs(&self, id: &str) -> Vec<store::Run> {
        let id = id.to_owned();
        self.ws.stored(move |store| store::runs(&*store.db.read()?, &id)).await.unwrap()
    }

    async fn sql(&self, statement: &'static str, values: Vec<String>) {
        self.ws.stored(move |store| Ok(store.db.write()?.execute(statement, rusqlite::params_from_iter(values))?)).await.unwrap();
    }

    /// Holds Core at `at` (schedule.rs `Service::gap`): the first answer says it
    /// got there, the second lets it go on.
    fn hold_at(&self, at: &'static str) -> (tokio::sync::oneshot::Receiver<()>, tokio::sync::oneshot::Sender<()>) {
        let (reached, there) = tokio::sync::oneshot::channel();
        let (go, wait) = tokio::sync::oneshot::channel();
        self.ws.widgets.gaps.lock().unwrap().insert(at, schedule::Gap { reached, go: wait });
        (there, go)
    }

    pub(super) async fn tick(&self, now: DateTime<Utc>) -> Vec<store::Run> {
        schedule::tick(&self.ws, now, false).await.unwrap().started
    }

    /// Waits for the run of a widget going to end.
    pub(super) async fn settle(&self, id: &str) {
        for _ in 0..500 {
            if self.ws.widgets.going(id).is_none() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("the run of {id} did not end");
    }

    /// Core stops and starts again on the same folder: nothing stays in memory.
    async fn restart(self) -> Lab {
        let Lab { dir, ws, server, mode } = self;
        for _ in 0..250 {
            if Arc::strong_count(&ws) == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        drop(ws);
        let ws = workspace(dir.path(), &server);
        Lab { dir, ws, server, mode }
    }
}

#[test]
fn slots_are_aligned_to_the_epoch_and_failures_back_off_to_the_limit() {
    let t = at("2026-12-22T10:47:31Z");
    assert_eq!(schedule::slot_text(schedule::slot_of(t, 30)), "2026-12-22T10:30:00Z");
    assert_eq!(schedule::slot_text(schedule::slot_of(t, 15)), "2026-12-22T10:45:00Z");
    assert_eq!(schedule::slot_text(schedule::slot_of(t, 1440)), "2026-12-22T00:00:00Z");
    assert_eq!(schedule::slot_text(schedule::slot_of(at("2026-12-22T10:30:00Z"), 30)), "2026-12-22T10:30:00Z");
    let minutes = |failures| schedule::backoff(30, failures, 60).num_minutes();
    assert_eq!([minutes(0), minutes(1), minutes(2), minutes(30)], [30, 60, 60, 60]);
    assert_eq!(schedule::backoff(5, 2, 60).num_minutes(), 20);
    assert_eq!(schedule::backoff(1440, 0, 60).num_minutes(), 60);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_due_widget_reads_once_in_its_slot_then_in_the_next_and_makes_up_missed_ones_once() {
    let lab = lab();
    let id = lab.draft(weather("Weather", 30)).await;
    lab.enable(&id).await.unwrap();
    let now = Utc::now();
    let started = lab.tick(now).await;
    assert_eq!(started.len(), 1);
    assert_eq!((started[0].trigger, started[0].missed), (Trigger::Schedule, 0));
    assert_eq!(started[0].slot, schedule::slot_text(schedule::slot_of(now, 30)));
    lab.settle(&id).await;
    let next = schedule::slot_of(now, 30) + Span::minutes(30);
    assert_eq!(lab.widget(&id).await.next_due, Some(schedule::slot_text(next)));
    let shown = lab.snapshot(&id).await.unwrap();
    assert_eq!(shown.body["elements"]["m"]["props"]["items"][0]["value"], json!(6.5));
    assert_eq!(lab.history(&id).await, [6.5]);
    // The same slot again: nothing is due and nothing is sent.
    assert!(lab.tick(now).await.is_empty());
    assert_eq!(lab.requests(), 1);
    // The next slot reads once more.
    let later = next + Span::minutes(1);
    assert_eq!(lab.tick(later).await.len(), 1);
    lab.settle(&id).await;
    assert_eq!(lab.requests(), 2);
    // A Core that slept through two slots makes up the one it wakes in, once.
    let woke = next + Span::minutes(96);
    let started = lab.tick(woke).await;
    assert_eq!((started.len(), started[0].trigger, started[0].missed), (1, Trigger::Catchup, 2));
    lab.settle(&id).await;
    assert!(lab.tick(woke).await.is_empty());
    assert_eq!(lab.requests(), 3);
    assert_eq!(lab.history(&id).await.len(), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_slot_pruned_with_its_runs_is_never_written_again_after_a_restart_a_clock_set_back_or_a_catch_up() {
    let lab = lab();
    let id = lab.draft(weather("Weather", 30)).await;
    let grant = lab.enable(&id).await.unwrap();
    let now = Utc::now();
    let first = schedule::slot_of(now, 30);
    lab.tick(now).await;
    lab.settle(&id).await;
    // Push its good run out of the runs kept: as many newer runs, each a
    // failure that changes no schedule.
    let wid = id.clone();
    lab.ws.stored(move |store| {
        let db = store.db.write()?;
        for i in 0..store::RUNS_KEPT {
            let run = store::start_run(&db, &wid, &format!("manual-{i:04}"), Trigger::Manual, 0)?.unwrap();
            store::commit(&db, &run.id, Outcome::Failed { reason: "http_500".into() }, 288, &Then::default())?;
        }
        Ok(())
    }).await.unwrap();
    lab.sql("UPDATE widgets SET failures=0,last_error=NULL,last_error_at=NULL WHERE id=?1", vec![id.clone()]).await;
    assert_eq!(lab.runs(&id).await.len() as i64, store::RUNS_KEPT);
    assert!(lab.runs(&id).await.iter().all(|run| run.status != RunStatus::Ok), "no run left covers the slot written");
    // Core restarts, and the clock is set back into that slot.
    let lab = lab.restart().await;
    lab.sql("UPDATE widgets SET next_due=?2 WHERE id=?1", vec![id.clone(), schedule::slot_text(first)]).await;
    assert!(lab.tick(first + Span::minutes(1)).await.is_empty(), "the slot written is not read again");
    assert_eq!(lab.requests(), 1);
    assert_eq!(lab.widget(&id).await.next_due, Some(schedule::slot_text(first + Span::minutes(30))));
    // A catch-up of that slot, even one started by hand, is never written.
    let (wid, slot) = (id.clone(), schedule::slot_text(first));
    let status = lab.ws.stored(move |store| {
        let db = store.db.write()?;
        let run = store::start_run(&db, &wid, &slot, Trigger::Catchup, 2)?.unwrap();
        let outcome = Outcome::Ok { observed_at: crate::model::now(), body: json!({}), point: Some(-1.0) };
        Ok((store::commit(&db, &run.id, outcome, 288, &Then::default())?, store::runs(&db, &wid)?[0].reason.clone()))
    }).await.unwrap();
    assert_eq!(status, (RunStatus::Discarded, Some(store::SLOT_DONE.to_owned())));
    assert_eq!(lab.history(&id).await, [6.5], "nothing of it is kept");
    let through = lab.ws.stored(move |store| store::done_through(&*store.db.read()?, &grant.id)).await.unwrap();
    assert_eq!(through, Some(schedule::slot_text(first)));
    // The next slot is read, once.
    assert_eq!(lab.tick(first + Span::minutes(31)).await.len(), 1);
    lab.settle(&id).await;
    assert!(lab.tick(first + Span::minutes(32)).await.is_empty());
    assert_eq!((lab.requests(), lab.history(&id).await.len()), (2, 2));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refresh_joins_the_run_going_then_is_the_last_good_read_within_the_cooldown() {
    let lab = lab();
    lab.answer(Mode::Slow(good(), 600));
    let id = lab.draft(weather("Weather", 30)).await;
    lab.enable(&id).await.unwrap();
    let first = schedule::refresh_now(&lab.ws, &id).await.unwrap();
    assert_eq!(first.how, "started");
    for _ in 0..4 {
        assert_eq!(schedule::refresh_now(&lab.ws, &id).await.unwrap(), Refreshed { run_id: first.run_id.clone(), how: "joined" });
    }
    lab.settle(&id).await;
    assert_eq!(schedule::refresh_now(&lab.ws, &id).await.unwrap(), Refreshed { run_id: first.run_id.clone(), how: "coalesced" });
    assert_eq!(lab.requests(), 1, "five clicks, one request");
    // A refresh is a read of its own: the slot is still read on schedule.
    assert_eq!(lab.runs(&id).await[0].trigger, Trigger::Manual);
    // Not enabled, nothing to refresh.
    let draft = lab.draft(weather("Draft", 30)).await;
    assert_eq!(code(&schedule::refresh_now(&lab.ws, &draft).await.unwrap_err()), "not_active");
}

#[tokio::test(flavor = "multi_thread")]
async fn two_widgets_of_the_same_request_share_one_read_and_another_key_is_another_request() {
    let lab = lab();
    lab.answer(Mode::Slow(good(), 400));
    let a = lab.draft(weather("A", 30)).await;
    let b = lab.draft(weather("B", 30)).await;
    lab.enable(&a).await.unwrap();
    lab.enable(&b).await.unwrap();
    assert_eq!(lab.tick(Utc::now()).await.len(), 2);
    lab.settle(&a).await;
    lab.settle(&b).await;
    assert_eq!(lab.requests(), 1);
    assert!(lab.snapshot(&a).await.is_some() && lab.snapshot(&b).await.is_some());
    // The same source read with two keys is two requests.
    lab.keys().put("prices-demo", PRICES, Secret::new(CANARY.into())).unwrap();
    lab.keys().put("prices-other", PRICES, Secret::new(format!("{CANARY}-2"))).unwrap();
    let mut other = price("Other");
    other["source"]["secretHeaders"] = json!({"x-api-key": "prices-other"});
    let one = lab.draft(price("One")).await;
    let two = lab.draft(other).await;
    lab.enable(&one).await.unwrap();
    lab.enable(&two).await.unwrap();
    let later = Utc::now();
    let started: Vec<String> = lab.tick(later).await.into_iter().map(|run| run.widget_id).collect();
    assert!(started.contains(&one) && started.contains(&two), "{started:?}");
    lab.settle(&one).await;
    lab.settle(&two).await;
    assert_eq!(lab.requests(), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_wait_the_source_asks_for_holds_runs_refreshes_and_trials() {
    let lab = lab();
    lab.answer(Mode::Limited(2));
    let id = lab.draft(weather("Weather", 30)).await;
    lab.enable(&id).await.unwrap();
    assert_eq!(schedule::refresh_now(&lab.ws, &id).await.unwrap().how, "started");
    lab.settle(&id).await;
    let w = lab.widget(&id).await;
    assert_eq!((w.state, w.last_error.as_deref()), (State::Active, Some("rate_limited_429")));
    let wait = at(w.retry_at.as_deref().unwrap()) - Utc::now();
    assert!(wait > Span::milliseconds(500) && wait <= Span::seconds(2), "{wait}");
    assert_eq!(code(&schedule::refresh_now(&lab.ws, &id).await.unwrap_err()), "rate_limited");
    assert!(lab.tick(Utc::now()).await.is_empty());
    assert_eq!(code(&schedule::trial(&lab.ws, &id, 1, None).await.unwrap_err()), "rate_limited");
    assert_eq!(lab.requests(), 1, "nothing goes before the wait");
    // Once it has passed, the slot is read again.
    lab.answer(Mode::Ok(good()));
    tokio::time::sleep(Duration::from_millis(2200)).await;
    assert_eq!(lab.tick(Utc::now()).await.len(), 1);
    lab.settle(&id).await;
    assert_eq!(lab.requests(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_key_pauses_its_widget_and_a_key_set_again_resumes_nothing() {
    let lab = lab();
    lab.keys().put("prices-demo", PRICES, Secret::new(CANARY.into())).unwrap();
    let id = lab.draft(price("Coin")).await;
    let other = lab.draft(price("Coin, paused")).await;
    lab.enable(&id).await.unwrap();
    lab.enable(&other).await.unwrap();
    schedule::pause(&lab.ws, &other).await.unwrap();
    lab.answer(Mode::Status(401));
    assert_eq!(lab.tick(Utc::now()).await.len(), 1);
    lab.settle(&id).await;
    let w = lab.widget(&id).await;
    assert_eq!((w.state, w.paused, w.last_error.as_deref()), (State::Paused, Some(Paused::Auth), Some("auth_401")));
    assert!(lab.tick(Utc::now() + Span::days(1)).await.is_empty());
    assert_eq!(lab.requests(), 1);
    // The user sets the key again: no widget wakes by itself, and resuming
    // with another key than the one granted is refused.
    lab.answer(Mode::Ok(good()));
    lab.keys().put("prices-demo", PRICES, Secret::new(format!("{CANARY}-new"))).unwrap();
    assert_eq!(lab.widget(&id).await.paused, Some(Paused::Auth));
    assert_eq!(lab.widget(&other).await.paused, Some(Paused::User));
    assert_eq!(code(&schedule::resume(&lab.ws, &id).await.unwrap_err()), "secret_changed");
    assert_eq!(code(&schedule::resume(&lab.ws, &other).await.unwrap_err()), "secret_changed");
    assert!(lab.tick(Utc::now() + Span::days(1)).await.is_empty());
    assert_eq!(lab.requests(), 1);
    // Enabling it again, with the new key, is the user's choice for one widget.
    lab.enable(&id).await.unwrap();
    assert_eq!(lab.tick(Utc::now()).await.len(), 1);
    lab.settle(&id).await;
    assert!(lab.snapshot(&id).await.is_some());
    assert_eq!(lab.widget(&other).await.paused, Some(Paused::User));
}

#[tokio::test(flavor = "multi_thread")]
async fn failures_back_off_keep_the_last_good_read_and_one_that_would_fail_again_pauses_after_the_limit() {
    let lab = lab();
    let id = lab.draft(weather("Weather", 30)).await;
    lab.enable(&id).await.unwrap();
    let now = Utc::now();
    lab.tick(now).await;
    lab.settle(&id).await;
    let good_run = lab.snapshot(&id).await.unwrap().run_id;
    lab.answer(Mode::Status(500));
    assert_eq!(lab.tick(now + Span::hours(1)).await.len(), 1);
    lab.settle(&id).await;
    let w = lab.widget(&id).await;
    assert_eq!((w.state, w.failures, w.last_error.as_deref()), (State::Active, 1, Some("http_500")));
    let wait = at(w.retry_at.as_deref().unwrap()) - Utc::now();
    assert!(wait > Span::minutes(29) && wait <= Span::minutes(30), "the first failure backs off one interval: {wait}");
    assert!(lab.tick(Utc::now()).await.is_empty(), "not before the backoff");
    lab.answer(Mode::Status(404));
    assert_eq!(lab.tick(now + Span::days(2)).await.len(), 1);
    lab.settle(&id).await;
    let w = lab.widget(&id).await;
    assert_eq!((w.state, w.failures), (State::Active, 2));
    let wait = at(w.retry_at.as_deref().unwrap()) - Utc::now();
    assert!(wait > Span::minutes(59) && wait <= Span::minutes(60), "then twice as long, up to the limit: {wait}");
    assert_eq!(lab.tick(now + Span::days(4)).await.len(), 1);
    lab.settle(&id).await;
    let w = lab.widget(&id).await;
    assert_eq!((w.state, w.paused, w.failures, w.last_error.as_deref()), (State::Paused, Some(Paused::Failing), 3, Some("http_404")));
    assert_eq!(lab.snapshot(&id).await.unwrap().run_id, good_run, "the last good read stays");
    assert!(lab.tick(now + Span::days(9)).await.is_empty());
    assert_eq!(lab.requests(), 4);
}

#[tokio::test(flavor = "multi_thread")]
async fn pausing_stops_the_run_going_and_its_result_is_never_written() {
    let lab = lab();
    lab.answer(Mode::Slow(good(), 1500));
    let id = lab.draft(weather("Weather", 30)).await;
    lab.enable(&id).await.unwrap();
    let run = schedule::refresh_now(&lab.ws, &id).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(schedule::pause(&lab.ws, &id).await.unwrap());
    assert!(lab.ws.widgets.going(&id).is_none(), "its run stopped");
    tokio::time::sleep(Duration::from_millis(1600)).await;
    assert!(lab.snapshot(&id).await.is_none());
    let ended = lab.runs(&id).await.into_iter().find(|r| r.id == run.run_id).unwrap();
    assert_eq!((ended.status, ended.reason.as_deref()), (RunStatus::Cancelled, Some(store::PAUSED)));
    assert!(schedule::resume(&lab.ws, &id).await.unwrap());
    assert_eq!(lab.widget(&id).await.state, State::Active);
    // Enabling again stops the run going the same way.
    let run = schedule::refresh_now(&lab.ws, &id).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    lab.enable(&id).await.unwrap();
    tokio::time::sleep(Duration::from_millis(1600)).await;
    let ended = lab.runs(&id).await.into_iter().find(|r| r.id == run.run_id).unwrap();
    assert_eq!((ended.status, ended.reason.as_deref()), (RunStatus::Cancelled, Some(store::SUPERSEDED)));
    assert!(lab.snapshot(&id).await.is_none());
    assert!(schedule::delete(&lab.ws, &id).await.unwrap());
}

#[tokio::test(flavor = "multi_thread")]
async fn enabling_keeps_to_the_shortest_interval_and_the_most_active_widgets() {
    let lab = lab();
    let fast = lab.draft(weather("Fast", 1)).await;
    assert_eq!(code(&lab.enable(&fast).await.unwrap_err()), "interval");
    let saved = lab.ws.stored(|store| limits::save(&*store.db.write()?, Limits { max_active: 1, ..Limits::default() })).await.unwrap();
    assert_eq!((saved.version, saved.max_active), (1, 1));
    let stale = lab.ws.stored(|store| limits::save(&*store.db.write()?, Limits { max_active: 2, ..Limits::default() })).await.unwrap_err();
    assert_eq!(code(&stale), "version_conflict");
    let wide = lab.ws.stored(|store| limits::save(&*store.db.write()?, Limits { version: 1, max_active: 99, ..Limits::default() }))
        .await.unwrap_err();
    assert_eq!(code(&wide), "invalid_input");
    let a = lab.draft(weather("A", 30)).await;
    let b = lab.draft(weather("B", 30)).await;
    lab.enable(&a).await.unwrap();
    assert_eq!(code(&lab.enable(&b).await.unwrap_err()), "limit");
    lab.enable(&a).await.unwrap();
    schedule::pause(&lab.ws, &a).await.unwrap();
    lab.enable(&b).await.unwrap();
    assert_eq!(code(&schedule::resume(&lab.ws, &a).await.unwrap_err()), "limit");
    assert_eq!(lab.widget(&a).await.state, State::Paused);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_key_echoed_as_a_number_fails_the_read_as_a_type_and_is_never_a_value_or_history() {
    let lab = lab();
    lab.keys().put("prices-demo", PRICES, Secret::new(NUMERIC.into())).unwrap();
    lab.answer(Mode::Ok(json!({"coin":{"usd":73019284656121_u64},"echo":73019284656121.0_f64})));
    let id = lab.draft(price("Coin")).await;
    lab.enable(&id).await.unwrap();
    lab.tick(Utc::now()).await;
    lab.settle(&id).await;
    let w = lab.widget(&id).await;
    assert_eq!((w.state, w.failures, w.last_error.as_deref()), (State::Active, 1, Some("mapping_type")));
    assert!(lab.snapshot(&id).await.is_none());
    assert!(lab.history(&id).await.is_empty());
    // The user's trial shows the answer redacted, and no value from it.
    let tried = schedule::trial(&lab.ws, &id, 1, None).await.unwrap();
    assert!(tried.ok);
    assert_eq!(tried.answer, Some(json!({"coin":{"usd":"[redacted]"},"echo":"[redacted]"})));
    assert_eq!((tried.snapshot, tried.error.as_deref()), (None, Some("mapping_type")));
    assert_eq!(code(&schedule::trial(&lab.ws, &id, 1, None).await.unwrap_err()), "cooldown", "a trial again at once is refused");
    // An ordinary number beside it is a value as before.
    lab.answer(Mode::Ok(json!({"coin":{"usd":73019284656122_u64}})));
    lab.tick(Utc::now() + Span::days(1)).await;
    lab.settle(&id).await;
    assert_eq!(lab.history(&id).await, [73019284656122.0]);
    let mut holding = Vec::new();
    let mut folders = vec![lab.dir.path().to_path_buf()];
    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(&folder).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                folders.push(path);
            } else if std::fs::read(&path).unwrap_or_default().windows(NUMERIC.len()).any(|w| w == NUMERIC.as_bytes()) {
                holding.push(path.file_name().unwrap().to_string_lossy().into_owned());
            }
        }
    }
    assert_eq!(holding, ["widget-keys.json"], "the key is only in the key file");
}

/// A request as the user's browser on Core's port sends it, with `extra` headers.
async fn call(app: &Router, method: &str, uri: &str, body: Option<Value>, extra: &[(&str, &str)]) -> (StatusCode, String) {
    let mut builder = Request::builder().method(method).uri(uri).header("host", "127.0.0.1:4317")
        .header("x-yuzuno-client", "desktop").header("content-type", "application/json");
    for (name, value) in extra {
        builder = builder.header(*name, *value);
    }
    let request = builder.body(body.map_or_else(Body::empty, |b| Body::from(b.to_string()))).unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

#[tokio::test(flavor = "multi_thread")]
async fn every_widget_route_refuses_an_agent_credential_and_no_answer_holds_a_key() {
    let lab = lab();
    let app = server::router(lab.ws.clone(), lab.ws.data_dir.join("assets"));
    let routes = [("GET", "/api/widgets"), ("POST", "/api/widgets"), ("GET", "/api/widgets/limits"), ("PUT", "/api/widgets/limits"),
        ("GET", "/api/widgets/run-limits"), ("PUT", "/api/widgets/run-limits"),
        ("DELETE", "/api/widgets/w-x"), ("POST", "/api/widgets/w-x/versions"), ("GET", "/api/widgets/w-x/versions/1"),
        ("POST", "/api/widgets/w-x/versions/1/trial"), ("POST", "/api/widgets/w-x/enable"), ("POST", "/api/widgets/w-x/pause"),
        ("POST", "/api/widgets/w-x/resume"), ("POST", "/api/widgets/w-x/refresh"), ("POST", "/api/widgets/weather/search"),
        ("PUT", "/api/widgets/w-x/weather/default"), ("GET", "/api/widget-keys"),
        ("PUT", "/api/widget-keys/prices-demo"), ("DELETE", "/api/widget-keys/prices-demo")];
    for (method, path) in routes {
        let (status, answer) = call(&app, method, path, Some(json!({})), &[("authorization", "Bearer agent-token-synthetic")]).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}: {answer}");
    }
    let mut answers = Vec::new();
    let (status, key) = call(&app, "PUT", "/api/widget-keys/prices-demo", Some(json!({"value":CANARY,"host":PRICES})), &[]).await;
    assert_eq!(status, StatusCode::OK, "{key}");
    answers.push(key);
    let (status, refused) = call(&app, "PUT", "/api/widget-keys/prices-demo", Some(json!({"value":CANARY,"host":PRICES,"show":true})), &[]).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
    answers.push(refused);
    let (status, drafted) = call(&app, "POST", "/api/widgets", Some(json!({"spec": price("Coin")})), &[]).await;
    assert_eq!(status, StatusCode::OK, "{drafted}");
    let id = serde_json::from_str::<Value>(&drafted).unwrap()["id"].as_str().unwrap().to_owned();
    let (status, version) = call(&app, "GET", &format!("/api/widgets/{id}/versions/1"), None, &[]).await;
    assert_eq!(status, StatusCode::OK, "{version}");
    let offer = serde_json::from_str::<Value>(&version).unwrap()["offer"].clone();
    assert_eq!(offer["targets"], json!([PRICES]));
    answers.push(version);
    let (status, tried) = call(&app, "POST", &format!("/api/widgets/{id}/versions/1/trial"), None, &[]).await;
    assert_eq!(status, StatusCode::OK, "{tried}");
    assert_eq!(serde_json::from_str::<Value>(&tried).unwrap()["answer"]["coin"]["usd"], json!(101.5));
    answers.push(tried);
    let approval = json!({"version": offer["version"], "hash": offer["hash"], "targets": offer["targets"], "account": offer["account"]});
    let (status, enabled) = call(&app, "POST", &format!("/api/widgets/{id}/enable"), Some(approval), &[]).await;
    assert_eq!(status, StatusCode::OK, "{enabled}");
    let (status, changed) = call(&app, "POST", &format!("/api/widgets/{id}/enable"),
        Some(json!({"version":1,"hash":"0".repeat(64),"targets":[PRICES],"account":offer["account"]})), &[]).await;
    assert_eq!((status, serde_json::from_str::<Value>(&changed).unwrap()["error"].clone()), (StatusCode::CONFLICT, json!("hash_mismatch")));
    let (status, refreshed) = call(&app, "POST", &format!("/api/widgets/{id}/refresh"), None, &[]).await;
    assert_eq!(status, StatusCode::OK, "{refreshed}");
    lab.settle(&id).await;
    let (status, listed) = call(&app, "GET", "/api/widgets", None, &[]).await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    let shown = &serde_json::from_str::<Value>(&listed).unwrap()["widgets"][0];
    assert_eq!(shown["snapshot"]["body"]["elements"]["m"]["props"]["items"][0]["value"], json!(101.5));
    assert_eq!((shown["history"][0]["value"].clone(), shown["state"].clone(), shown["runs"][0]["status"].clone()),
        (json!(101.5), json!("active"), json!("ok")));
    answers.push(listed);
    for (method, path) in [("POST", format!("/api/widgets/{id}/pause")), ("POST", format!("/api/widgets/{id}/resume")),
        ("GET", "/api/widgets/limits".into()), ("GET", "/api/widget-keys".into())] {
        let (status, answer) = call(&app, method, &path, None, &[]).await;
        assert_eq!(status, StatusCode::OK, "{method} {path}: {answer}");
        answers.push(answer);
    }
    let (status, limits) = call(&app, "PUT", "/api/widgets/limits", Some(json!(Limits { max_active: 2, ..Limits::default() })), &[]).await;
    assert_eq!((status, serde_json::from_str::<Value>(&limits).unwrap()["version"].clone()), (StatusCode::OK, json!(1)), "{limits}");
    let (status, gone) = call(&app, "DELETE", &format!("/api/widgets/{id}"), None, &[]).await;
    assert_eq!((status, gone.as_str()), (StatusCode::OK, r#"{"deleted":true}"#));
    let (status, missing) = call(&app, "POST", "/api/widgets/w-none/pause", None, &[]).await;
    assert_eq!((status, serde_json::from_str::<Value>(&missing).unwrap()["error"].clone()), (StatusCode::NOT_FOUND, json!("not_found")));
    for answer in &answers {
        assert!(!answer.contains(CANARY), "no key in {answer}");
    }
}

// Lead comment 15681 §1: a wait or a backoff counts from when the answer
// came, not from when the read was asked for, and is one time for every read
// of the request: a run, a refresh, a read shared with another widget and a
// trial. The answers here come late, as from a slow source or after a wait
// for the host.

#[tokio::test(flavor = "multi_thread")]
async fn a_wait_a_late_answer_asks_for_counts_from_the_answer_for_every_read_of_its_request() {
    let lab = lab();
    let one = lab.draft(weather("One", 30)).await;
    lab.enable(&one).await.unwrap();
    let two = lab.draft(weather("Two", 30)).await;
    lab.enable(&two).await.unwrap();
    lab.answer(Mode::Late { status: 429, retry_after: Some("2".into()), ms: 1500 });
    let asked = Utc::now();
    assert_eq!(schedule::refresh_now(&lab.ws, &one).await.unwrap().how, "started");
    lab.settle(&one).await;
    let w = lab.widget(&one).await;
    assert_eq!(w.last_error.as_deref(), Some("rate_limited_429"));
    let wait_until = at(w.retry_at.as_deref().unwrap());
    // 1.5 s for the answer, then the 2 s it asked for.
    assert!(wait_until - asked >= Span::milliseconds(3400) && wait_until - asked <= Span::seconds(5), "{}", wait_until - asked);
    // Past the 2 s from the ask, before the 2 s from the answer: nothing is sent.
    until(asked + Span::milliseconds(2600)).await;
    assert!(Utc::now() < wait_until);
    for id in [&one, &two] {
        assert_eq!(code(&schedule::refresh_now(&lab.ws, id).await.unwrap_err()), "rate_limited", "{id}");
    }
    assert_eq!(code(&schedule::trial(&lab.ws, &two, 1, None).await.unwrap_err()), "rate_limited");
    // The other widget's own run is due: it is held to the same time, unsent.
    let started = lab.tick(Utc::now()).await;
    assert_eq!(started.iter().map(|run| run.widget_id.as_str()).collect::<Vec<_>>(), [two.as_str()]);
    lab.settle(&two).await;
    assert_eq!(lab.widget(&two).await.retry_at, w.retry_at, "one wait for the request");
    assert_eq!(lab.requests(), 1, "nothing goes before the wait");
    // After it, the request is read again.
    until(wait_until + Span::milliseconds(200)).await;
    lab.answer(Mode::Ok(good()));
    assert_eq!(schedule::refresh_now(&lab.ws, &one).await.unwrap().how, "started");
    lab.settle(&one).await;
    assert_eq!(lab.requests(), 2);
    assert!(lab.snapshot(&one).await.is_some());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_date_a_late_503_asks_to_wait_until_is_kept_to_and_reading_resumes_after_it() {
    let lab = lab();
    let id = lab.draft(weather("Weather", 30)).await;
    lab.enable(&id).await.unwrap();
    let asked = Utc::now();
    let date = (asked + Span::seconds(4)).with_nanosecond(0).unwrap();
    lab.answer(Mode::Late { status: 503, retry_after: Some(date.to_rfc2822()), ms: 1500 });
    assert_eq!(schedule::refresh_now(&lab.ws, &id).await.unwrap().how, "started");
    lab.settle(&id).await;
    let w = lab.widget(&id).await;
    assert_eq!(w.last_error.as_deref(), Some("rate_limited_503"));
    let wait_until = at(w.retry_at.as_deref().unwrap());
    assert!((wait_until - date).num_milliseconds().abs() < 300, "waits until {wait_until}, asked for {date}");
    // Well after the date less the time the answer took: still nothing sent.
    until(date - Span::milliseconds(700)).await;
    assert_eq!(code(&schedule::refresh_now(&lab.ws, &id).await.unwrap_err()), "rate_limited");
    assert_eq!(code(&schedule::trial(&lab.ws, &id, 1, None).await.unwrap_err()), "rate_limited");
    assert!(lab.tick(Utc::now()).await.is_empty());
    assert_eq!(lab.requests(), 1);
    until(date + Span::milliseconds(200)).await;
    lab.answer(Mode::Ok(good()));
    assert_eq!(schedule::refresh_now(&lab.ws, &id).await.unwrap().how, "started");
    lab.settle(&id).await;
    assert_eq!(lab.requests(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_backoff_counts_from_the_answer_not_from_the_wait_for_the_host_or_the_source() {
    let lab = lab();
    // Two requests to one host, which is read once at a time (perHostConcurrency 1).
    let one = lab.draft(weather_at("One", 30, "/v1/now")).await;
    lab.enable(&one).await.unwrap();
    let two = lab.draft(weather_at("Two", 30, "/v1/later")).await;
    lab.enable(&two).await.unwrap();
    lab.answer(Mode::Late { status: 500, retry_after: None, ms: 1000 });
    let asked = Utc::now();
    assert_eq!(lab.tick(asked).await.len(), 2);
    lab.settle(&one).await;
    lab.settle(&two).await;
    assert_eq!(lab.requests(), 2);
    let mut waits = Vec::new();
    for id in [&one, &two] {
        let w = lab.widget(id).await;
        assert_eq!(w.last_error.as_deref(), Some("http_500"));
        waits.push(at(w.retry_at.as_deref().unwrap()) - asked - Span::minutes(30));
    }
    waits.sort();
    // The first answer came after 1 s; the second waited 1 s for the host, then 1 s more.
    assert!(waits[0] >= Span::milliseconds(900) && waits[1] >= Span::milliseconds(1900), "{waits:?}");
    assert!(waits[1] <= Span::seconds(5), "{waits:?}");
}

// Review c64b21f6 P3: a retry that runs when it is due is a scheduled read;
// only slots a Core asleep or stopped did not look at count as missed.
#[tokio::test(flavor = "multi_thread")]
async fn a_retry_on_time_is_a_scheduled_read_and_only_a_core_asleep_counts_missed_slots() {
    let lab = lab();
    let id = lab.draft(weather("Weather", 30)).await;
    lab.enable(&id).await.unwrap();
    lab.answer(Mode::Status(500));
    assert_eq!(lab.tick(Utc::now()).await.len(), 1);
    lab.settle(&id).await;
    // Due again after one interval's backoff: read as a scheduled slot, nothing missed.
    let retry = at(lab.widget(&id).await.retry_at.as_deref().unwrap());
    let started = lab.tick(retry).await;
    assert_eq!((started.len(), started[0].trigger, started[0].missed), (1, Trigger::Schedule, 0));
    lab.settle(&id).await;
    // A Core asleep two hours past the next retry makes it up once, counting the slots it missed.
    lab.answer(Mode::Ok(good()));
    let retry = at(lab.widget(&id).await.retry_at.as_deref().unwrap());
    let started = lab.tick(retry + Span::hours(2)).await;
    assert_eq!((started.len(), started[0].trigger, started[0].missed), (1, Trigger::Catchup, 4));
    lab.settle(&id).await;
    assert_eq!(lab.history(&id).await, [6.5]);
}

// Lead comment 15681 §2: an enable or a pause stops only the run it
// replaced. A run that starts between its change and its stop (a look, a
// refresh, a resume) goes on to its end, and an earlier start never takes
// the place of a later one. Core is held at each step (`Lab::hold_at`).

#[tokio::test(flavor = "multi_thread")]
async fn enabling_again_stops_only_the_run_it_replaced_and_a_refresh_in_between_runs_to_its_end() {
    let lab = lab();
    let id = lab.draft(weather("Weather", 30)).await;
    lab.enable(&id).await.unwrap();
    lab.answer(Mode::Slow(temp(1.0), 600));
    let old = lab.tick(Utc::now()).await.remove(0);
    // The user enables it again; Core is held after the change, before the stop.
    let (keys, wid) = (lab.keys(), id.clone());
    let offer = lab.ws.stored(move |store| authorize::offer(&*store.db.read()?, &keys, &wid, 1)).await.unwrap();
    let (there, go) = lab.hold_at("enable");
    let (ws, wid) = (lab.ws.clone(), id.clone());
    let enabling = tokio::spawn(async move { schedule::enable(&ws, &wid, offer.version, offer.hash, offer.targets, offer.account, None, None).await });
    there.await.unwrap();
    // The run replaced ends by itself meanwhile, writing nothing; then the user refreshes.
    lab.settle(&id).await;
    assert!(lab.snapshot(&id).await.is_none());
    lab.answer(Mode::Slow(temp(2.0), 600));
    let Refreshed { run_id, how } = schedule::refresh_now(&lab.ws, &id).await.unwrap();
    assert_eq!(how, "started");
    go.send(()).unwrap();
    enabling.await.unwrap().unwrap();
    assert_eq!(lab.ws.widgets.going(&id), Some(run_id.clone()), "the refresh under the new grant goes on");
    lab.settle(&id).await;
    let runs = lab.runs(&id).await;
    let status = |run: &str| runs.iter().find(|r| r.id == run).map(|r| r.status);
    assert_eq!((status(&run_id), status(&old.id)), (Some(RunStatus::Ok), Some(RunStatus::Cancelled)));
    assert_eq!(lab.history(&id).await, [2.0], "nothing of the run replaced");
    // The next slot starts.
    let next = schedule::slot_of(Utc::now(), 30) + Span::minutes(30) + Span::seconds(1);
    assert_eq!(lab.tick(next).await.len(), 1);
    lab.settle(&id).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn pausing_then_resuming_at_once_keeps_the_new_run_and_writes_nothing_of_the_old() {
    let lab = lab();
    let id = lab.draft(weather("Weather", 30)).await;
    lab.enable(&id).await.unwrap();
    lab.answer(Mode::Slow(temp(1.0), 600));
    let old = lab.tick(Utc::now()).await.remove(0);
    let (there, go) = lab.hold_at("pause");
    let (ws, wid) = (lab.ws.clone(), id.clone());
    let pausing = tokio::spawn(async move { schedule::pause(&ws, &wid).await });
    there.await.unwrap();
    // Between the pause and its stop, the run paused ends by itself, writing
    // nothing; the user resumes and the widget is due.
    lab.settle(&id).await;
    assert!(lab.snapshot(&id).await.is_none());
    assert!(schedule::resume(&lab.ws, &id).await.unwrap());
    lab.answer(Mode::Slow(temp(2.0), 600));
    let new = lab.tick(Utc::now()).await.remove(0);
    go.send(()).unwrap();
    assert!(pausing.await.unwrap().unwrap());
    assert_eq!(lab.widget(&id).await.state, State::Active);
    assert_eq!(lab.ws.widgets.going(&id), Some(new.id.clone()), "the run after the resume goes on");
    lab.settle(&id).await;
    let runs = lab.runs(&id).await;
    let status = |run: &str| runs.iter().find(|r| r.id == run).map(|r| r.status);
    assert_eq!((status(&new.id), status(&old.id)), (Some(RunStatus::Ok), Some(RunStatus::Cancelled)));
    assert_eq!(lab.history(&id).await, [2.0], "nothing of the run paused");
    let next = schedule::slot_of(Utc::now(), 30) + Span::minutes(30) + Span::seconds(1);
    assert_eq!(lab.tick(next).await.len(), 1);
    lab.settle(&id).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_run_started_before_a_pause_never_takes_the_place_of_the_run_after_the_resume() {
    let lab = lab();
    let id = lab.draft(weather("Weather", 30)).await;
    lab.enable(&id).await.unwrap();
    lab.answer(Mode::Slow(temp(1.0), 1500));
    // A look starts a run, and is held before it sets it going.
    let (there, go) = lab.hold_at("launch");
    let ws = lab.ws.clone();
    let looking = tokio::spawn(async move { schedule::tick(&ws, Utc::now(), false).await.map(|ticked| ticked.started) });
    there.await.unwrap();
    // Meanwhile the user pauses and resumes, and the next look starts its own run.
    assert!(schedule::pause(&lab.ws, &id).await.unwrap());
    assert!(schedule::resume(&lab.ws, &id).await.unwrap());
    lab.answer(Mode::Slow(temp(2.0), 800));
    let new = lab.tick(Utc::now()).await.remove(0);
    go.send(()).unwrap();
    let old = looking.await.unwrap().unwrap().remove(0);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(lab.ws.widgets.going(&id), Some(new.id.clone()), "the earlier start does not take its place");
    assert_eq!(schedule::refresh_now(&lab.ws, &id).await.unwrap(), Refreshed { run_id: new.id.clone(), how: "joined" });
    lab.settle(&id).await;
    let runs = lab.runs(&id).await;
    let status = |run: &str| runs.iter().find(|r| r.id == run).map(|r| r.status);
    assert_eq!((status(&new.id), status(&old.id)), (Some(RunStatus::Ok), Some(RunStatus::Cancelled)));
    assert_eq!(lab.history(&id).await, [2.0]);
    assert_eq!(lab.requests(), 1, "the earlier start sent nothing");
}

/// A synthetic definition of spec 4, which this Core does not read: a step
/// before its source, whose value the source's query takes.
fn later_spec() -> Value {
    json!({"spec":4,"title":"Weather by city","intervalMinutes":30,"size":"small",
        "inputs":{"city":{"label":"City","value":"Zürich"}},
        "before":[{"id":"geo","url":"https://weather.example.test/v1/geocode?name={city}","keep":{"lat":"/results/0/lat"}}],
        "source":{"type":"http","url":"https://weather.example.test/v1/forecast?lat={geo.lat}","headers":{},"secretHeaders":{}},
        "display":{"metrics":[{"label":"Now","path":"/current/temp","unit":"°C"}]}})
}

/// `definition` kept as a widget's next version and enabled as a newer Core
/// would have, before a rollback to this one: never checked by this Core,
/// granted the host it names, and due at once. Its version.
async fn kept_and_enabled(lab: &Lab, id: &str, definition: Value) -> i64 {
    let wid = id.to_owned();
    lab.ws.stored(move |store| {
        let db = store.db.write()?;
        let version = store::add_version(&db, &wid, "user", &definition)?;
        let targets = vec![WEATHER.to_owned()];
        store::enable(&db, &wid, &store::Authorization { version: version.version, hash: &version.hash, targets: &targets, account: "" })?;
        Ok(version.version)
    })
    .await
    .unwrap()
}

/// What that newer Core showed of it: a good read of its own, by hand, so
/// that the slot due now is still to read.
async fn shown_by_a_newer_core(lab: &Lab, id: &str) -> store::Snapshot {
    let wid = id.to_owned();
    lab.ws.stored(move |store| {
        let db = store.db.write()?;
        let run = store::start_run(&db, &wid, "manual-newer", Trigger::Manual, 0)?.unwrap();
        let outcome = Outcome::Ok { observed_at: crate::model::now(), body: json!({"root":"m","elements":{}}), point: Some(4.5) };
        store::commit(&db, &run.id, outcome, 288, &Then::default())?;
        Ok(())
    })
    .await
    .unwrap();
    lab.snapshot(id).await.unwrap()
}

/// F1 (design r2 §8, PR 2-0): an enabled widget whose definition is of a
/// later spec pauses as failing at its first run, sending nothing; no later
/// look starts it, resuming it is refused, and it keeps its last good read,
/// while a spec 1 widget reads on. The user's way back is enabling a version
/// this Core reads.
#[tokio::test(flavor = "multi_thread")]
async fn a_definition_of_a_later_spec_pauses_at_once_sends_nothing_and_is_not_resumed_while_spec_1_reads_on() {
    let lab = lab();
    let plain = lab.draft(weather_at("Weather", 30, "/v1/plain")).await;
    lab.enable(&plain).await.unwrap();
    let id = lab.draft(weather("Weather by city", 30)).await;
    let later = kept_and_enabled(&lab, &id, later_spec()).await;
    let shown = shown_by_a_newer_core(&lab, &id).await;
    let before = lab.widget(&id).await;
    let only_plain = |lab: &Lab| lab.server.requests().iter().all(|head| head.starts_with("GET /v1/plain "));

    let now = Utc::now();
    assert_eq!(lab.tick(now).await.len(), 2, "both are due");
    lab.settle(&id).await;
    lab.settle(&plain).await;
    let w = lab.widget(&id).await;
    assert_eq!((w.state, w.paused, w.paused_by.as_deref(), w.last_error.as_deref()),
        (State::Paused, Some(Paused::Failing), None, Some("spec_unsupported")));
    assert_eq!((w.failures, w.epoch, w.grant.as_ref().map(|grant| grant.version)), (1, before.epoch + 1, Some(later)));
    assert_eq!((w.next_due, w.retry_at), (None, None));
    let runs = lab.runs(&id).await;
    let failed = runs.iter().find(|run| run.id != shown.run_id).unwrap();
    assert_eq!((failed.status, failed.reason.as_deref()), (RunStatus::Failed, Some("spec_unsupported")));
    assert_eq!(lab.snapshot(&id).await.as_ref(), Some(&shown), "its last good read stays");
    assert_eq!((lab.requests(), only_plain(&lab)), (1, true), "only the spec 1 widget sent a request");
    assert_eq!(lab.history(&plain).await, [6.5]);

    // No later look starts it: not on the next slot, nor a day on, when the
    // spec 1 widget reads its next slot and then makes up the ones missed.
    for then in [now + Span::minutes(31), now + Span::days(1)] {
        let started = lab.tick(then).await;
        assert_eq!(started.iter().map(|run| run.widget_id.as_str()).collect::<Vec<_>>(), [plain.as_str()]);
        lab.settle(&plain).await;
    }
    assert_eq!(lab.history(&plain).await.len(), 3, "the spec 1 widget reads on");

    // Resuming is refused and changes nothing; a trial and a refresh send nothing.
    assert_eq!(code(&schedule::resume(&lab.ws, &id).await.unwrap_err()), "spec_version");
    assert_eq!(code(&schedule::trial(&lab.ws, &id, later, None).await.unwrap_err()), "spec_version");
    assert_eq!(code(&schedule::refresh_now(&lab.ws, &id).await.unwrap_err()), "not_active");
    let w = lab.widget(&id).await;
    assert_eq!((w.state, w.paused, w.epoch, w.failures), (State::Paused, Some(Paused::Failing), before.epoch + 1, 1));
    assert!(lab.tick(now + Span::days(2)).await.iter().all(|run| run.widget_id == plain));
    lab.settle(&plain).await;
    assert_eq!(lab.runs(&id).await.len(), runs.len(), "no run of it started since");
    assert_eq!(lab.snapshot(&id).await, Some(shown));
    assert_eq!((lab.requests(), only_plain(&lab)), (4, true));

    // The user enables the version this Core reads: it reads again.
    lab.enable(&id).await.unwrap();
    assert!(lab.tick(Utc::now()).await.iter().any(|run| run.widget_id == id));
    lab.settle(&id).await;
    let w = lab.widget(&id).await;
    assert_eq!((w.state, w.last_error, w.grant.map(|grant| grant.version)), (State::Active, None, Some(1)));
    assert_eq!(lab.history(&id).await, [6.5]);
    assert_eq!(lab.requests(), 5);
    assert!(lab.server.requests().last().unwrap().starts_with("GET /v1/now "));
}

/// A run of a later spec's grant that the user's enabling of a version this
/// Core reads overtook, before it started (`launch`) or after it found it
/// could not read the definition (`commit`), pauses nothing and counts no
/// failure: the version enabled reads.
#[tokio::test(flavor = "multi_thread")]
async fn a_run_overtaken_by_enabling_a_version_this_core_reads_never_pauses_it() {
    for at in ["launch", "commit"] {
        let lab = lab();
        let id = lab.draft(weather("Weather by city", 30)).await;
        kept_and_enabled(&lab, &id, later_spec()).await;
        let (there, go) = lab.hold_at(at);
        let ws = lab.ws.clone();
        let looking = tokio::spawn(async move { schedule::tick(&ws, Utc::now(), false).await.map(|ticked| ticked.started) });
        there.await.unwrap();
        lab.enable(&id).await.unwrap();
        let _ = go.send(());
        let old = looking.await.unwrap().unwrap().remove(0);
        lab.settle(&id).await;
        let w = lab.widget(&id).await;
        assert_eq!((w.state, w.paused, w.failures, w.last_error.as_deref()), (State::Active, None, 0, None), "{at}");
        assert_eq!(w.grant.map(|grant| grant.version), Some(1), "{at}");
        let ended = lab.runs(&id).await.into_iter().find(|run| run.id == old.id).unwrap();
        assert_eq!((ended.status, ended.reason.as_deref()), (RunStatus::Cancelled, Some(store::SUPERSEDED)), "{at}");
        assert_eq!(lab.requests(), 0, "{at}");
        assert_eq!(lab.tick(Utc::now()).await.len(), 1, "{at}");
        lab.settle(&id).await;
        assert_eq!((lab.requests(), lab.history(&id).await), (1, vec![6.5]), "{at}");
    }
}

/// What Core fails at before a read and is not a later spec is tried again
/// after a minute (`core_error`) and never pauses the widget: a definition
/// it refuses as it is, and a store read that fails, here a table gone for
/// a while.
#[tokio::test(flavor = "multi_thread")]
async fn other_failures_before_a_read_are_tried_again_and_never_taken_for_a_later_spec() {
    let lab = lab();
    let mut kept = Vec::new();
    for (n, (pointer, value)) in [("/spec", json!("2")), ("/spec", json!(0)), ("/title", json!(""))].into_iter().enumerate() {
        let id = lab.draft(weather(&format!("Weather {n}"), 30)).await;
        let mut definition = weather("Weather", 30);
        *definition.pointer_mut(pointer).unwrap() = value;
        kept_and_enabled(&lab, &id, definition).await;
        kept.push(id);
    }
    let read = lab.draft(weather("Weather", 30)).await;
    lab.enable(&read).await.unwrap();
    lab.sql("ALTER TABLE widget_snapshots RENAME TO widget_snapshots_away", Vec::new()).await;
    assert_eq!(lab.tick(Utc::now()).await.len(), 4);
    for id in kept.iter().chain([&read]) {
        lab.settle(id).await;
        let w = lab.widget(id).await;
        assert_eq!((w.state, w.paused, w.failures, w.last_error.as_deref()), (State::Active, None, 1, Some("core_error")), "{id}");
        let wait = at(w.retry_at.as_deref().unwrap()) - Utc::now();
        assert!(wait > Span::seconds(50) && wait <= Span::seconds(60), "{id}: {wait}");
    }
    assert_eq!(lab.requests(), 0);
    // The store reads again: so does the widget, after its minute.
    lab.sql("ALTER TABLE widget_snapshots_away RENAME TO widget_snapshots", Vec::new()).await;
    let started = lab.tick(Utc::now() + Span::minutes(2)).await;
    assert_eq!(started.len(), 4, "each is tried again");
    for id in kept.iter().chain([&read]) {
        lab.settle(id).await;
    }
    let w = lab.widget(&read).await;
    assert_eq!((w.state, w.failures, w.last_error), (State::Active, 0, None));
    assert_eq!((lab.requests(), lab.history(&read).await), (1, vec![6.5]));
    for id in &kept {
        let w = lab.widget(id).await;
        assert_eq!((w.state, w.failures, w.last_error.as_deref()), (State::Active, 2, Some("core_error")), "{id}");
    }
}
