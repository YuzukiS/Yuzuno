//! YN-296 phase 2, PR 2-4 (design r2 §8, X1–X10 and T9–T12): a widget's
//! transform, tried and run only where transforms may run, as the user
//! confirmed it. A Workspace in a temporary folder; every read goes to a
//! stand-in on 127.0.0.1 through the test network (fetch.rs `TestNet`), and
//! a stand-in runner (runner.rs `FakeRunner`) counts each run it starts as a
//! runner process would be counted. Each lab sets its platform open or
//! closed itself (`Service::set_platform`, a test's alone), so what a test
//! of either state asserts holds on Linux, where transforms are open, and on
//! macOS, where they are not. Synthetic hosts, keys and values only; no
//! model is started.
//!
//! The `real_` tests run the real runner binary, which `cargo test` builds
//! beside the test binary: the price example (X6), a trial and a run that
//! succeed, and a run stopped while its transform runs or before it starts
//! (X7). Their code loops or runs to its deadline, so they run in CI and in
//! managed Jobs only, on Linux; on macOS the runner is refused before it
//! starts (`real_macos_refuses_to_start_the_runner`), and nothing of X6 or
//! X7 runs there.
use super::{
    authorize::{self, Offer},
    fetch::TestNet,
    limits::{self, Limits},
    map,
    runner::{Configured, Failure, FakeRunner, ProcessRunner, Runner},
    schedule::{self, Trial},
    secrets::{Keys, Redactor},
    spec,
    store::{self, Paused, RunStatus, State},
    tools,
    transform::{self, Failed},
};
use crate::{
    model::AgentDetail,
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
use chrono::{DateTime, Duration as Span, Utc};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Arc, Mutex},
    time::Duration,
};
use tower::ServiceExt;

const CANARY: &str = "sk-test-CANARY-5c1f09e7b2d84a36";
const PRICES: &str = "prices.example.test";
const CHART: &str = "/v3/coins/coin/market_chart";
const SEARCH: &str = "/v3/search";
const NAMED_CHART: &str = "/v3/coins/market_chart";
const SIMPLE: &str = "/v3/simple/price";
/// The first price's time in the stand-in's answers (2026-12-24T00:00:00Z).
const T0: i64 = 1_798_070_400_000;
const HOUR: i64 = 3_600_000;

/// The design's price example (r2 §2.1), as the user would draft it.
const PRICE_CODE: &str = r#"function transform({prices}) {
  if (!Array.isArray(prices) || prices.length < 2) return {metrics: [{label: '24 小时', value: '数据不足'}]};
  const last = prices[prices.length - 1], target = last[0] - 864e5;
  let base = null;
  for (let i = prices.length - 1; i >= 0; i--) if (prices[i][0] <= target) { base = prices[i]; break; }
  const day = base && target - base[0] <= 72e5 ? Math.round((last[1] - base[1]) / base[1] * 1000) / 10 : '数据不足';
  const v = prices.map(p => p[1]), hours = (last[0] - prices[0][0]) / 36e5;
  const span = hours >= 24 ? Math.round(hours / 24) + ' 天' : Math.round(hours) + ' 小时';
  return {
    metrics: [Object.assign({label: '24 小时', value: day}, typeof day === 'number' ? {unit: '%'} : {}),
              {label: '低/高（' + span + '）', value: Math.min(...v).toFixed(0) + '–' + Math.max(...v).toFixed(0)}],
    line: {label: '价格', points: prices.map(p => [new Date(p[0]).toISOString().slice(5, 13), p[1]])},
    point: last[1]
  };
}"#;

/// What the stand-in answers on a path, switched by a test.
#[derive(Clone)]
enum Reply {
    Ok(Value),
    Slow(Value, u64),
}

struct Lab {
    _dir: tempfile::TempDir,
    ws: Arc<Workspace>,
    server: stand_in::Server,
    replies: Arc<Mutex<BTreeMap<String, Reply>>>,
    fake: Arc<FakeRunner>,
}

fn net(server: &stand_in::Server) -> TestNet {
    TestNet {
        names: [(PRICES.to_string(), vec!["11.22.33.47".parse().unwrap()])].into(),
        dial: SocketAddr::from(([127, 0, 0, 1], server.port)),
        root: server.root(),
    }
}

/// Hourly prices: `n` points from `T0`, `every` apart, rising by 10.
fn prices(n: usize, every: i64) -> Value {
    json!({"prices": (0..n).map(|i| json!([T0 + i as i64 * every, 40_000.0 + i as f64 * 10.0])).collect::<Vec<_>>()})
}

/// A Workspace whose transforms `runner` runs; its platform open with
/// `open`, else closed, whatever this Core was built for.
async fn lab_with(open: bool, runner: Option<Arc<dyn Runner>>) -> Lab {
    lab_of(Some(open), runner).await
}

/// A Workspace whose transforms `runner` runs; its platform as `platform`
/// sets it, or, with none, as this Core was built (runner.rs
/// `TRANSFORM_PLATFORMS`).
async fn lab_of(platform: Option<bool>, runner: Option<Arc<dyn Runner>>) -> Lab {
    let dir = tempfile::tempdir().unwrap();
    let replies = Arc::new(Mutex::new(BTreeMap::from([
        (CHART.to_owned(), Reply::Ok(prices(168, HOUR))),
        (NAMED_CHART.to_owned(), Reply::Ok(prices(4, HOUR))),
        (SEARCH.to_owned(), Reply::Ok(json!({"coins": [{"id": "coin-one"}]}))),
        (SIMPLE.to_owned(), Reply::Ok(json!({"coin": {"usd": 43120.0}}))),
    ])));
    let answering = replies.clone();
    let server = stand_in::serve_as(&[PRICES], move |path, _| {
        let route = path.split('?').next().unwrap_or_default();
        match answering.lock().unwrap().get(route).cloned() {
            Some(Reply::Ok(body)) => Answer::ok(body.to_string()),
            Some(Reply::Slow(body, ms)) => Answer { wait: Duration::from_millis(ms), ..Answer::ok(body.to_string()) },
            None => Answer::status(404),
        }
    });
    let ws = Workspace::new(dir.path().join("data"), dir.path().display().to_string(), "unused-codex".into()).unwrap();
    ws.widgets.hold.store(true, Ordering::SeqCst);
    *ws.widgets.test.lock().unwrap() = Some(net(&server));
    if let Some(open) = platform {
        ws.widgets.set_platform(open);
    }
    let fake = Arc::new(FakeRunner::answering([]));
    ws.widgets.use_runner(runner.unwrap_or_else(|| fake.clone()));
    let lab = Lab { _dir: dir, ws, server, replies, fake };
    // No cooldown: a test tries and refreshes as often as it needs.
    lab.ws.stored(|store| limits::save(&*store.db.write()?, Limits { refresh_cooldown_seconds: 0, ..Limits::default() })).await.unwrap();
    lab.set_key("prices-demo-key-one");
    lab
}

/// Transforms closed, as on a platform not open to them (macOS) or a Core
/// rolled back to a build that opens none.
async fn closed() -> Lab {
    lab_with(false, None).await
}

/// A test's platform opened, the stand-in runner ready.
async fn open() -> Lab {
    lab_with(true, None).await
}

/// The price widget of the design (r2 §2.1): one read, its prices to the code.
fn coded() -> Value {
    json!({"spec": 2, "title": "Coin range", "intervalMinutes": 15, "size": "wide",
        "source": {"type": "http", "url": "https://prices.example.test/v3/coins/coin/market_chart?vs=usd&days=7",
            "headers": {"accept": "application/json"}, "secretHeaders": {"x-api-key": "prices-key"}},
        "transform": {"lang": "js", "fields": {"prices": {"path": "/prices"}}, "code": PRICE_CODE},
        "display": {}})
}

/// A chain to a transform: a step finds the coin by name, its id goes to the
/// source and to the code, with the grant's history.
fn chained() -> Value {
    json!({"spec": 2, "title": "Coin by name", "intervalMinutes": 15, "size": "wide",
        "inputs": {"name": {"type": "text", "value": "coin one"}},
        "before": [{"id": "coin",
            "source": {"type": "http", "url": "https://prices.example.test/v3/search?query={name}", "headers": {},
                "secretHeaders": {"x-api-key": "prices-key"}},
            "keep": {"id": {"path": "/coins/0/id", "type": "text"}}}],
        "source": {"type": "http", "url": "https://prices.example.test/v3/coins/market_chart?id={coin.id}&days=7", "headers": {},
            "secretHeaders": {"x-api-key": "prices-key"}},
        "transform": {"lang": "js", "fields": {"prices": {"path": "/prices"}, "coin": {"keep": "coin.id"}, "past": {"history": true}},
            "code": "function transform({prices, coin, past}) { return {metrics: [{label: coin, value: past.length}]}; }"},
        "display": {}})
}

/// A widget with no code on the same host: what goes on while transforms are off.
fn plain() -> Value {
    json!({"spec": 2, "title": "Coin now", "intervalMinutes": 15, "size": "small",
        "source": {"type": "http", "url": "https://prices.example.test/v3/simple/price?ids=coin&vs=usd", "headers": {},
            "secretHeaders": {"x-api-key": "prices-key"}},
        "display": {"metrics": [{"label": "Now", "path": "/coin/usd", "unit": "$"}]}})
}

/// `value` with `pointer` set to `to`, a field added if its object has none.
fn with(mut value: Value, pointer: &str, to: Value) -> Value {
    let (parent, field) = pointer.rsplit_once('/').unwrap_or_else(|| panic!("{pointer}"));
    match value.pointer_mut(parent).unwrap_or_else(|| panic!("{pointer}")) {
        Value::Object(object) => {
            object.insert(field.to_owned(), to);
        }
        Value::Array(items) => items[field.parse::<usize>().unwrap_or_else(|_| panic!("{pointer}"))] = to,
        _ => panic!("{pointer}"),
    }
    value
}

/// A stand-in output: one metric, a line of one point, and a point.
fn output(value: f64) -> String {
    json!({"metrics": [{"label": "24 h", "value": value, "unit": "%"}], "line": {"label": "Price", "points": [["12-24T10", 43120.0]]},
        "point": value}).to_string()
}

/// One line of evidence for a managed Job's log (`--nocapture`): what a
/// test counted, by its name.
/// Prints a test's evidence on a line of its own, after `--nocapture`'s
/// test name, for the Job's log: `record: {...}`.
fn record(test: &str, mut fields: Value) {
    fields["test"] = json!(test);
    println!("\nrecord: {fields}");
}

fn code(error: &anyhow::Error) -> String {
    error.to_string().split(':').next().unwrap().to_string()
}

fn refusal(value: &Value) -> String {
    code(&spec::parse(value).unwrap_err())
}

/// What a page's trial names: the offer it shows, and, with `run`, the code
/// it confirms running.
fn scope(offer: &Offer, run: Option<&str>) -> Value {
    json!({"hash": offer.hash, "targets": offer.targets, "account": offer.account, "flowDigest": offer.flow_digest,
        "runCode": run.map(|sha256| json!({"sha256": sha256}))})
}

fn sha_of(offer: &Offer) -> String {
    offer.transform.as_ref().unwrap()["sha256"].as_str().unwrap().to_owned()
}

/// A request as the user's browser on Core's port sends it.
async fn call(app: &Router, method: &str, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
    let request = Request::builder().method(method).uri(uri).header("host", "127.0.0.1:4317").header("x-yuzuno-client", "desktop")
        .header("content-type", "application/json").body(body.map_or_else(Body::empty, |b| Body::from(b.to_string()))).unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1 << 22).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))))
}

async fn agent(ws: &Workspace, id: &str) {
    let detail: AgentDetail = serde_json::from_value(json!({
        "agent": {"id": id, "name": id, "cwd": "/tmp", "model": "test", "color": "sage", "threadId": null, "status": "offline",
            "createdAt": "2026-12-24T00:00:00Z", "updatedAt": "2026-12-24T00:00:00Z", "unreadCount": 0, "pendingCount": 0,
            "lastMessage": null, "lastSeq": 0, "reviewedSeq": 0, "error": null},
        "turns": [], "pending": [], "artifacts": []
    }))
    .unwrap();
    ws.store.insert(&detail).unwrap();
}

impl Lab {
    fn reply(&self, route: &str, reply: Reply) {
        self.replies.lock().unwrap().insert(route.to_owned(), reply);
    }

    fn requests(&self) -> usize {
        self.server.requests().len()
    }

    fn keys(&self) -> Keys {
        Keys::of(&self.ws.data_dir)
    }

    fn set_key(&self, value: &str) {
        self.keys().put("prices-key", PRICES, Secret::new(value.into())).unwrap();
    }

    async fn draft(&self, spec: Value) -> String {
        self.ws.stored(move |store| Ok(authorize::draft(&*store.db.write()?, "user", &spec)?.0)).await.unwrap()
    }

    async fn redraft(&self, id: &str, spec: Value) -> i64 {
        let id = id.to_owned();
        self.ws.stored(move |store| Ok(authorize::redraft(&*store.db.write()?, &id, "user", &spec)?.version)).await.unwrap()
    }

    async fn offer(&self, id: &str, version: i64) -> Offer {
        let (keys, id) = (self.keys(), id.to_owned());
        self.ws.stored(move |store| authorize::offer(&*store.db.read()?, &keys, &id, version)).await.unwrap()
    }

    /// The user's trial of `version` from a page showing its offer now, its
    /// code confirmed if it has one.
    async fn try_now(&self, id: &str, version: i64) -> anyhow::Result<Trial> {
        let offer = self.offer(id, version).await;
        let run = offer.transform.as_ref().map(|_| sha_of(&offer));
        schedule::trial(&self.ws, id, version, Some(scope(&offer, run.as_deref()))).await
    }

    /// The user tries `version` and enables it with its trial's ID.
    async fn enable(&self, id: &str, version: i64) -> anyhow::Result<store::Grant> {
        let tried = self.try_now(id, version).await?;
        let trial_id = tried.trial_id.clone().unwrap_or_else(|| panic!("a trial that enables: {tried:?}"));
        let offer = self.offer(id, version).await;
        schedule::enable(&self.ws, id, version, offer.hash, offer.targets, offer.account, Some(offer.flow_digest), Some(trial_id)).await
    }

    /// `version` enabled as its offer stands, as a Core where transforms
    /// ran would have before the platform closed or the runner went: due at
    /// once, never tried here.
    async fn granted(&self, id: &str, version: i64) {
        let offer = self.offer(id, version).await;
        let id = id.to_owned();
        self.ws.stored(move |store| store::enable(&*store.db.write()?, &id, &offer.authorization()).map(|_| ())).await.unwrap();
    }

    async fn widget(&self, id: &str) -> store::Widget {
        let id = id.to_owned();
        self.ws.stored(move |store| Ok(store::widget(&*store.db.read()?, &id)?.unwrap())).await.unwrap()
    }

    async fn snapshot(&self, id: &str) -> Option<store::Snapshot> {
        let id = id.to_owned();
        self.ws.stored(move |store| store::snapshot(&*store.db.read()?, &id)).await.unwrap()
    }

    async fn history(&self, id: &str) -> Vec<f64> {
        let id = id.to_owned();
        self.ws.stored(move |store| store::history(&*store.db.read()?, &id)).await.unwrap().iter().map(|point| point.value).collect()
    }

    async fn runs(&self, id: &str) -> Vec<store::Run> {
        let id = id.to_owned();
        self.ws.stored(move |store| store::runs(&*store.db.read()?, &id)).await.unwrap()
    }

    /// Pauses a widget in the database alone, without stopping its run: what
    /// the run guard finds.
    async fn pause_quietly(&self, id: &str) {
        let id = id.to_owned();
        self.ws.stored(move |store| store::pause(&*store.db.write()?, &id, Paused::User, None)).await.unwrap();
    }

    /// The run limits saved with `changes`, against the version now.
    async fn run_limits(&self, changes: Value) -> limits::RunLimits {
        let now = self.ws.stored(|store| limits::run_limits(&*store.db.read()?)).await.unwrap();
        let mut changes = changes.as_object().unwrap().clone();
        changes.insert("version".into(), json!(now.version));
        schedule::save_run_limits(&self.ws, changes).await.unwrap()
    }

    /// Holds Core at `at` (schedule.rs `Service::gap`).
    fn hold_at(&self, at: &'static str) -> (tokio::sync::oneshot::Receiver<()>, tokio::sync::oneshot::Sender<()>) {
        let (reached, there) = tokio::sync::oneshot::channel();
        let (go, wait) = tokio::sync::oneshot::channel();
        self.ws.widgets.gaps.lock().unwrap().insert(at, schedule::Gap { reached, go: wait });
        (there, go)
    }

    async fn tick(&self, now: DateTime<Utc>) -> Vec<store::Run> {
        schedule::tick(&self.ws, now, false).await.unwrap().started
    }

    async fn settle(&self, id: &str) {
        for _ in 0..1000 {
            if self.ws.widgets.going(id).is_none() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the run of {id} did not end");
    }

    /// A run of each due widget at `now`, to its end.
    async fn run(&self, now: DateTime<Utc>) -> Vec<store::Run> {
        let started = self.tick(now).await;
        for run in &started {
            self.settle(&run.widget_id).await;
        }
        started
    }

    /// Waits until `done` holds.
    async fn until(&self, what: &str, done: impl Fn() -> bool) {
        for _ in 0..500 {
            if done() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("{what} never happened");
    }
}

// ---- X1: a transform's own rules.

#[test]
fn x1_a_transform_is_checked_as_the_design_says() {
    spec::parse(&coded()).unwrap();
    spec::parse(&chained()).unwrap();
    // A value a step keeps that only the code takes is taken.
    let only_code = with(chained(), "/source/url", json!("https://prices.example.test/v3/coins/market_chart?days=7"));
    spec::parse(&only_code).unwrap();
    let most = with(coded(), "/transform/code", json!("x".repeat(32 << 10)));
    spec::parse(&most).unwrap();
    let sixteen: serde_json::Map<String, Value> = (0..16).map(|i| (format!("f{i}"), json!({"path": format!("/p{i}")}))).collect();
    spec::parse(&with(coded(), "/transform/fields", Value::Object(sixteen.clone()))).unwrap();
    let mut seventeen = sixteen;
    seventeen.insert("f16".into(), json!({"history": true}));
    let cases = [
        (with(coded(), "/transform/lang", json!("ts")), "transform"),
        (with(coded(), "/transform/code", json!("")), "transform"),
        (with(coded(), "/transform/code", json!("x".repeat((32 << 10) + 1))), "transform"),
        (with(coded(), "/transform/fields", json!({})), "transform"),
        (with(coded(), "/transform/fields", Value::Object(seventeen)), "transform"),
        (with(coded(), "/transform/fields/prices", json!({"path": "/prices", "history": true})), "transform"),
        (with(coded(), "/transform/fields/prices", json!({"history": false})), "transform"),
        (with(coded(), "/transform/fields/prices", json!({})), "transform"),
        (with(coded(), "/transform/fields/prices", json!({"path": "prices"})), "transform"),
        (with(coded(), "/transform/fields/prices", json!({"keep": "geo.lat"})), "transform"),
        (with(chained(), "/transform/fields/coin", json!({"keep": "coin.name"})), "transform"),
        (with(coded(), "/transform/fields/Prices", json!({"path": "/prices"})), "transform"),
        (with(coded(), "/transform/fields/prices", json!({"path": "/prices", "as": "array"})), "transform"),
        (with(coded(), "/transform/run", json!(true)), "transform"),
        (with(coded(), "/transform", json!({"code": "function transform() {}"})), "transform"),
        (with(coded(), "/display", json!({"metrics": [{"label": "Now", "path": "/prices/0/1"}]})), "transform"),
        (with(coded(), "/display", json!({"history": {"path": "/prices/0/1", "label": "Price"}})), "transform"),
        (with(with(coded(), "/spec", json!(1)), "/display", json!({"metrics": [{"label": "Now", "path": "/x"}]})), "spec_invalid"),
        (with(with(coded(), "/source", json!({"type": "quota", "show": ["claude"]})), "/display", json!({"quota": "weekLeft"})), "source"),
        (with(only_code.clone(), "/transform/fields", json!({"prices": {"path": "/prices"}})), "unused_step"),
    ];
    for (value, expected) in cases {
        assert_eq!(refusal(&value), expected, "{value}");
    }
    // Without a transform, display is as it always was.
    assert_eq!(refusal(&with(plain(), "/display", json!({}))), "display");
}

// ---- X8: the code is part of what the user authorizes.

#[tokio::test(flavor = "multi_thread")]
async fn x8_a_byte_of_code_changed_is_another_version_offer_and_flow_digest() {
    let lab = closed().await;
    let id = lab.draft(coded()).await;
    let changed = lab.redraft(&id, with(coded(), "/transform/code", json!(PRICE_CODE.replacen("1000", "1001", 1)))).await;
    let (one, two) = (lab.offer(&id, 1).await, lab.offer(&id, changed).await);
    let sha = format!("{:x}", <sha2::Sha256 as sha2::Digest>::digest(PRICE_CODE.as_bytes()));
    assert_eq!(one.transform, Some(json!({"sha256": sha, "bytes": PRICE_CODE.len(), "fields": ["prices"], "code": PRICE_CODE})));
    assert_ne!(one.hash, two.hash);
    assert_ne!(sha_of(&one), sha_of(&two));
    assert_ne!(one.flow_digest, two.flow_digest);
    assert_eq!((one.targets.clone(), one.account.clone()), (two.targets.clone(), two.account.clone()), "the same reads");
    // The flow digest names the code by its digest, size and fields.
    let digest = |transform: Value| store::digest(&json!({"targets": one.targets, "account": one.account, "steps": one.steps,
        "transform": transform}));
    assert_eq!(one.flow_digest, digest(json!({"lang": "js", "sha256": sha, "bytes": PRICE_CODE.len(), "fields": {"prices": {"path": "/prices"}}})));
    // A version with no code digests none, as it did before code could run.
    let plain_id = lab.draft(plain()).await;
    let plain_offer = lab.offer(&plain_id, 1).await;
    assert_eq!(plain_offer.transform, None);
    assert_eq!(plain_offer.flow_digest, store::digest(&json!({"targets": plain_offer.targets, "account": plain_offer.account,
        "steps": plain_offer.steps, "transform": null})));
    // A key set again is another offer of the same code.
    lab.set_key("prices-demo-key-two");
    let again = lab.offer(&id, 1).await;
    assert_eq!((again.hash.clone(), sha_of(&again)), (one.hash.clone(), sha_of(&one)));
    assert_ne!(again.flow_digest, one.flow_digest);
}

// ---- X10: what the list and an Agent read of transforms.

#[tokio::test(flavor = "multi_thread")]
async fn x10_capabilities_say_why_no_transform_runs_in_the_order_the_design_gives() {
    let lab = closed().await;
    let app = server::router(lab.ws.clone(), lab.ws.data_dir.join("assets"));
    agent(&lab.ws, "agent-x10").await;
    let transforms = || async {
        let (status, listed) = call(&app, "GET", "/api/widgets", None).await;
        assert_eq!(status, StatusCode::OK);
        let read = lab.ws.collaboration_call(Some("agent-x10"), tools::GET, json!({})).await.unwrap();
        assert_eq!(read["capabilities"], listed["capabilities"]);
        assert_eq!(listed["capabilities"]["specs"], json!([1, 2, 3]));
        listed["capabilities"]["transforms"].as_str().unwrap().to_owned()
    };
    // Closed, the runner is not even checked; a switch off says nothing more.
    assert_eq!(transforms().await, "unsupported");
    lab.run_limits(json!({"transforms": "off"})).await;
    assert_eq!(transforms().await, "unsupported");
    assert_eq!(lab.fake.checks.load(Ordering::SeqCst), 0, "a platform not open reads no runner");
    lab.ws.widgets.set_platform(true);
    assert_eq!(transforms().await, "off");
    lab.run_limits(json!({"transforms": "on"})).await;
    *lab.fake.ready.lock().unwrap() = Err(Failure::Missing("not there".into()));
    assert_eq!(transforms().await, "missing");
    *lab.fake.ready.lock().unwrap() = Err(Failure::Launch("cannot be read".into()));
    assert_eq!(transforms().await, "missing");
    *lab.fake.ready.lock().unwrap() = Err(Failure::Untrusted("other bytes".into()));
    assert_eq!(transforms().await, "untrusted");
    *lab.fake.ready.lock().unwrap() = Ok(());
    assert_eq!(transforms().await, "ready");
    assert_eq!(lab.fake.launched(), 0, "reading the capability starts nothing");
    // Closed again (a build that opens none, or a rollback): unsupported
    // whatever the switch, and the runner is read no more.
    let checks = lab.fake.checks.load(Ordering::SeqCst);
    lab.ws.widgets.set_platform(false);
    assert_eq!(transforms().await, "unsupported");
    lab.run_limits(json!({"transforms": "off"})).await;
    assert_eq!(transforms().await, "unsupported");
    assert_eq!(lab.fake.checks.load(Ordering::SeqCst), checks, "a platform closed again reads no runner");
}

/// The platform as this Core was built (runner.rs `TRANSFORM_PLATFORMS`,
/// PR 2-5): open on Linux x86_64, where the capability goes on to the
/// user's switch and the runner, and closed on every other platform, where
/// it reads neither.
#[tokio::test(flavor = "multi_thread")]
async fn x10_a_core_as_built_runs_transforms_on_linux_x86_64_alone() {
    let lab = lab_of(None, None).await;
    let linux = cfg!(all(target_os = "linux", target_arch = "x86_64"));
    let read = schedule::capability(&lab.ws).await;
    assert_eq!((read, lab.fake.checks.load(Ordering::SeqCst)),
        if linux { (transform::Capability::Ready, 1) } else { (transform::Capability::Unsupported, 0) });
    lab.run_limits(json!({"transforms": "off"})).await;
    assert_eq!(schedule::capability(&lab.ws).await, if linux { transform::Capability::Off } else { transform::Capability::Unsupported });
    assert_eq!((lab.fake.checks.load(Ordering::SeqCst), lab.fake.launched()), (u64::from(linux), 0), "the switch off reads no runner");
    record("x10_as_built", json!({"os": std::env::consts::OS, "arch": std::env::consts::ARCH, "open": linux}));
}

// ---- X9: no platform open, or the switch off: nothing is sent or started.

#[tokio::test(flavor = "multi_thread")]
async fn x9_where_no_platform_is_open_code_is_drafted_and_shown_but_never_tried_run_or_resumed() {
    let lab = closed().await;
    let app = server::router(lab.ws.clone(), lab.ws.data_dir.join("assets"));
    let id = lab.draft(coded()).await;
    // Drafted and shown with its code, whole.
    let (status, shown) = call(&app, "GET", &format!("/api/widgets/{id}/versions/1"), None).await;
    assert_eq!((status, shown["offer"]["transform"]["code"].clone()), (StatusCode::OK, json!(PRICE_CODE)));
    let offer = lab.offer(&id, 1).await;
    // Tried, with its code confirmed or not: refused before anything is sent or started.
    for body in [scope(&offer, Some(&sha_of(&offer))), scope(&offer, None)] {
        let (status, refused) = call(&app, "POST", &format!("/api/widgets/{id}/versions/1/trial"), Some(body)).await;
        assert_eq!((status, refused["error"].clone()), (StatusCode::CONFLICT, json!("transforms_off")), "{refused}");
    }
    // Enabled: refused before a trial's ID is even looked at.
    let (status, refused) = call(&app, "POST", &format!("/api/widgets/{id}/enable"), Some(json!({"version": 1, "hash": offer.hash,
        "targets": offer.targets, "account": offer.account, "flowDigest": offer.flow_digest, "trialId": "t-made-up"}))).await;
    assert_eq!((status, refused["error"].clone()), (StatusCode::CONFLICT, json!("transforms_off")));
    // Enabled where transforms ran: its first run pauses it, sending nothing; a chain beside it goes on.
    let other = lab.draft(plain()).await;
    lab.enable(&other, 1).await.unwrap();
    lab.granted(&id, 1).await;
    let sent = lab.requests();
    let now = Utc::now();
    assert_eq!(lab.run(now).await.len(), 2);
    let widget = lab.widget(&id).await;
    assert_eq!((widget.state, widget.paused, widget.last_error.as_deref()), (State::Paused, Some(Paused::Failing), Some("transforms_off")));
    assert_eq!(lab.runs(&id).await[0].reason.as_deref(), Some("transforms_off"));
    assert_eq!(lab.requests(), sent + 1, "the chain's read alone");
    assert!(lab.snapshot(&other).await.is_some());
    assert!(lab.snapshot(&id).await.is_none());
    // Resumed or refreshed: refused, or nothing to refresh.
    let (status, refused) = call(&app, "POST", &format!("/api/widgets/{id}/resume"), None).await;
    assert_eq!((status, refused["error"].clone()), (StatusCode::CONFLICT, json!("transforms_off")));
    assert_eq!(code(&schedule::refresh_now(&lab.ws, &id).await.unwrap_err()), "not_active");
    // The chain's next slot reads; the paused one never starts.
    assert_eq!(lab.run(now + Span::minutes(15)).await.len(), 1);
    assert_eq!(lab.requests(), sent + 2);
    assert_eq!(lab.widget(&other).await.state, State::Active);
    assert_eq!((lab.fake.launched(), lab.fake.checks.load(Ordering::SeqCst)), (0, 0), "no runner started or checked");
    record("x9_closed", json!({"requestsOfCode": lab.requests() - sent - 2, "launched": lab.fake.launched(),
        "checked": lab.fake.checks.load(Ordering::SeqCst), "chainReads": 2}));
}

#[tokio::test(flavor = "multi_thread")]
async fn x9_transforms_turned_off_pause_each_widget_with_code_at_once_stop_its_run_and_resume_none() {
    let lab = open().await;
    lab.fake.answer([Ok(output(1.0))]);
    let id = lab.draft(coded()).await;
    lab.enable(&id, 1).await.unwrap();
    let other = lab.draft(plain()).await;
    lab.enable(&other, 1).await.unwrap();
    assert_eq!(lab.fake.launched(), 1, "its trial");
    // Its run's transform is under way when the user turns transforms off.
    let go = lab.fake.hold_next();
    lab.fake.answer([Ok(output(2.0))]);
    let now = Utc::now();
    assert_eq!(lab.tick(now).await.len(), 2);
    lab.until("the run's transform started", || lab.fake.launched() == 2).await;
    let saved = lab.run_limits(json!({"transforms": "off"})).await;
    assert!(!saved.transforms_on());
    lab.settle(&id).await;
    lab.settle(&other).await;
    lab.until("the transform under way was stopped", || lab.fake.dropped.load(Ordering::SeqCst) == 1).await;
    drop(go);
    lab.fake.answers.lock().unwrap().clear();
    let widget = lab.widget(&id).await;
    assert_eq!((widget.state, widget.paused, widget.last_error.as_deref()), (State::Paused, Some(Paused::Failing), Some("transforms_off")));
    assert!(lab.snapshot(&id).await.is_none(), "and wrote nothing");
    assert_eq!(lab.runs(&id).await[0].status, RunStatus::Cancelled);
    assert_eq!(lab.widget(&other).await.state, State::Active, "the chain goes on");
    assert!(lab.snapshot(&other).await.is_some());
    // Off: no trial, enable or resume.
    let refused = lab.try_now(&id, 1).await.unwrap_err();
    assert_eq!(code(&refused), "transforms_off");
    assert_eq!(code(&schedule::resume(&lab.ws, &id).await.unwrap_err()), "transforms_off");
    // On again resumes nothing by itself; the user resumes it, and it runs.
    lab.run_limits(json!({"transforms": "on"})).await;
    assert_eq!(lab.widget(&id).await.state, State::Paused);
    assert!(lab.run(now + Span::minutes(15)).await.iter().all(|run| run.widget_id == other));
    assert!(schedule::resume(&lab.ws, &id).await.unwrap());
    lab.fake.answer([Ok(output(3.0))]);
    lab.run(Utc::now()).await;
    assert_eq!((lab.widget(&id).await.state, lab.history(&id).await), (State::Active, vec![3.0]));
    assert_eq!(lab.fake.launched(), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn x9_a_refresh_where_none_may_run_sends_nothing_starts_nothing_and_pauses_it() {
    let lab = closed().await;
    let id = lab.draft(coded()).await;
    lab.granted(&id, 1).await;
    schedule::refresh_now(&lab.ws, &id).await.unwrap();
    lab.settle(&id).await;
    let widget = lab.widget(&id).await;
    assert_eq!((widget.state, widget.paused, widget.last_error.as_deref()), (State::Paused, Some(Paused::Failing), Some("transforms_off")));
    assert_eq!((lab.requests(), lab.fake.launched(), lab.fake.checks.load(Ordering::SeqCst)), (0, 0, 0));
    record("x9_refresh_closed", json!({"requests": lab.requests(), "launched": lab.fake.launched()}));
}

#[tokio::test(flavor = "multi_thread")]
async fn x9_transforms_turned_off_while_a_trial_reads_start_no_runner_for_it() {
    let lab = open().await;
    let id = lab.draft(coded()).await;
    let offer = lab.offer(&id, 1).await;
    let (there, go) = lab.hold_at("transform");
    let (ws, wid, body) = (lab.ws.clone(), id.clone(), scope(&offer, Some(&sha_of(&offer))));
    let trial = tokio::spawn(async move { schedule::trial(&ws, &wid, 1, Some(body)).await });
    there.await.unwrap();
    lab.run_limits(json!({"transforms": "off"})).await;
    go.send(()).unwrap();
    let tried = trial.await.unwrap().unwrap();
    assert_eq!((tried.error.as_deref(), tried.trial_id.as_deref(), tried.snapshot.as_ref()), (Some("transforms_off"), None, None), "{tried:?}");
    assert_eq!((lab.requests(), lab.fake.launched()), (1, 0), "its read alone");
    record("x9_off_during_trial", json!({"requests": lab.requests(), "launched": lab.fake.launched(), "error": tried.error}));
}

// ---- Widgets with no code, whatever the state of transforms (design r2 §4.10, §6).

/// A spec 1 widget on the same host, a definition from before spec 2: a
/// request of its own (another query than `plain`'s), so that neither
/// shares the other's read.
fn plain_one() -> Value {
    json!({"spec": 1, "title": "Coin now, spec 1", "intervalMinutes": 15, "size": "small",
        "source": {"type": "http", "url": "https://prices.example.test/v3/simple/price?ids=coin&vs=eur", "headers": {},
            "secretHeaders": {"x-api-key": "prices-key"}},
        "display": {"metrics": [{"label": "Now", "path": "/coin/usd", "unit": "$"}]}})
}

/// The runner as a state's check finds it.
#[derive(Clone, Copy, Debug)]
enum Found {
    Ready,
    Missing,
    Untrusted,
}

/// Each state a Core can be in for transforms: its platform closed or open,
/// the user's switch, the runner, and what the list says of it. In each a
/// spec 1 widget and a spec 2 widget with no code are tried, enabled, run,
/// refreshed, paused and resumed as ever, reading their source and starting
/// no runner; a version with code beside them runs only where the list says
/// `ready`, and elsewhere pauses at its first run with the state's code.
#[tokio::test(flavor = "multi_thread")]
async fn widgets_without_code_run_alike_whether_the_platform_is_open_or_closed_the_switch_on_or_off() {
    let states = [
        (false, "on", Found::Ready, "unsupported", Some("transforms_off")),
        (false, "off", Found::Ready, "unsupported", Some("transforms_off")),
        (true, "off", Found::Ready, "off", Some("transforms_off")),
        (true, "on", Found::Missing, "missing", Some("runner_missing")),
        (true, "on", Found::Untrusted, "untrusted", Some("runner_untrusted")),
        (true, "on", Found::Ready, "ready", None),
    ];
    let mut seen = Vec::new();
    for (open, switch, found, listed_as, paused_as) in states {
        let state = format!("open {open}, switch {switch}, runner {found:?}");
        let lab = lab_with(open, None).await;
        let app = server::router(lab.ws.clone(), lab.ws.data_dir.join("assets"));
        lab.run_limits(json!({"transforms": switch})).await;
        *lab.fake.ready.lock().unwrap() = match found {
            Found::Ready => Ok(()),
            Found::Missing => Err(Failure::Missing("not there".into())),
            Found::Untrusted => Err(Failure::Untrusted("other bytes".into())),
        };
        let (_, listed) = call(&app, "GET", "/api/widgets", None).await;
        assert_eq!(listed["capabilities"], json!({"specs": [1, 2, 3], "transforms": listed_as}), "{state}");
        // Spec 2 with no code: tried, and enabled with its trial's ID.
        let two = lab.draft(plain()).await;
        let tried = lab.try_now(&two, 1).await.unwrap();
        assert!(tried.ok && tried.error.is_none() && tried.trial_id.is_some(), "{state}: {tried:?}");
        lab.enable(&two, 1).await.unwrap();
        // Spec 1: tried without a body, as an older page does, and enabled with its four fields.
        let one = lab.draft(plain_one()).await;
        let tried = schedule::trial(&lab.ws, &one, 1, None).await.unwrap();
        assert!(tried.ok && tried.error.is_none(), "{state}: {tried:?}");
        let offer = lab.offer(&one, 1).await;
        schedule::enable(&lab.ws, &one, 1, offer.hash, offer.targets, offer.account, None, None).await.unwrap();
        // A version with code beside them, enabled as a Core where it ran would have.
        let coded_id = lab.draft(coded()).await;
        lab.granted(&coded_id, 1).await;
        lab.fake.answer([Ok(output(1.0))]);
        let (sent, launched) = (lab.requests(), lab.fake.launched());
        let now = Utc::now();
        assert_eq!(lab.run(now).await.len(), 3, "{state}");
        for id in [&two, &one] {
            let widget = lab.widget(id).await;
            assert_eq!((widget.state, widget.last_error.as_deref()), (State::Active, None), "{state}");
            assert!(lab.snapshot(id).await.is_some(), "{state}");
        }
        let coded_widget = lab.widget(&coded_id).await;
        match paused_as {
            Some(code) => {
                assert_eq!((coded_widget.state, coded_widget.paused, coded_widget.last_error.as_deref()),
                    (State::Paused, Some(Paused::Failing), Some(code)), "{state}");
                assert!(lab.snapshot(&coded_id).await.is_none(), "{state}");
            }
            None => {
                assert_eq!((coded_widget.state, lab.history(&coded_id).await), (State::Active, vec![1.0]), "{state}");
            }
        }
        let runs_code = paused_as.is_none();
        assert_eq!(lab.requests() - sent, 2 + usize::from(runs_code), "{state}: one read each, the code's only where it runs");
        assert_eq!(lab.fake.launched() - launched, usize::from(runs_code), "{state}: a runner only for the code that runs");
        // Refreshed, paused and resumed by the user, as ever.
        for id in [&two, &one] {
            let before = lab.requests();
            schedule::refresh_now(&lab.ws, id).await.unwrap();
            lab.settle(id).await;
            assert_eq!(lab.requests(), before + 1, "{state}");
            assert!(schedule::pause(&lab.ws, id).await.unwrap(), "{state}");
            assert!(schedule::resume(&lab.ws, id).await.unwrap(), "{state}");
            let widget = lab.widget(id).await;
            assert_eq!((widget.state, widget.last_error.as_deref()), (State::Active, None), "{state}");
        }
        assert_eq!(lab.fake.launched() - launched, usize::from(runs_code), "{state}: no runner for a widget with no code");
        seen.push(json!({"open": open, "switch": switch, "runner": format!("{found:?}"), "listed": listed_as,
            "codeReads": usize::from(runs_code), "plainReads": 4, "launched": lab.fake.launched() - launched}));
    }
    record("plain_in_every_state", json!({"states": seen}));
}

/// Writes `text` as the run limits saved, as a damaged file or another
/// Core would have.
async fn store_run_limits(lab: &Lab, text: &str) {
    let text = text.to_owned();
    lab.ws.stored(move |store| Ok(store.db.write()?.execute(
        "INSERT INTO workspace_meta(key,value) VALUES('widgets.runLimits', ?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [text])?)).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn run_limits_core_cannot_read_pause_code_alone_and_resume_none_when_saved_again() {
    let lab = open().await;
    let app = server::router(lab.ws.clone(), lab.ws.data_dir.join("assets"));
    lab.fake.answer([Ok(output(1.0))]);
    let coded_id = lab.draft(coded()).await;
    lab.enable(&coded_id, 1).await.unwrap();
    let two = lab.draft(plain()).await;
    lab.enable(&two, 1).await.unwrap();
    let one = lab.draft(plain_one()).await;
    schedule::trial(&lab.ws, &one, 1, None).await.unwrap();
    let offer = lab.offer(&one, 1).await;
    schedule::enable(&lab.ws, &one, 1, offer.hash, offer.targets, offer.account, None, None).await.unwrap();
    assert_eq!(lab.fake.launched(), 1, "its trial");
    // Saved with the switch on, then damaged: a value out of its range, the switch still saying on.
    lab.run_limits(json!({"transforms": "on"})).await;
    store_run_limits(&lab, r#"{"version":1,"maxSteps":99,"runTimeoutSeconds":45,"maxRunKiB":2048,"transforms":"on"}"#).await;
    let (_, listed) = call(&app, "GET", "/api/widgets", None).await;
    assert_eq!(listed["capabilities"]["transforms"], json!("off"));
    // Its next run reads nothing and starts no runner: it pauses as failing, keeping what it had. The widgets with no
    // code read as ever.
    let (sent, launched) = (lab.requests(), lab.fake.launched());
    let now = Utc::now();
    assert_eq!(lab.run(now).await.len(), 3);
    let widget = lab.widget(&coded_id).await;
    assert_eq!((widget.state, widget.paused, widget.last_error.as_deref()), (State::Paused, Some(Paused::Failing), Some("transforms_off")));
    for id in [&two, &one] {
        let widget = lab.widget(id).await;
        assert_eq!((widget.state, widget.last_error.as_deref()), (State::Active, None));
        assert!(lab.snapshot(id).await.is_some());
    }
    assert_eq!((lab.requests() - sent, lab.fake.launched() - launched), (2, 0), "the plain widgets' reads alone, no runner");
    let refused = lab.try_now(&coded_id, 1).await.unwrap_err();
    assert_eq!(code(&refused), "transforms_off");
    assert_eq!(code(&schedule::resume(&lab.ws, &coded_id).await.unwrap_err()), "transforms_off");
    // A save that names no switch makes them valid again with it off.
    let saved = lab.run_limits(json!({"maxSteps": 2})).await;
    assert_eq!((saved.version, saved.max_steps, saved.transforms_on()), (2, 2, false));
    let (_, listed) = call(&app, "GET", "/api/widgets", None).await;
    assert_eq!(listed["capabilities"]["transforms"], json!("off"));
    // On again: code may run, but the widget paused meanwhile stays paused until the user resumes it.
    lab.run_limits(json!({"transforms": "on"})).await;
    let (_, listed) = call(&app, "GET", "/api/widgets", None).await;
    assert_eq!(listed["capabilities"]["transforms"], json!("ready"));
    assert_eq!(lab.widget(&coded_id).await.state, State::Paused);
    assert!(lab.run(now + Span::minutes(15)).await.iter().all(|run| run.widget_id != coded_id));
    assert_eq!(lab.fake.launched(), launched);
    assert!(schedule::resume(&lab.ws, &coded_id).await.unwrap());
    lab.fake.answer([Ok(output(2.0))]);
    lab.run(Utc::now()).await;
    assert_eq!((lab.widget(&coded_id).await.state, lab.history(&coded_id).await), (State::Active, vec![2.0]));
    assert_eq!(lab.fake.launched(), launched + 1);
    record("run_limits_unreadable", json!({"pausedAs": "transforms_off", "plainReads": 2, "launchedWhileUnreadable": 0,
        "resumedBySave": false, "launchedAfterResume": 1}));
}

// ---- T9–T12: a trial runs code once, as the user confirmed it.

#[tokio::test(flavor = "multi_thread")]
async fn t9_t11_a_trial_runs_no_code_the_page_did_not_confirm_and_sends_nothing() {
    let lab = open().await;
    let app = server::router(lab.ws.clone(), lab.ws.data_dir.join("assets"));
    let id = lab.draft(coded()).await;
    let offer = lab.offer(&id, 1).await;
    let trial = format!("/api/widgets/{id}/versions/1/trial");
    // T9: no runCode.
    let (status, refused) = call(&app, "POST", &trial, Some(scope(&offer, None))).await;
    assert_eq!((status, refused["error"].clone()), (StatusCode::CONFLICT, json!("code_not_confirmed")));
    let mut asked = scope(&offer, None);
    asked.as_object_mut().unwrap().remove("runCode");
    let (_, refused) = call(&app, "POST", &trial, Some(asked)).await;
    assert_eq!(refused["error"], json!("code_not_confirmed"));
    // T11: another code's digest, with the offer now.
    let (status, refused) = call(&app, "POST", &trial, Some(scope(&offer, Some(&"0".repeat(64))))).await;
    assert_eq!((status, refused["error"].clone(), refused["offer"]["transform"]["sha256"].clone()),
        (StatusCode::CONFLICT, json!("offer_changed"), json!(sha_of(&offer))));
    let (_, refused) = call(&app, "POST", &trial, Some(with(scope(&offer, None), "/runCode", json!({"sha256": sha_of(&offer), "all": true})))).await;
    assert_eq!(refused["error"], json!("invalid_input"));
    // The code changed since the page read it: the page's offer is another.
    let changed = lab.redraft(&id, with(coded(), "/transform/code", json!(format!("{PRICE_CODE}\n")))).await;
    let (_, refused) = call(&app, "POST", &format!("/api/widgets/{id}/versions/{changed}/trial"), Some(scope(&offer, Some(&sha_of(&offer))))).await;
    assert_eq!(refused["error"], json!("offer_changed"));
    // Checked before code is confirmed: transforms that cannot run refuse first (design r2 §5.2, 4 before 5).
    *lab.fake.ready.lock().unwrap() = Err(Failure::Untrusted("other bytes".into()));
    let (_, refused) = call(&app, "POST", &trial, Some(scope(&offer, None))).await;
    assert_eq!(refused["error"], json!("runner_untrusted"));
    *lab.fake.ready.lock().unwrap() = Err(Failure::Missing("not there".into()));
    let (status, refused) = call(&app, "POST", &trial, Some(scope(&offer, Some(&sha_of(&offer))))).await;
    assert_eq!((status, refused["error"].clone()), (StatusCode::CONFLICT, json!("runner_missing")));
    // A page that names no offer is older still.
    let (_, refused) = call(&app, "POST", &trial, Some(json!({}))).await;
    assert_eq!(refused["error"], json!("needs_newer_page"));
    // A version with no code confirms none.
    let other = lab.draft(plain()).await;
    let plain_offer = lab.offer(&other, 1).await;
    let (_, refused) = call(&app, "POST", &format!("/api/widgets/{other}/versions/1/trial"), Some(scope(&plain_offer, Some(&sha_of(&offer))))).await;
    assert_eq!(refused["error"], json!("offer_changed"));
    assert_eq!((lab.requests(), lab.fake.launched()), (0, 0), "nothing sent, nothing started");
}

#[tokio::test(flavor = "multi_thread")]
async fn t10_a_confirmed_trial_reads_once_and_starts_one_runner_and_a_second_at_once_is_refused() {
    let lab = open().await;
    let id = lab.draft(coded()).await;
    let offer = lab.offer(&id, 1).await;
    lab.fake.answer([Ok(output(-1.8))]);
    let go = lab.fake.hold_next();
    let (ws, wid, body) = (lab.ws.clone(), id.clone(), scope(&offer, Some(&sha_of(&offer))));
    let first = tokio::spawn(async move { schedule::trial(&ws, &wid, 1, Some(body)).await });
    lab.until("the trial's transform started", || lab.fake.launched() == 1).await;
    let refused = schedule::trial(&lab.ws, &id, 1, Some(scope(&offer, Some(&sha_of(&offer))))).await.unwrap_err();
    assert_eq!(code(&refused), "trial_running");
    go.send(()).unwrap();
    let tried = first.await.unwrap().unwrap();
    assert!(tried.ok && tried.error.is_none() && !tried.stale, "{tried:?}");
    assert!(tried.trial_id.is_some());
    assert_eq!(tried.output.as_ref().unwrap()["metrics"][0]["value"], json!(-1.8));
    let shown = tried.snapshot.as_ref().unwrap();
    assert_eq!(shown["elements"]["m"]["props"]["items"][0], json!({"label": "24 h", "value": -1.8, "unit": "%"}));
    assert_eq!(shown["elements"]["c"]["props"]["series"][0]["points"], json!([["12-24T10", 43120.0]]));
    assert_eq!((lab.requests(), lab.fake.launched()), (1, 1), "one request, one runner");
    record("t10", json!({"requests": lab.requests(), "launched": lab.fake.launched(), "secondTrial": "trial_running"}));
    // The runner was given the code and the limits the user set.
    let request = lab.fake.requests.lock().unwrap()[0].clone();
    assert_eq!((request.code.as_str(), request.limits), (PRICE_CODE, limits::RunLimits::default().transform()));
    // Kept nowhere: no snapshot, history or run.
    assert!(lab.snapshot(&id).await.is_none());
    assert!(lab.runs(&id).await.is_empty());
    // Its ID enables this version once.
    let trial_id = tried.trial_id.unwrap();
    let grant = schedule::enable(&lab.ws, &id, 1, offer.hash.clone(), offer.targets.clone(), offer.account.clone(),
        Some(offer.flow_digest.clone()), Some(trial_id.clone())).await.unwrap();
    assert_eq!(grant.version, 1);
    let again = schedule::enable(&lab.ws, &id, 1, offer.hash.clone(), offer.targets.clone(), offer.account.clone(),
        Some(offer.flow_digest.clone()), Some(trial_id)).await.unwrap_err();
    assert_eq!(code(&again), "trial_used");
}

#[tokio::test(flavor = "multi_thread")]
async fn t12_a_key_set_again_while_the_trials_request_is_under_way_starts_no_runner_and_gives_no_id() {
    let lab = open().await;
    lab.reply(CHART, Reply::Slow(prices(168, HOUR), 400));
    let id = lab.draft(coded()).await;
    let offer = lab.offer(&id, 1).await;
    let (ws, wid, body) = (lab.ws.clone(), id.clone(), scope(&offer, Some(&sha_of(&offer))));
    let trial = tokio::spawn(async move { schedule::trial(&ws, &wid, 1, Some(body)).await });
    lab.until("the request was sent", || lab.requests() == 1).await;
    lab.set_key("prices-demo-key-two");
    let tried = trial.await.unwrap().unwrap();
    assert!(tried.stale && tried.trial_id.is_none(), "{tried:?}");
    assert_eq!(tried.error.as_deref(), Some("offer_changed"));
    assert!(tried.snapshot.is_none() && tried.output.is_none());
    assert_eq!((lab.requests(), lab.fake.launched()), (1, 0), "no runner started");
    record("t12", json!({"requests": lab.requests(), "launched": lab.fake.launched(), "stale": tried.stale}));
}

#[tokio::test(flavor = "multi_thread")]
async fn t12_a_key_set_again_while_the_trials_code_runs_gives_its_late_output_no_id() {
    let lab = open().await;
    let id = lab.draft(coded()).await;
    let offer = lab.offer(&id, 1).await;
    lab.fake.answer([Ok(output(1.0))]);
    let go = lab.fake.hold_next();
    let (ws, wid, body) = (lab.ws.clone(), id.clone(), scope(&offer, Some(&sha_of(&offer))));
    let trial = tokio::spawn(async move { schedule::trial(&ws, &wid, 1, Some(body)).await });
    lab.until("the trial's transform started", || lab.fake.launched() == 1).await;
    lab.set_key("prices-demo-key-two");
    go.send(()).unwrap();
    let tried = trial.await.unwrap().unwrap();
    assert!(tried.stale && tried.trial_id.is_none(), "{tried:?}");
    record("t12_late", json!({"requests": lab.requests(), "launched": lab.fake.launched(), "stale": tried.stale}));
}

#[tokio::test(flavor = "multi_thread")]
async fn x7_a_key_set_again_while_a_runs_code_runs_writes_none_of_its_late_output() {
    let lab = open().await;
    let id = lab.draft(coded()).await;
    lab.fake.answer([Ok(output(0.0))]);
    lab.enable(&id, 1).await.unwrap();
    let go = lab.fake.hold_next();
    lab.fake.answer([Ok(output(7.0))]);
    assert_eq!(lab.tick(Utc::now()).await.len(), 1);
    lab.until("its transform started", || lab.fake.launched() == 2).await;
    lab.set_key("prices-demo-key-two");
    go.send(()).unwrap();
    lab.settle(&id).await;
    assert!(lab.snapshot(&id).await.is_none() && lab.history(&id).await.is_empty(), "its late output is not written");
    let run = &lab.runs(&id).await[0];
    let widget = lab.widget(&id).await;
    assert_eq!((run.status, run.reason.as_deref(), widget.state, widget.paused), (RunStatus::Failed, Some("secret_changed"), State::Paused,
        Some(Paused::Auth)));
    record("x7_late", json!({"launched": lab.fake.launched(), "run": format!("{:?}", run.status), "reason": run.reason, "state": format!("{:?}", lab.widget(&id).await.state)}));
}

// ---- X2: the input is the fields named, and nothing else.

#[tokio::test(flavor = "multi_thread")]
async fn x2_the_runner_is_given_the_declared_fields_alone_with_an_echoed_key_redacted() {
    let lab = open().await;
    lab.set_key(CANARY);
    lab.reply(CHART, Reply::Ok(json!({"prices": [[T0, 1.5], [T0 + HOUR, 2.5]], "echo": CANARY, "other": {"url": "x"}})));
    let echoing = with(coded(), "/transform/fields/echo", json!({"path": "/echo"}));
    let echoing = with(echoing, "/transform/fields/gone", json!({"path": "/nothing/here"}));
    let id = lab.draft(echoing).await;
    let beside = lab.draft(plain()).await;
    lab.fake.answer([Ok(output(1.0))]);
    let tried = lab.try_now(&id, 1).await.unwrap();
    assert!(tried.trial_id.is_some(), "{tried:?}");
    let request = lab.fake.requests.lock().unwrap()[0].clone();
    let input: Value = serde_json::from_str(&request.input).unwrap();
    assert_eq!(input, json!({"echo": "[redacted]", "gone": null, "prices": [[T0, 1.5], [T0 + HOUR, 2.5]]}));
    assert_eq!(request.input, store::canonical(&input), "canonical JSON");
    let offer = lab.offer(&id, 1).await;
    for never in [CANARY, PRICES, "x-api-key", "prices-key", offer.account.as_str(), "Coin now", &beside, "market_chart", "\"other\""] {
        assert!(!request.input.contains(never), "{never} in {}", request.input);
    }
    // A chain gives the code its kept value and the grant's history.
    let chain = lab.draft(chained()).await;
    lab.fake.answer([Ok(output(2.0))]);
    let tried = lab.try_now(&chain, 1).await.unwrap();
    assert!(tried.trial_id.is_some(), "{tried:?}");
    let input: Value = serde_json::from_str(&lab.fake.requests.lock().unwrap()[1].input).unwrap();
    assert_eq!(input, json!({"coin": "coin-one", "past": [], "prices": prices(4, HOUR)["prices"]}));
}

// ---- X3: what the code returns is checked, and shown as a mapping is.

#[test]
fn x3_an_output_outside_the_contract_is_refused_and_a_good_one_shows_as_a_mapping_would() {
    let none = Redactor::of([]);
    let most = 256 << 10;
    let shown = |output: Value| transform::shown(&output.to_string(), None, &none, most);
    let good = json!({"metrics": [{"label": "Now", "value": 6.54, "unit": "°C", "decimals": 1}],
        "line": {"label": "price", "unit": "$", "points": [[1, 3.0], [2, 4.0]]}, "point": 6.54});
    let long = "x".repeat(41);
    let points: Vec<Value> = (0..501).map(|i| json!([i, 1.0])).collect();
    for bad in [
        json!([1]),
        json!({"metrics": []}),
        json!({"metrics": (0..7).map(|_| json!({"label": "a", "value": 1})).collect::<Vec<_>>()}),
        with(good.clone(), "/link", json!("https://example.test")),
        with(good.clone(), "/metrics/0/detail", json!("more")),
        with(good.clone(), "/metrics/0/label", json!(long)),
        with(good.clone(), "/metrics/0/label", json!("")),
        with(good.clone(), "/metrics/0/label", json!("a\u{7}b")),
        with(good.clone(), "/metrics/0/value", json!(long)),
        with(good.clone(), "/metrics/0/value", json!("")),
        with(good.clone(), "/metrics/0/value", Value::Null),
        with(good.clone(), "/metrics/0/value", json!(true)),
        with(good.clone(), "/metrics/0/unit", json!("u".repeat(17))),
        with(good.clone(), "/metrics/0/decimals", json!(7)),
        with(good.clone(), "/metrics/0/decimals", json!(1.5)),
        with(good.clone(), "/line/points", Value::Array(points)),
        with(good.clone(), "/line/points", json!([])),
        with(good.clone(), "/line/points/0", json!([1, 2, 3])),
        with(good.clone(), "/line/points/0", json!(["x".repeat(65), 1.0])),
        with(good.clone(), "/line/points/0", json!([1, "2"])),
        with(good.clone(), "/line/points/0", json!([null, 2])),
        with(good.clone(), "/line/x", json!("time")),
        with(good.clone(), "/point", Value::Null),
        with(good.clone(), "/point", json!("1")),
    ] {
        assert!(matches!(shown(bad.clone()), Err(Failed::Output(_))), "{bad}");
    }
    assert!(matches!(transform::shown("1e999", None, &none, most), Err(Failed::Output(_))), "not finite");
    assert!(matches!(transform::shown("{\"metrics\": [", None, &none, most), Err(Failed::Output(_))));
    assert!(matches!(transform::shown(&good.to_string(), None, &none, 16), Err(Failed::Output(_))), "over transformOutputKiB");
    // A good one: the Group, Metrics and LineChart a mapping of the same values makes, with the same previous.
    let display: spec::Display = serde_json::from_value(json!({"metrics": [{"label": "Now", "path": "/now", "unit": "°C", "decimals": 1}],
        "line": {"label": "price", "x": "/a/price", "y": "/b/price", "unit": "$"}, "history": {"path": "/now", "label": "Now"}})).unwrap();
    let answer = json!({"now": 6.54, "a": {"price": [1, 2]}, "b": {"price": [3.0, 4.0]}});
    let previous = map::map(&display, &with(answer.clone(), "/now", json!(5.0)), None).unwrap().body;
    let mapped = map::map(&display, &answer, Some(&previous)).unwrap();
    let (output, made) = transform::shown(&good.to_string(), Some(&previous), &none, most).unwrap();
    assert_eq!(made, mapped);
    assert_eq!(made.body["elements"]["m"]["props"]["items"][0]["previous"], json!(5.0));
    assert_eq!(output, good);
    // Text values and no line or point.
    let (_, text) = shown(json!({"metrics": [{"label": "24 h", "value": "数据不足"}]})).unwrap();
    assert_eq!((text.body["elements"]["r"]["children"].clone(), text.point), (json!(["m"]), None));
    // A key the code wrote is redacted before it is checked or shown.
    let key = Secret::new(CANARY.into());
    let redactor = Redactor::of([&key]);
    let (output, made) = transform::shown(&json!({"metrics": [{"label": CANARY, "value": format!("{CANARY} x")}]}).to_string(), None,
        &redactor, most).unwrap();
    assert!(!output.to_string().contains(CANARY) && !made.body.to_string().contains(CANARY));
    assert_eq!(made.body["elements"]["m"]["props"]["items"][0]["label"], json!("[redacted]"));
}

#[test]
fn x2_x3_an_input_over_its_limit_is_refused_before_the_runner() {
    let spec = spec::parse(&coded()).unwrap();
    let transform = spec.transform.unwrap();
    let answer = prices(4000, HOUR);
    let all = transform::input(&transform, &answer, &Default::default(), &[], 0, usize::MAX).unwrap();
    assert!(all.len() > 64 << 10);
    assert_eq!(transform::input(&transform, &answer, &Default::default(), &[], 0, 64 << 10), Err(Failed::Input));
    assert_eq!(transform::input(&transform, &answer, &Default::default(), &[], 0, all.len()), Ok(all));
}

// ---- X4: the history is the grant's own.

#[tokio::test(flavor = "multi_thread")]
async fn x4_the_code_reads_its_own_grants_history_and_a_new_version_starts_with_none() {
    let lab = open().await;
    let id = lab.draft(chained()).await;
    let other = lab.draft(chained()).await;
    lab.fake.answer([Ok(output(0.0)), Ok(output(0.0))]);
    lab.enable(&id, 1).await.unwrap();
    lab.enable(&other, 1).await.unwrap();
    // The history each run of the code was given, in the order the runs started.
    let pasts = |from: usize| -> Vec<Vec<f64>> {
        lab.fake.requests.lock().unwrap()[from..].iter().map(|request| {
            let input: Value = serde_json::from_str(&request.input).unwrap();
            input["past"].as_array().unwrap().iter().map(|point| point[1].as_f64().unwrap()).collect()
        }).collect()
    };
    let now = Utc::now();
    lab.fake.answer([Ok(output(1.0)), Ok(output(1.0))]);
    lab.run(now).await;
    // The other paused for a slot: the two grants' histories differ.
    assert!(schedule::pause(&lab.ws, &other).await.unwrap());
    lab.fake.answer([Ok(output(2.0))]);
    assert_eq!(lab.run(now + Span::minutes(15)).await.len(), 1);
    assert!(schedule::resume(&lab.ws, &other).await.unwrap());
    assert_eq!((lab.history(&id).await, lab.history(&other).await), (vec![1.0, 2.0], vec![1.0]));
    let from = lab.fake.launched();
    lab.fake.answer([Ok(output(3.0)), Ok(output(3.0))]);
    lab.run(now + Span::minutes(30)).await;
    let mut seen = pasts(from);
    seen.sort_by(|a, b| a.len().cmp(&b.len()));
    assert_eq!(seen, [vec![1.0], vec![1.0, 2.0]], "each its own");
    // Each point as [observedAt, value], oldest first.
    let two: Vec<Value> = lab.fake.requests.lock().unwrap()[from..].iter()
        .map(|request| serde_json::from_str::<Value>(&request.input).unwrap()["past"].clone())
        .filter(|past| past.as_array().unwrap().len() == 2).collect();
    let points = two[0].as_array().unwrap();
    assert!(points.len() == 2 && points[0][0].as_str().unwrap() < points[1][0].as_str().unwrap(), "{points:?}");
    // The user's history points bound it.
    let limits_now = lab.ws.stored(|store| limits::get(&*store.db.read()?)).await.unwrap();
    lab.ws.stored(move |store| limits::save(&*store.db.write()?, Limits { history_points: 1, ..limits_now })).await.unwrap();
    let from = lab.fake.launched();
    lab.fake.answer([Ok(output(4.0)), Ok(output(4.0))]);
    lab.run(now + Span::minutes(45)).await;
    assert_eq!(pasts(from), [vec![3.0], vec![3.0]]);
    // A new version is a new grant: its trial and its first run see none.
    let next = lab.redraft(&id, with(chained(), "/title", json!("Coin by name, again"))).await;
    let from = lab.fake.launched();
    lab.fake.answer([Ok(output(5.0)), Ok(output(5.0)), Ok(output(5.0))]);
    lab.enable(&id, next).await.unwrap();
    lab.run(now + Span::minutes(60)).await;
    let mut seen = pasts(from);
    seen.sort_by(|a, b| a.len().cmp(&b.len()));
    assert_eq!(seen, [vec![], vec![], vec![4.0]], "the trial and the new grant's run see none; the other its own");
}

// ---- X5: failures, by class.

/// A minute after the retry a failure set.
fn retried(widget: &store::Widget) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(widget.retry_at.as_deref().unwrap()).unwrap().with_timezone(&Utc) + Span::minutes(1)
}

#[tokio::test(flavor = "multi_thread")]
async fn x5_failures_pause_retry_or_back_off_by_their_class() {
    let lab = open().await;
    let id = lab.draft(coded()).await;
    lab.fake.answer([Ok(output(0.0))]);
    lab.enable(&id, 1).await.unwrap();
    lab.fake.answer([Ok(output(0.5))]);
    let mut now = Utc::now();
    lab.run(now).await;
    now += Span::minutes(15);
    // A script that fails three times in a row pauses it; a run keeps the code alone.
    for n in 1..=3 {
        lab.fake.answer([Err(Failure::Script(format!("TypeError: boom {CANARY}")))]);
        lab.run(now).await;
        let widget = lab.widget(&id).await;
        assert_eq!((widget.failures, widget.last_error.as_deref()), (n, Some("transform_script")));
        assert_eq!(widget.state, if n < 3 { State::Active } else { State::Paused }, "{n}");
        if n < 3 {
            now = retried(&widget);
        }
    }
    assert_eq!(lab.widget(&id).await.paused, Some(Paused::Failing));
    assert!(lab.runs(&id).await.iter().all(|run| run.reason.as_deref().is_none_or(|reason| reason == "transform_script")));
    // The runner gone: paused at once, before anything is read; resuming is refused until it is back.
    assert!(schedule::resume(&lab.ws, &id).await.unwrap());
    *lab.fake.ready.lock().unwrap() = Err(Failure::Missing("not there".into()));
    let (sent, started) = (lab.requests(), lab.fake.launched());
    now += Span::minutes(15);
    lab.run(now).await;
    let widget = lab.widget(&id).await;
    assert_eq!((widget.state, widget.paused, widget.last_error.as_deref()), (State::Paused, Some(Paused::Failing), Some("runner_missing")));
    assert_eq!((lab.requests(), lab.fake.launched()), (sent, started));
    assert_eq!(code(&schedule::resume(&lab.ws, &id).await.unwrap_err()), "runner_missing");
    *lab.fake.ready.lock().unwrap() = Err(Failure::Untrusted("other bytes".into()));
    assert_eq!(code(&schedule::resume(&lab.ws, &id).await.unwrap_err()), "runner_untrusted");
    *lab.fake.ready.lock().unwrap() = Ok(());
    assert!(schedule::resume(&lab.ws, &id).await.unwrap());
    // Busy: backed off, then paused after three.
    now += Span::minutes(15);
    for n in 1..=3 {
        lab.fake.answer([Err(Failure::Busy("EAGAIN".into()))]);
        lab.run(now).await;
        let widget = lab.widget(&id).await;
        assert_eq!((widget.failures, widget.last_error.as_deref()), (n, Some("runner_busy")));
        if n < 3 {
            assert_eq!(widget.state, State::Active);
            now = retried(&widget);
        } else {
            assert_eq!((widget.state, widget.paused), (State::Paused, Some(Paused::Failing)));
        }
    }
    // A start that fails for good pauses at once.
    assert!(schedule::resume(&lab.ws, &id).await.unwrap());
    lab.fake.answer([Err(Failure::Launch("EACCES".into()))]);
    now += Span::minutes(15);
    lab.run(now).await;
    let widget = lab.widget(&id).await;
    assert_eq!((widget.state, widget.failures, widget.last_error.as_deref()), (State::Paused, 1, Some("runner_launch")));
    // An output out of the contract, three times.
    assert!(schedule::resume(&lab.ws, &id).await.unwrap());
    now += Span::minutes(15);
    for n in 1..=3 {
        lab.fake.answer([Ok(json!({"metrics": [], "html": "<b>"}).to_string())]);
        lab.run(now).await;
        let widget = lab.widget(&id).await;
        assert_eq!(widget.last_error.as_deref(), Some("transform_output"));
        if n < 3 {
            now = retried(&widget);
        } else {
            assert_eq!(widget.state, State::Paused);
        }
    }
    // An input over transformInputKiB: refused before the runner, permanent.
    assert!(schedule::resume(&lab.ws, &id).await.unwrap());
    lab.run_limits(json!({"transformInputKiB": 64})).await;
    lab.reply(CHART, Reply::Ok(prices(4000, HOUR)));
    let started = lab.fake.launched();
    now += Span::minutes(15);
    lab.run(now).await;
    assert_eq!((lab.widget(&id).await.last_error.as_deref(), lab.fake.launched()), (Some("transform_input"), started));
    assert_eq!((lab.snapshot(&id).await.is_some(), lab.history(&id).await), (true, vec![0.5]), "its last good read stays");
    // No run kept a detail, nor the key it named.
    let db = lab.ws.store.db.read().unwrap();
    for (table, (_, rows)) in super::tests::dump(&db, true) {
        assert!(rows.iter().all(|row| !row.contains(CANARY) && !row.contains("boom")), "{table}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn x5_a_trial_shows_the_code_and_detail_of_a_failure_redacted_and_gives_no_id() {
    let lab = open().await;
    lab.set_key(CANARY);
    let id = lab.draft(coded()).await;
    lab.fake.answer([Err(Failure::Script(format!("TypeError: {CANARY} is not a function{}", "!".repeat(300))))]);
    let tried = lab.try_now(&id, 1).await.unwrap();
    assert_eq!((tried.ok, tried.error.as_deref(), tried.trial_id.as_deref()), (true, Some("transform_script"), None));
    let detail = tried.detail.unwrap();
    assert!(detail.starts_with("TypeError: [redacted] is not a function") && detail.chars().count() == 200, "{detail}");
    lab.fake.answer([Ok(json!({"metrics": [{"label": "Now", "value": 1}], "script": "<script>"}).to_string())]);
    let tried = lab.try_now(&id, 1).await.unwrap();
    assert_eq!((tried.error.as_deref(), tried.trial_id.as_deref()), (Some("transform_output"), None));
    assert!(tried.detail.unwrap().contains("the output has a key"));
    lab.fake.answer([Err(Failure::Deadline(super::runner::Stop::Engine))]);
    let tried = lab.try_now(&id, 1).await.unwrap();
    assert_eq!((tried.error.as_deref(), tried.detail), (Some("transform_deadline"), None));
}

// ---- X7, with the stand-in: stopped before the runner starts, or while it runs.

#[tokio::test(flavor = "multi_thread")]
async fn x7_a_widget_paused_while_its_transform_waited_for_a_turn_starts_no_runner() {
    let lab = open().await;
    let id = lab.draft(coded()).await;
    lab.fake.answer([Ok(output(0.0))]);
    lab.enable(&id, 1).await.unwrap();
    // Every turn taken: the run reads, then waits for one.
    let held = lab.fake.turns.clone().acquire_many_owned(super::runner::MAX_CONCURRENT as u32).await.unwrap();
    let (there, go) = lab.hold_at("transform");
    assert_eq!(lab.tick(Utc::now()).await.len(), 1);
    there.await.unwrap();
    go.send(()).unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    lab.pause_quietly(&id).await;
    drop(held);
    lab.settle(&id).await;
    assert_eq!(lab.fake.launched(), 1, "the trial's alone");
    let run = &lab.runs(&id).await[0];
    assert_eq!((run.status, run.reason.as_deref()), (RunStatus::Cancelled, Some(store::PAUSED)));
    assert!(lab.snapshot(&id).await.is_none());
    record("x7_wait_for_turn", json!({"launchedAfterTrial": lab.fake.launched() - 1, "run": run.reason}));
    // A key set again while it waits pauses it for its key, starting nothing.
    assert!(schedule::resume(&lab.ws, &id).await.unwrap());
    let held = lab.fake.turns.clone().acquire_many_owned(super::runner::MAX_CONCURRENT as u32).await.unwrap();
    let (there, go) = lab.hold_at("transform");
    assert_eq!(lab.tick(Utc::now()).await.len(), 1);
    there.await.unwrap();
    go.send(()).unwrap();
    lab.set_key("prices-demo-key-two");
    drop(held);
    lab.settle(&id).await;
    let widget = lab.widget(&id).await;
    assert_eq!((widget.state, widget.paused, widget.last_error.as_deref()), (State::Paused, Some(Paused::Auth), Some("secret_changed")));
    assert_eq!(lab.fake.launched(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn x7_a_widget_paused_while_its_transform_runs_stops_it_and_writes_nothing() {
    let lab = open().await;
    let id = lab.draft(coded()).await;
    lab.fake.answer([Ok(output(0.0))]);
    lab.enable(&id, 1).await.unwrap();
    let go = lab.fake.hold_next();
    lab.fake.answer([Ok(output(5.0))]);
    assert_eq!(lab.tick(Utc::now()).await.len(), 1);
    lab.until("its transform started", || lab.fake.launched() == 2).await;
    assert!(schedule::pause(&lab.ws, &id).await.unwrap());
    lab.settle(&id).await;
    lab.until("its transform was stopped", || lab.fake.dropped.load(Ordering::SeqCst) == 1).await;
    let _ = go.send(());
    lab.fake.answers.lock().unwrap().clear();
    assert!(lab.snapshot(&id).await.is_none() && lab.history(&id).await.is_empty(), "nothing written");
    assert_eq!(lab.runs(&id).await[0].status, RunStatus::Cancelled);
    // Deleted while it runs: the same.
    assert!(schedule::resume(&lab.ws, &id).await.unwrap());
    let go = lab.fake.hold_next();
    lab.fake.answer([Ok(output(6.0))]);
    assert_eq!(lab.tick(Utc::now()).await.len(), 1);
    lab.until("its transform started", || lab.fake.launched() == 3).await;
    assert!(schedule::delete(&lab.ws, &id).await.unwrap());
    lab.settle(&id).await;
    lab.until("its transform was stopped", || lab.fake.dropped.load(Ordering::SeqCst) == 2).await;
    let _ = go.send(());
    assert!(lab.history(&id).await.is_empty());
}

// ---- The last check before a start (lead's review, #16213, #16216): made
// once the runner's file is read and checked, the guard and the switch in one
// read of the database, with nothing awaited between it and the start. The
// runner here is a file trusted by its digest that is no program, held once
// it is checked (runner.rs `hold_once_checked`); `attempts` counts each time
// the start was tried, failed ones too. With nothing changed, a trial and a
// run reach the start and fail as `runner_launch` (the control); with a
// change while held, none tries it.

fn not_a_program(dir: &Path) -> Configured {
    let path = dir.join("not-a-runner");
    std::fs::write(&path, b"not a runner").unwrap();
    Configured { path, sha256: format!("{:x}", <sha2::Sha256 as sha2::Digest>::digest(b"not a runner")) }
}

async fn checked_lab() -> (Lab, Arc<ProcessRunner>, tempfile::TempDir) {
    let files = tempfile::tempdir().unwrap();
    let process = Arc::new(ProcessRunner::new(Some(not_a_program(files.path()))));
    let lab = lab_with(true, Some(process.clone())).await;
    (lab, process, files)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_trial_changed_while_the_runners_file_is_checked_tries_no_start() {
    let (lab, process, _files) = checked_lab().await;
    let id = lab.draft(coded()).await;
    let try_held = |lab: &Lab, offer: Offer| {
        let (there, go) = process.hold_once_checked();
        let (ws, wid, body) = (lab.ws.clone(), id.clone(), scope(&offer, Some(&sha_of(&offer))));
        (there, go, tokio::spawn(async move { schedule::trial(&ws, &wid, 1, Some(body)).await }))
    };
    // The control: nothing changed, it reaches the start, which fails.
    let (there, go, trial) = try_held(&lab, lab.offer(&id, 1).await);
    there.await.unwrap();
    go.send(()).unwrap();
    let tried = trial.await.unwrap().unwrap();
    assert_eq!((tried.error.as_deref(), tried.trial_id.as_deref(), process.attempts()), (Some("runner_launch"), None, 1), "{tried:?}");
    // A key set again.
    let (there, go, trial) = try_held(&lab, lab.offer(&id, 1).await);
    there.await.unwrap();
    lab.set_key("prices-demo-key-two");
    go.send(()).unwrap();
    let tried = trial.await.unwrap().unwrap();
    assert!(tried.stale && tried.trial_id.is_none() && tried.error.as_deref() != Some("runner_launch"), "{tried:?}");
    // Transforms turned off.
    let (there, go, trial) = try_held(&lab, lab.offer(&id, 1).await);
    there.await.unwrap();
    lab.run_limits(json!({"transforms": "off"})).await;
    go.send(()).unwrap();
    let tried = trial.await.unwrap().unwrap();
    assert_eq!((tried.error.as_deref(), tried.trial_id.as_deref()), (Some("transforms_off"), None), "{tried:?}");
    lab.run_limits(json!({"transforms": "on"})).await;
    // Deleted.
    let (there, go, trial) = try_held(&lab, lab.offer(&id, 1).await);
    there.await.unwrap();
    assert!(schedule::delete(&lab.ws, &id).await.unwrap());
    go.send(()).unwrap();
    let tried = trial.await.unwrap().unwrap();
    assert!(tried.trial_id.is_none() && tried.error.as_deref() != Some("runner_launch"), "{tried:?}");
    assert_eq!((lab.requests(), process.attempts(), process.launched()), (4, 1, 0), "each read once; the control's start alone tried");
    record("checked_gap_trial", json!({"requests": lab.requests(), "attempts": process.attempts(), "launched": process.launched(),
        "controlAttempts": 1}));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_run_paused_or_whose_key_is_set_again_while_the_runners_file_is_checked_tries_no_start() {
    let (lab, process, _files) = checked_lab().await;
    let id = lab.draft(coded()).await;
    lab.granted(&id, 1).await;
    let mut now = Utc::now();
    // The control: nothing changed, it reaches the start, which fails and pauses it.
    let (there, go) = process.hold_once_checked();
    assert_eq!(lab.tick(now).await.len(), 1);
    there.await.unwrap();
    go.send(()).unwrap();
    lab.settle(&id).await;
    let widget = lab.widget(&id).await;
    assert_eq!((widget.state, widget.last_error.as_deref(), process.attempts()), (State::Paused, Some("runner_launch"), 1));
    // Paused in the database alone: the run guard alone stops it.
    assert!(schedule::resume(&lab.ws, &id).await.unwrap());
    now += Span::minutes(15);
    let (there, go) = process.hold_once_checked();
    assert_eq!(lab.tick(now).await.len(), 1);
    there.await.unwrap();
    lab.pause_quietly(&id).await;
    go.send(()).unwrap();
    lab.settle(&id).await;
    let run = &lab.runs(&id).await[0];
    assert_eq!((run.status, run.reason.as_deref()), (RunStatus::Cancelled, Some(store::PAUSED)));
    // A key set again.
    assert!(schedule::resume(&lab.ws, &id).await.unwrap());
    now += Span::minutes(15);
    let (there, go) = process.hold_once_checked();
    assert_eq!(lab.tick(now).await.len(), 1);
    there.await.unwrap();
    lab.set_key("prices-demo-key-two");
    go.send(()).unwrap();
    lab.settle(&id).await;
    let widget = lab.widget(&id).await;
    assert_eq!((widget.state, widget.paused, widget.last_error.as_deref()), (State::Paused, Some(Paused::Auth), Some("secret_changed")));
    assert!(lab.snapshot(&id).await.is_none() && lab.history(&id).await.is_empty(), "nothing written");
    assert_eq!((process.attempts(), process.launched()), (1, 0), "the control's start alone tried");
    record("checked_gap_run", json!({"attempts": process.attempts(), "launched": process.launched(), "controlAttempts": 1}));
}

// ---- Agents draft code and read what it is; they never try or enable it.

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_drafts_code_and_reads_its_size_and_fields_and_its_digest_only_if_its_own() {
    let lab = open().await;
    agent(&lab.ws, "agent-a").await;
    agent(&lab.ws, "agent-b").await;
    let drafted = lab.ws.collaboration_call(Some("agent-a"), tools::DRAFT, json!({"requestId": "r-1", "spec": coded()})).await.unwrap();
    let sha = format!("{:x}", <sha2::Sha256 as sha2::Digest>::digest(PRICE_CODE.as_bytes()));
    assert_eq!(drafted["needs"]["transform"], json!({"bytes": PRICE_CODE.len(), "fields": ["prices"], "sha256": sha}));
    let id = drafted["widgetId"].as_str().unwrap().to_owned();
    let theirs = lab.ws.collaboration_call(Some("agent-b"), tools::GET, json!({"widgetId": id, "version": 1})).await.unwrap();
    assert_eq!(theirs["version"]["needs"]["transform"], json!({"bytes": PRICE_CODE.len(), "fields": ["prices"]}));
    assert!(!theirs.to_string().contains(&sha) && !theirs.to_string().contains("function transform"));
    for operation in ["widget_trial", "widget_enable", "widget_resume"] {
        let refused = tools::call(lab.ws.clone(), Some("agent-a".into()), operation.into(), json!({"widgetId": id})).await.unwrap_err();
        assert_eq!(code(&refused), "unknown_operation");
    }
    assert_eq!((lab.requests(), lab.fake.launched()), (0, 0));
    let description = tools::tool_definition(tools::DRAFT)["description"].as_str().unwrap().encode_utf16().count();
    assert!(description <= 2048, "{description}");
}

// ---- The real runner (Linux, in CI and managed Jobs only).

/// The runner `cargo test` built beside this test binary, trusted by its
/// digest now.
fn built_runner() -> Configured {
    let exe = std::env::current_exe().unwrap();
    let path: PathBuf = exe.parent().and_then(Path::parent).unwrap().join("yuzuno-widget-run");
    let bytes = std::fs::read(&path).unwrap_or_else(|error| panic!("{}: {error}; cargo test builds it with the tests", path.display()));
    Configured { path, sha256: format!("{:x}", <sha2::Sha256 as sha2::Digest>::digest(&bytes)) }
}

/// The runner processes alive now: this process's children whose program
/// is `path`.
fn runners_alive(path: &Path) -> Vec<u32> {
    let me = std::process::id();
    std::fs::read_dir("/proc").unwrap().filter_map(|entry| entry.ok()?.file_name().to_str()?.parse::<u32>().ok())
        .filter(|pid| {
            let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
            let parent = stat.rsplit_once(')').and_then(|(_, rest)| rest.split_whitespace().nth(1)).and_then(|p| p.parse::<u32>().ok());
            parent == Some(me) && std::fs::read_link(format!("/proc/{pid}/exe")).is_ok_and(|exe| exe == path)
        })
        .collect()
}

/// What /proc says of `pid` now: its state letter and parent, or None once
/// no process has it, not even a zombie (it was reaped). Only "no such
/// file" or "no such process" (reaped while read) count as gone; any other
/// failure to read fails the test rather than pass for reaped.
fn proc_state(pid: u32) -> Option<(char, u32)> {
    let path = format!("/proc/{pid}/stat");
    match std::fs::read_to_string(&path) {
        Ok(stat) => {
            let mut rest = stat.rsplit_once(')').unwrap_or_else(|| panic!("{path}: {stat}")).1.split_whitespace();
            let state = rest.next().and_then(|state| state.chars().next()).unwrap_or_else(|| panic!("{path}: {stat}"));
            let parent = rest.next().and_then(|parent| parent.parse().ok()).unwrap_or_else(|| panic!("{path}: {stat}"));
            Some((state, parent))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound || error.raw_os_error() == Some(rustix::io::Errno::SRCH.raw_os_error()) => None,
        Err(error) => panic!("{path}: {error}"),
    }
}

/// `pid` has ended: a zombie not yet reaped (Z, or X while it goes), or
/// reaped.
fn ended(pid: u32) -> bool {
    proc_state(pid).is_none_or(|(state, _)| matches!(state, 'Z' | 'X'))
}

/// Waits until `pid` is reaped, at most `within` from `since`, and says
/// when; past it, fails with the state and parent /proc last gave for it,
/// so that a runner killed but never reaped is told from one never killed.
async fn reaped(pid: u32, since: std::time::Instant, within: Duration) -> Duration {
    loop {
        let Some((state, parent)) = proc_state(pid) else { return since.elapsed() };
        if since.elapsed() >= within {
            panic!("{pid} not reaped {within:?} on: state {state}, parent {parent} (this test is {})", std::process::id());
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn real_lab() -> (Lab, Arc<ProcessRunner>, PathBuf) {
    let runner = built_runner();
    let path = runner.path.clone();
    let process = Arc::new(ProcessRunner::new(Some(runner)));
    let lab = lab_with(true, Some(process.clone())).await;
    (lab, process, path)
}

/// The price example's expected change over 24 hours, as its code works it
/// out: the last point against the latest at or before 24 hours earlier.
fn day_change(points: &[(i64, f64)]) -> Option<f64> {
    let (last_at, last) = *points.last()?;
    let base = points.iter().rev().find(|(at, _)| *at <= last_at - 24 * HOUR)?;
    (last_at - 24 * HOUR - base.0 <= 2 * HOUR).then(|| ((last - base.1) / base.1 * 1000.0).round() / 10.0)
}

#[tokio::test(flavor = "multi_thread")]
#[cfg_attr(not(all(target_os = "linux", target_env = "gnu")), ignore = "the real runner starts on Linux alone; macOS refuses its recipe (real_macos_refuses_to_start_the_runner)")]
async fn real_x6_the_price_example_reads_by_timestamp_and_says_when_data_is_short() {
    let runner = ProcessRunner::new(Some(built_runner()));
    let limits = limits::RunLimits::default().transform();
    let run = |points: Vec<(i64, f64)>| {
        let input = store::canonical(&json!({"prices": points.iter().map(|(at, v)| json!([at, v])).collect::<Vec<_>>()}));
        let request = super::runner::Request { code: PRICE_CODE.into(), input, limits };
        let runner = &runner;
        async move {
            let output = runner.run(&request).await.unwrap();
            transform::shown(&output, None, &Redactor::of([]), 256 << 10).unwrap().0
        }
    };
    // Hourly, 168 points: 7 days, the point 24 hours back exactly.
    let hourly: Vec<(i64, f64)> = (0..168).map(|i| (T0 + i * HOUR, 40_000.0 + i as f64 * 10.0)).collect();
    let out = run(hourly.clone()).await;
    let number = |value: &Value| value.as_f64().unwrap_or_else(|| panic!("{value}"));
    assert_eq!((&out["metrics"][0]["label"], number(&out["metrics"][0]["value"]), &out["metrics"][0]["unit"]),
        (&json!("24 小时"), day_change(&hourly).unwrap(), &json!("%")));
    assert_eq!(out["metrics"][1], json!({"label": "低/高（7 天）", "value": "40000–41670"}));
    assert_eq!((out["line"]["points"].as_array().unwrap().len(), number(&out["point"])), (168, 41_670.0));
    assert_eq!((&out["line"]["points"][0][0], number(&out["line"]["points"][0][1])), (&json!("12-24T00"), 40_000.0));
    // Uneven: every 50 minutes, with one point 1 hour before the 24 hours back.
    let uneven: Vec<(i64, f64)> = (0..60).map(|i| (T0 + i * 50 * 60_000, 100.0 + i as f64)).collect();
    let back = uneven.last().unwrap().0 - 24 * HOUR;
    assert!(uneven.iter().rev().find(|(at, _)| *at <= back).is_some_and(|(at, _)| back - at <= 2 * HOUR));
    let out = run(uneven.clone()).await;
    assert_eq!(number(&out["metrics"][0]["value"]), day_change(&uneven).unwrap());
    assert_eq!(out["metrics"][1]["label"], json!("低/高（2 天）"));
    // Under 24 hours: not enough, with the hours it covers.
    let short: Vec<(i64, f64)> = (0..12).map(|i| (T0 + i * HOUR, 50.0)).collect();
    let out = run(short).await;
    assert_eq!(out["metrics"][0], json!({"label": "24 小时", "value": "数据不足"}));
    assert_eq!(out["metrics"][1]["label"], json!("低/高（11 小时）"));
    // No point within 2 hours before 24 hours back (the last before it 3 hours earlier): not enough.
    let mut gap: Vec<(i64, f64)> = (0..10).map(|i| (T0 + i * HOUR, 70.0)).collect();
    gap.extend((13..=36).map(|h| (T0 + h * HOUR, 71.0)));
    assert_eq!(day_change(&gap), None);
    let out = run(gap).await;
    assert_eq!(out["metrics"][0]["value"], json!("数据不足"));
    assert_eq!(runner.launched(), 4);
    record("real_x6", json!({"launched": runner.launched(), "hourly": day_change(&hourly), "uneven": day_change(&uneven)}));
}

#[tokio::test(flavor = "multi_thread")]
#[cfg_attr(not(all(target_os = "linux", target_env = "gnu")), ignore = "the real runner starts on Linux alone; macOS refuses its recipe (real_macos_refuses_to_start_the_runner)")]
async fn real_a_confirmed_trial_and_the_run_it_enables_each_start_one_runner() {
    let (lab, process, path) = real_lab().await;
    let id = lab.draft(coded()).await;
    let tried = lab.try_now(&id, 1).await.unwrap();
    assert!(tried.ok && tried.error.is_none() && tried.trial_id.is_some(), "{tried:?}");
    let items = &tried.snapshot.as_ref().unwrap()["elements"]["m"]["props"]["items"];
    assert_eq!(items[1], json!({"label": "低/高（7 天）", "value": "40000–41670"}));
    assert_eq!((lab.requests(), process.launched()), (1, 1));
    let offer = lab.offer(&id, 1).await;
    schedule::enable(&lab.ws, &id, 1, offer.hash, offer.targets, offer.account, Some(offer.flow_digest), tried.trial_id).await.unwrap();
    lab.run(Utc::now()).await;
    assert_eq!((lab.requests(), process.launched()), (2, 2));
    let shown = lab.snapshot(&id).await.unwrap();
    assert_eq!(shown.body["elements"]["m"]["props"]["items"][0]["unit"], json!("%"));
    assert_eq!(lab.history(&id).await, [41_670.0]);
    assert!(runners_alive(&path).is_empty(), "each runner ended and was reaped");
    record("real_trial_and_run", json!({"requests": lab.requests(), "launched": process.launched(), "alive": runners_alive(&path).len(),
        "trialItems": items}));
}

#[tokio::test(flavor = "multi_thread")]
#[cfg_attr(not(all(target_os = "linux", target_env = "gnu")), ignore = "the real runner starts on Linux alone; macOS refuses its recipe (real_macos_refuses_to_start_the_runner)")]
async fn real_x7_a_run_paused_while_its_runner_runs_kills_it_and_one_paused_before_it_starts_starts_none() {
    let (lab, process, path) = real_lab().await;
    let endless = with(coded(), "/transform/code", json!("function transform() { for (;;) {} }"));
    let id = lab.draft(endless).await;
    lab.granted(&id, 1).await;
    lab.run_limits(json!({"transformDeadlineMs": 2000})).await;
    // Paused while it runs: killed, and nothing written.
    assert_eq!(lab.tick(Utc::now()).await.len(), 1);
    lab.until("its runner started", || process.launched() == 1).await;
    lab.until("its runner is alive", || runners_alive(&path).len() == 1).await;
    let pid = runners_alive(&path)[0];
    let paused = std::time::Instant::now();
    assert!(schedule::pause(&lab.ws, &id).await.unwrap());
    lab.until("its runner ended", || ended(pid)).await;
    let gone = paused.elapsed();
    // Killed, it is a zombie until the runtime reaps the dropped child
    // (tokio waits for it once more on drop, then on the SIGCHLD).
    let reaped_after = reaped(pid, paused, Duration::from_secs(2)).await;
    lab.settle(&id).await;
    assert!(gone < Duration::from_millis(500), "{gone:?}");
    assert!(runners_alive(&path).is_empty());
    assert_eq!((lab.runs(&id).await[0].status, lab.snapshot(&id).await, lab.history(&id).await.len()), (RunStatus::Cancelled, None, 0));
    // Paused while its run waited for a turn: the guard starts nothing.
    assert!(schedule::resume(&lab.ws, &id).await.unwrap());
    let request = super::runner::Request { code: "function transform() { for (;;) {} }".into(), input: "{}".into(),
        limits: limits::RunLimits { transform_deadline_ms: 2000, ..Default::default() }.transform() };
    let first = process.start(&request, request.limits.os()).await.unwrap();
    let second = process.start(&request, request.limits.os()).await.unwrap();
    let (there, go) = lab.hold_at("transform");
    assert_eq!(lab.tick(Utc::now()).await.len(), 1);
    there.await.unwrap();
    go.send(()).unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    lab.pause_quietly(&id).await;
    let held = [first.pid(), second.pid()];
    let dropped = std::time::Instant::now();
    drop((first, second));
    lab.settle(&id).await;
    assert_eq!(process.launched(), 3, "the two that held the turns, and the first run's");
    for pid in held {
        reaped(pid, dropped, Duration::from_secs(2)).await;
    }
    assert!(runners_alive(&path).is_empty());
    let run = &lab.runs(&id).await[0];
    assert_eq!((run.status, run.reason.as_deref()), (RunStatus::Cancelled, Some(store::PAUSED)));
    let waited = process.launched();
    // Paused before it reached the runner at all: nothing started either.
    assert!(schedule::resume(&lab.ws, &id).await.unwrap());
    let (there, go) = lab.hold_at("transform");
    assert_eq!(lab.tick(Utc::now()).await.len(), 1);
    there.await.unwrap();
    assert!(schedule::pause(&lab.ws, &id).await.unwrap());
    drop(go);
    lab.settle(&id).await;
    assert_eq!(process.launched(), 3);
    assert!(runners_alive(&path).is_empty());
    record("real_x7", json!({"endedWithinMs": gone.as_secs_f64() * 1000.0, "reapedWithinMs": reaped_after.as_secs_f64() * 1000.0, "launchedRunning": 1,
        "launchedAfterWaitingForTurn": waited, "launchedAfterPausedBeforeStart": process.launched(), "alive": runners_alive(&path).len()}));
}

/// macOS refuses the recipe's address space limit before exec (runner.rs,
/// PR 2-2): a trial there says so and a run pauses as failing; no runner
/// starts, and nothing of X6 or X7 runs there.
#[tokio::test(flavor = "multi_thread")]
#[cfg_attr(not(target_os = "macos"), ignore = "macOS alone refuses the recipe's RLIMIT_AS")]
async fn real_macos_refuses_to_start_the_runner() {
    let (lab, process, _) = real_lab().await;
    let id = lab.draft(coded()).await;
    let tried = lab.try_now(&id, 1).await.unwrap();
    assert_eq!((tried.error.as_deref(), tried.trial_id.as_deref()), (Some("runner_launch"), None), "{tried:?}");
    lab.granted(&id, 1).await;
    lab.run(Utc::now()).await;
    let widget = lab.widget(&id).await;
    assert_eq!((widget.state, widget.paused, widget.last_error.as_deref()), (State::Paused, Some(Paused::Failing), Some("runner_launch")));
    assert_eq!(process.launched(), 0);
}
