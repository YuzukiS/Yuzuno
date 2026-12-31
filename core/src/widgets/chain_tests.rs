//! YN-296 phase 2, PR 2-1 (design r2 §8, C1–C14 and T1–T8): reads chained
//! on one host, the check before each step, and the trial that enables a
//! spec 2 version. A Workspace in a temporary folder; every read goes to a
//! stand-in on 127.0.0.1 through the test network (fetch.rs `TestNet`), and
//! each test looks at the widgets itself (`schedule::tick`). Synthetic hosts,
//! keys and values only; no model is started.
use super::{
    authorize::{self, Offer},
    chain::{self, Fault, Kept, Typed, Values},
    fetch::TestNet,
    limits::{self, Limits, RunLimits},
    schedule::{self, Trial},
    secrets::Keys,
    spec,
    store::{self, Paused, RunStatus, State},
    tools,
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
    path::Path,
    sync::{atomic::Ordering, Arc, Mutex},
    time::Duration,
};
use tower::ServiceExt;

const CANARY: &str = "sk-test-CANARY-8d2e61b4a7c9f305";
pub(super) const WEATHER: &str = "weather.example.test";
/// Another public host, for values that would cross to it.
const OTHER: &str = "geocode.example.test";
/// A host that resolves to a private address.
const INNER: &str = "inner.example.test";
pub(super) const GEO: &str = "/v1/geocode";
pub(super) const FORECAST: &str = "/v1/forecast";

/// What the stand-in answers on a path, switched by a test.
#[derive(Clone)]
pub(super) enum Reply {
    Ok(Value),
    Status(u16),
    /// 429 with a Retry-After of so many seconds.
    Limited(u64),
    Slow(Value, u64),
    Redirect,
}

pub(super) struct Lab {
    dir: tempfile::TempDir,
    pub(super) ws: Arc<Workspace>,
    pub(super) server: stand_in::Server,
    replies: Arc<Mutex<BTreeMap<String, Reply>>>,
}

fn net(server: &stand_in::Server) -> TestNet {
    TestNet {
        names: [(WEATHER, "11.22.33.44"), (OTHER, "11.22.33.46"), (INNER, "10.20.30.40")].iter()
            .map(|(name, ip)| (name.to_string(), vec![ip.parse().unwrap()])).collect(),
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

fn geo() -> Value {
    json!({"results": [{"name": "Berlin", "latitude": 52.52, "longitude": 13.41}]})
}

fn forecast(temp: f64) -> Value {
    json!({"current": {"temperature_2m": temp}})
}

pub(super) async fn lab() -> Lab {
    let dir = tempfile::tempdir().unwrap();
    let replies = Arc::new(Mutex::new(BTreeMap::from([(GEO.to_owned(), Reply::Ok(geo())), (FORECAST.to_owned(), Reply::Ok(forecast(6.5))),
        ("/v1/forecast2".to_owned(), Reply::Ok(forecast(7.5)))])));
    let answering = replies.clone();
    let server = stand_in::serve_as(&[WEATHER, OTHER], move |path, _| {
        let route = path.split('?').next().unwrap_or_default();
        match answering.lock().unwrap().get(route).cloned().unwrap_or(Reply::Status(404)) {
            Reply::Ok(body) => Answer::ok(body.to_string()),
            Reply::Status(status) => Answer::status(status),
            Reply::Limited(seconds) => Answer::status(429).header("Retry-After", seconds.to_string()),
            Reply::Slow(body, ms) => Answer { wait: Duration::from_millis(ms), ..Answer::ok(body.to_string()) },
            Reply::Redirect => Answer::redirect("https://geocode.example.test/v1/geocode"),
        }
    });
    let ws = workspace(dir.path(), &server);
    let lab = Lab { dir, ws, server, replies };
    // No cooldown: a test tries and refreshes as often as it needs.
    lab.ws.stored(|store| limits::save(&*store.db.write()?, Limits { refresh_cooldown_seconds: 0, ..Limits::default() })).await.unwrap();
    lab
}

/// The design's weather by city (r2 §2.1): a geocode step kept for a day,
/// then the forecast at the place it found, both on one host.
fn chain_of(city: &str) -> Value {
    json!({"spec":2,"title":"Weather by city","intervalMinutes":30,"size":"small",
        "inputs":{"city":{"type":"text","value":city}},
        "before":[{"id":"geo",
            "source":{"type":"http","url":"https://weather.example.test/v1/geocode?name={city}&count=1","headers":{},"secretHeaders":{}},
            "keep":{"lat":{"path":"/results/0/latitude","type":"number","min":-90,"max":90},
                "lon":{"path":"/results/0/longitude","type":"number","min":-180,"max":180}},
            "cacheMinutes":1440}],
        "source":{"type":"http","url":"https://weather.example.test/v1/forecast?latitude={geo.lat}&longitude={geo.lon}&current=temperature_2m",
            "headers":{},"secretHeaders":{}},
        "display":{"metrics":[{"label":"Now","path":"/current/temperature_2m","unit":"°C"}],
            "history":{"path":"/current/temperature_2m","label":"Now"}}})
}

fn chain() -> Value {
    chain_of("Berlin")
}

/// `chain`, each step sending the key in slot `weather-key`.
fn keyed() -> Value {
    let mut spec = chain();
    spec["before"][0]["source"]["secretHeaders"] = json!({"x-api-key": "weather-key"});
    spec["source"]["secretHeaders"] = json!({"x-api-key": "weather-key"});
    spec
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

fn code(error: &anyhow::Error) -> String {
    error.to_string().split(':').next().unwrap().to_string()
}

fn refusal(value: &Value) -> String {
    code(&spec::parse(value).unwrap_err())
}

/// What a newer page's trial names: the offer it shows.
pub(super) fn scope(offer: &Offer) -> Value {
    json!({"hash": offer.hash, "targets": offer.targets, "account": offer.account, "flowDigest": offer.flow_digest, "runCode": null})
}

impl Lab {
    pub(super) fn reply(&self, route: &str, reply: Reply) {
        self.replies.lock().unwrap().insert(route.to_owned(), reply);
    }

    /// The request targets the stand-in got on `route`, in order.
    pub(super) fn sent(&self, route: &str) -> Vec<String> {
        self.server.requests().iter().filter_map(|head| head.split_whitespace().nth(1).map(str::to_owned))
            .filter(|target| target.split('?').next() == Some(route)).collect()
    }

    pub(super) fn count(&self, route: &str) -> usize {
        self.sent(route).len()
    }

    fn keys(&self) -> Keys {
        Keys::of(&self.ws.data_dir)
    }

    fn set_key(&self, value: &str) {
        self.keys().put("weather-key", WEATHER, Secret::new(value.into())).unwrap();
    }

    pub(super) async fn draft(&self, spec: Value) -> String {
        self.ws.stored(move |store| Ok(authorize::draft(&*store.db.write()?, "user", &spec)?.0)).await.unwrap()
    }

    pub(super) async fn redraft(&self, id: &str, spec: Value) -> i64 {
        let id = id.to_owned();
        self.ws.stored(move |store| Ok(authorize::redraft(&*store.db.write()?, &id, "user", &spec)?.version)).await.unwrap()
    }

    pub(super) async fn offer(&self, id: &str, version: i64) -> anyhow::Result<Offer> {
        let (keys, id) = (self.keys(), id.to_owned());
        self.ws.stored(move |store| authorize::offer(&*store.db.read()?, &keys, &id, version)).await
    }

    /// The user's trial of `version` from a page showing its offer now.
    pub(super) async fn try_now(&self, id: &str, version: i64) -> anyhow::Result<Trial> {
        let offer = self.offer(id, version).await?;
        schedule::trial(&self.ws, id, version, Some(scope(&offer))).await
    }

    /// The user tries `version` and enables it with its trial's ID.
    pub(super) async fn enable(&self, id: &str, version: i64) -> anyhow::Result<store::Grant> {
        let tried = self.try_now(id, version).await?;
        let trial_id = tried.trial_id.clone().unwrap_or_else(|| panic!("a trial that enables: {tried:?}"));
        let offer = self.offer(id, version).await?;
        schedule::enable(&self.ws, id, version, offer.hash, offer.targets, offer.account, Some(offer.flow_digest), Some(trial_id)).await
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

    pub(super) async fn runs(&self, id: &str) -> Vec<store::Run> {
        let id = id.to_owned();
        self.ws.stored(move |store| store::runs(&*store.db.read()?, &id)).await.unwrap()
    }

    /// Pauses a widget in the database alone, as a change Core's own pause
    /// makes, but without stopping its run: what the run guard finds.
    async fn pause_quietly(&self, id: &str) {
        let id = id.to_owned();
        self.ws.stored(move |store| store::pause(&*store.db.write()?, &id, Paused::User, None)).await.unwrap();
    }

    /// Holds Core at `at` (schedule.rs `Service::gap`).
    pub(super) fn hold_at(&self, at: &'static str) -> (tokio::sync::oneshot::Receiver<()>, tokio::sync::oneshot::Sender<()>) {
        let (reached, there) = tokio::sync::oneshot::channel();
        let (go, wait) = tokio::sync::oneshot::channel();
        self.ws.widgets.gaps.lock().unwrap().insert(at, schedule::Gap { reached, go: wait });
        (there, go)
    }

    pub(super) async fn tick(&self, now: DateTime<Utc>) -> Vec<store::Run> {
        schedule::tick(&self.ws, now, false).await.unwrap().started
    }

    pub(super) async fn settle(&self, id: &str) {
        for _ in 0..1000 {
            if self.ws.widgets.going(id).is_none() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("the run of {id} did not end");
    }

    /// Waits until the stand-in has had `n` requests on `route`.
    async fn seen(&self, route: &str, n: usize) {
        for _ in 0..500 {
            if self.count(route) >= n {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("{route} was not read {n} times");
    }

    /// A run of each due widget at `now`, to its end.
    pub(super) async fn run(&self, now: DateTime<Utc>) -> Vec<store::Run> {
        let started = self.tick(now).await;
        for run in &started {
            self.settle(&run.widget_id).await;
        }
        started
    }

    pub(super) async fn save_run_limits(&self, limits: RunLimits) {
        self.ws.stored(move |store| limits::save_run_limits(&*store.db.write()?, limits)).await.unwrap();
    }

    /// Core stops and starts again on the same folder.
    async fn restart(self) -> Lab {
        let Lab { dir, ws, server, replies } = self;
        for _ in 0..250 {
            if Arc::strong_count(&ws) == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        drop(ws);
        let ws = workspace(dir.path(), &server);
        Lab { dir, ws, server, replies }
    }
}

/// A request as the user's browser on Core's port sends it.
pub(super) async fn call(app: &Router, method: &str, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
    let request = Request::builder().method(method).uri(uri).header("host", "127.0.0.1:4317").header("x-yuzuno-client", "desktop")
        .header("content-type", "application/json").body(body.map_or_else(Body::empty, |b| Body::from(b.to_string()))).unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1 << 22).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))))
}

fn reason(run: &store::Run) -> (RunStatus, Option<&str>) {
    (run.status, run.reason.as_deref())
}

// ---- C1, C2: what drafting refuses, each with its code.

#[test]
fn c1_a_chain_parses_and_each_refusal_has_its_code() {
    let parsed = spec::parse(&chain()).unwrap();
    assert_eq!((parsed.spec, parsed.before.len(), parsed.inputs.len()), (2, 1, 1));
    let source = |url: &str| with(chain(), "/source/url", json!(url));
    let step = |url: &str| with(chain(), "/before/0/source/url", json!(url));
    let cases: Vec<(Value, &str)> = vec![
        (source("https://weather.example.test/v1/{geo.lat}/forecast?longitude={geo.lon}"), "url"),
        (step("https://{city}.example.test/v1/geocode?name=x"), "url"),
        (source("https://weather.example.test/v1/forecast?{geo.lat}=1&longitude={geo.lon}"), "url"),
        (source("https://weather.example.test/v1/forecast?latitude=x{geo.lat}&longitude={geo.lon}"), "url"),
        (source("https://weather.example.test/v1/forecast?latitude={geo.lat}x&longitude={geo.lon}"), "url"),
        (step("https://weather.example.test/v1/geocode?name={town}"), "reference"),
        (with(chain(), "/source/url", json!("https://weather.example.test/v1/forecast?latitude={geo.lat}&longitude={geo.alt}")), "reference"),
        (with(with(chain(), "/before/0/source/url", json!("https://weather.example.test/v1/geocode?name={geo.lat}")), "/inputs", json!({})),
            "reference"),
        (with(chain(), "/source/headers", json!({"accept": "{city}"})), "header"),
        (with(chain(), "/before", json!([1, 2, 3, 4, 5].map(|n| json!({"id": format!("s{n}"),
            "source": {"type":"http","url":"https://weather.example.test/v1/geocode?name={city}","headers":{},"secretHeaders":{}},
            "keep": {"lat": {"path": "/results/0/latitude", "type": "number"}}})))), "steps"),
        (with(chain(), "/before/0/cacheMinutes", json!(4)), "cache"),
        (with(chain(), "/before/0/cacheMinutes", json!(10081)), "cache"),
        (with(chain(), "/before/0/id", json!("source")), "steps"),
        (with(chain(), "/before/0/id", json!("city")), "steps"),
        (with(chain(), "/before/0/keep/lat/type", json!("date")), "keep"),
        (with(chain(), "/before/0/keep/lat/min", json!(100)), "keep"),
        (with(chain(), "/before/0/keep/lat/path", json!("results")), "keep"),
        (with(chain(), "/inputs/city", json!({"type": "text", "value": 5})), "inputs"),
        (with(chain(), "/inputs/city", json!({"type": "text", "value": "a\u{7}b"})), "inputs"),
        (with(chain(), "/spec", json!(1)), "spec_invalid"),
        (with(spec_one(), "/inputs", json!({"city": {"type": "text", "value": "Berlin"}})), "spec_invalid"),
        (with(chain(), "/before/0/keep/alt", json!({"path": "/results/0/elevation", "type": "number"})), "unused_step"),
    ];
    for (value, expected) in cases {
        assert_eq!(refusal(&value), expected, "{value}");
    }
    let mut transform = chain();
    transform["transform"] = json!({"code": "return 1"});
    assert_eq!(refusal(&transform), "transform", "a transform names its lang, fields and code");
    // Eight inputs of 128 bytes could be 3 kB once each byte is %XX.
    let mut long = chain();
    let mut query = Vec::new();
    for n in 0..6 {
        long["inputs"][format!("v{n}")] = json!({"type": "text", "value": "x", "maxLength": 128});
        query.push(format!("v{n}={{v{n}}}"));
    }
    long["before"][0]["source"]["url"] = json!(format!("https://weather.example.test/v1/geocode?name={{city}}&{}", query.join("&")));
    assert_eq!(refusal(&long), "url_too_long");
}

/// A spec 1 definition: the weather widget of slice 1c.
fn spec_one() -> Value {
    json!({"spec":1,"title":"Weather","intervalMinutes":30,"size":"small",
        "source":{"type":"http","url":"https://weather.example.test/v1/now","headers":{},"secretHeaders":{}},
        "display":{"metrics":[{"label":"Now","path":"/current/temp","unit":"°C"}],"history":{"path":"/current/temp","label":"Now"}}})
}

#[test]
fn c2_a_value_goes_back_only_to_the_host_it_came_from_and_an_input_goes_anywhere() {
    // Another host, and another name under the same domain.
    let to = |host: &str| with(chain(), "/source/url",
        json!(format!("https://{host}/v1/forecast?latitude={{geo.lat}}&longitude={{geo.lon}}")));
    assert_eq!(refusal(&to(OTHER)), "flow");
    assert_eq!(refusal(&with(to("api.example.test"), "/before/0/source/url",
        json!("https://geocode.example.test/v1/geocode?name={city}"))), "flow");
    // Through a step between on the same host: X → X → Y.
    let mut through = chain();
    through["before"] = json!([through["before"][0].clone(), {"id": "near",
        "source": {"type":"http","url":"https://weather.example.test/v1/near?lat={geo.lat}&lon={geo.lon}","headers":{},"secretHeaders":{}},
        "keep": {"station": {"path": "/station", "type": "text"}}}]);
    through["source"]["url"] = json!("https://geocode.example.test/v1/forecast?station={near.station}");
    assert_eq!(refusal(&through), "flow");
    through["source"]["url"] = json!("https://weather.example.test/v1/forecast?station={near.station}");
    spec::parse(&through).unwrap();
    // A step with no key is refused all the same: the rule is the host's.
    assert_eq!(refusal(&with(to(OTHER), "/before/0/source/secretHeaders", json!({}))), "flow");
    // An input the definition holds may go to each step.
    let mut inputs = chain();
    inputs["inputs"]["units"] = json!({"type": "text", "value": "metric"});
    inputs["source"]["url"] = json!("https://weather.example.test/v1/forecast?latitude={geo.lat}&longitude={geo.lon}&units={units}&q={city}");
    spec::parse(&inputs).unwrap();

    // Written again at run time, from a definition that bypassed its checks:
    // a value from another host, a value not there, a URL too long.
    let template = chain::Template::parse("https://weather.example.test/v1/forecast?latitude={geo.lat}", true).unwrap();
    let kept = |host: &str, value: Typed| Values::from([("geo.lat".to_owned(), Kept { value, host: host.into() })]);
    assert_eq!(template.url(&BTreeMap::new(), &kept(OTHER, Typed::Number(52.5))), Err(Fault::Flow));
    assert_eq!(template.url(&BTreeMap::new(), &Values::new()), Err(Fault::Reference));
    assert_eq!(template.url(&BTreeMap::new(), &kept(WEATHER, Typed::Text("a".repeat(3000)))), Err(Fault::UrlTooLong));
    assert_eq!(template.url(&BTreeMap::new(), &kept(WEATHER, Typed::Number(52.5))).unwrap(),
        "https://weather.example.test/v1/forecast?latitude=52.5");
}

// ---- C3: spec 1 as it was.

#[tokio::test(flavor = "multi_thread")]
async fn c3_a_spec_1_definition_keeps_its_digest_offer_trial_and_enable() {
    assert_eq!(store::canonical(&spec_one()), r#"{"display":{"history":{"label":"Now","path":"/current/temp"},"metrics":[{"label":"Now","path":"/current/temp","unit":"°C"}]},"intervalMinutes":30,"size":"small","source":{"headers":{},"secretHeaders":{},"type":"http","url":"https://weather.example.test/v1/now"},"spec":1,"title":"Weather"}"#);
    assert_eq!(store::digest(&spec_one()), "192b4215e02a99291308586bfe83b5653d2edbddaaf039703a34ca17e06fb35e");
    let lab = lab().await;
    lab.reply("/v1/now", Reply::Ok(json!({"current": {"temp": 4.0}})));
    let app = server::router(lab.ws.clone(), lab.ws.data_dir.join("assets"));
    let id = lab.draft(spec_one()).await;
    let offer = lab.offer(&id, 1).await.unwrap();
    assert_eq!((offer.targets.clone(), offer.account.as_str(), offer.requests_per_day, offer.steps.len(), offer.transform.clone()),
        (vec![WEATHER.to_owned()], "", 48, 1, None));
    // T7: an older page's trial ({} or no body) and its four-field enable, as always.
    for body in [Some(json!({})), None] {
        let (status, tried) = call(&app, "POST", &format!("/api/widgets/{id}/versions/1/trial"), body).await;
        assert_eq!((status, tried["ok"].clone(), tried.get("trialId").cloned()), (StatusCode::OK, json!(true), None), "{tried}");
    }
    let wrong = json!({"version": 1, "hash": offer.hash, "targets": offer.targets, "account": offer.account, "flowDigest": "0".repeat(64)});
    let (status, refused) = call(&app, "POST", &format!("/api/widgets/{id}/enable"), Some(wrong)).await;
    assert_eq!((status, refused["error"].clone()), (StatusCode::CONFLICT, json!("offer_changed")), "a flowDigest given is its own");
    let approval = json!({"version": 1, "hash": offer.hash, "targets": offer.targets, "account": offer.account});
    let (status, enabled) = call(&app, "POST", &format!("/api/widgets/{id}/enable"), Some(approval)).await;
    assert_eq!(status, StatusCode::OK, "{enabled}");
    assert_eq!(lab.run(Utc::now()).await.len(), 1);
    assert_eq!(lab.history(&id).await, [4.0]);
    assert_eq!(lab.count("/v1/now"), 3);
}

// ---- C4: the offer.

#[tokio::test(flavor = "multi_thread")]
async fn c4_the_offer_shows_each_step_what_it_sends_and_keeps_and_how_many_requests() {
    let lab = lab().await;
    let id = lab.draft(chain()).await;
    let offer = lab.offer(&id, 1).await.unwrap();
    let shown = json!(offer);
    assert_eq!((shown["targets"].clone(), shown["account"].clone(), shown["transform"].clone()), (json!([WEATHER]), json!(""), Value::Null));
    assert_eq!(shown["steps"], json!([
        {"id": "geo", "host": WEATHER, "path": "/v1/geocode", "slots": [],
            "sends": [{"param": "name", "from": "inputs.city", "value": "Berlin"}, {"param": "count", "value": "1"}],
            "keeps": [{"name": "lat", "type": "number", "min": -90, "max": 90}, {"name": "lon", "type": "number", "min": -180, "max": 180}],
            "cacheMinutes": 1440},
        {"id": "source", "host": WEATHER, "path": "/v1/forecast", "slots": [],
            "sends": [{"param": "latitude", "from": "geo.lat"}, {"param": "longitude", "from": "geo.lon"},
                {"param": "current", "value": "temperature_2m"}]}]));
    assert_eq!(shown["requests"], json!({"scheduledExpected": 49, "scheduledMax": 96, "perTrial": 2, "perRefresh": 2}));
    assert_eq!(shown["requestsPerDay"], json!(96));
    assert_eq!(offer.flow_digest.len(), 64);
    // The same definition written with its keys in another order: the same digests.
    let reordered: Value = serde_json::from_str(&format!(r#"{{"display":{},"source":{},"before":{},"inputs":{},"size":"small",
        "intervalMinutes":30,"title":"Weather by city","spec":2}}"#, chain()["display"], chain()["source"], chain()["before"],
        chain()["inputs"])).unwrap();
    let again = lab.draft(reordered).await;
    let other = lab.offer(&again, 1).await.unwrap();
    assert_eq!((other.hash, other.flow_digest.clone()), (offer.hash.clone(), offer.flow_digest.clone()));
    // Another city, another flow; a key set again, another account and flow.
    let berlin = lab.draft(chain_of("Paris")).await;
    assert_ne!(lab.offer(&berlin, 1).await.unwrap().flow_digest, offer.flow_digest);
    let id = lab.draft(keyed()).await;
    lab.set_key("weather-demo-key-one");
    let first = lab.offer(&id, 1).await.unwrap();
    assert_eq!(json!(first)["steps"][0]["slots"], json!(["weather-key"]));
    lab.set_key("weather-demo-key-two");
    let second = lab.offer(&id, 1).await.unwrap();
    assert_ne!((first.account, first.flow_digest), (second.account, second.flow_digest));
}

// ---- C5, C14: two steps, on schedule, with no page and no Agent.

#[tokio::test(flavor = "multi_thread")]
async fn c5_c14_a_chain_reads_its_steps_in_order_with_its_values_written_exactly() {
    let lab = lab().await;
    let id = lab.draft(chain_of("Zürich & Co/#1 x")).await;
    lab.enable(&id, 1).await.unwrap();
    let before = {
        let db = lab.ws.store.db.read().unwrap();
        super::tests::dump(&db, false)
    };
    let now = Utc::now();
    assert_eq!(lab.run(now).await.len(), 1);
    // The trial read each step once; the run once more.
    assert_eq!(lab.sent(GEO), ["/v1/geocode?name=Z%C3%BCrich%20%26%20Co%2F%231%20x&count=1"; 2]);
    assert_eq!(lab.sent(FORECAST), ["/v1/forecast?latitude=52.52&longitude=13.41&current=temperature_2m"; 2]);
    let first = lab.snapshot(&id).await.unwrap();
    assert_eq!(lab.history(&id).await, [6.5]);
    lab.reply(FORECAST, Reply::Ok(forecast(7.0)));
    assert_eq!(lab.run(now + Span::minutes(30)).await.len(), 1);
    let second = lab.snapshot(&id).await.unwrap();
    assert!(second.observed_at > first.observed_at, "it read again");
    assert_eq!(lab.history(&id).await, [6.5, 7.0]);
    assert_eq!((lab.count(GEO), lab.count(FORECAST)), (2, 3), "the place kept for a day; the forecast read each slot");
    // C14: no message, Turn, Agent, Brief version or unread: every other table as it was.
    let db = lab.ws.store.db.read().unwrap();
    assert_eq!(super::tests::dump(&db, false), before);
}

// ---- C6: each step is checked as any read is.

#[tokio::test(flavor = "multi_thread")]
async fn c6_each_step_is_checked_and_a_failure_names_its_step() {
    let lab = lab().await;
    let inner = lab.draft(serde_json::from_str(&chain().to_string().replace(WEATHER, INNER)).unwrap()).await;
    lab.ws.stored({
        let inner = inner.clone();
        move |store| {
            let db = store.db.write()?;
            let version = store::version(&db, &inner, 1)?.unwrap();
            store::enable(&db, &inner, &store::Authorization { version: 1, hash: &version.hash, targets: &[INNER.to_owned()], account: "" })
        }
    })
    .await
    .unwrap();
    lab.run(Utc::now()).await;
    assert_eq!(lab.widget(&inner).await.last_error.as_deref(), Some("destination_refused@geo"));
    assert_eq!(lab.server.requests().len(), 0, "no step was sent");

    let id = lab.draft(chain()).await;
    lab.enable(&id, 1).await.unwrap();
    lab.reply(GEO, Reply::Redirect);
    lab.run(Utc::now() + Span::minutes(30)).await;
    assert_eq!(lab.widget(&id).await.last_error.as_deref(), Some("redirect_refused@geo"));
    assert_eq!(lab.count(FORECAST), 1, "only the trial's");

    // A number written longer than 32 characters is not sent.
    let tiny = lab.draft(with(chain(), "/before/0/cacheMinutes", json!(5))).await;
    lab.reply(GEO, Reply::Ok(json!({"results": [{"latitude": 1.2345678901234567e-30, "longitude": 13.41}]})));
    let tried = lab.try_now(&tiny, 1).await.unwrap();
    assert_eq!((tried.ok, tried.error.as_deref(), tried.trial_id.as_ref()), (false, Some("keep_format"), None));
    assert_eq!(lab.count(FORECAST), 1);
}

// ---- C7, C8: what reads share, and what a cache keeps apart.

#[tokio::test(flavor = "multi_thread")]
async fn c7_reads_of_one_request_share_its_answer_but_each_keeps_its_own_values() {
    let lab = lab().await;
    let a = lab.draft(chain()).await;
    let b = lab.draft(with(chain(), "/before/0/keep/lat", json!({"path": "/results/0/latitude", "type": "text"}))).await;
    lab.enable(&a, 1).await.unwrap();
    let tried = lab.try_now(&b, 1).await.unwrap();
    assert_eq!((tried.error.as_deref(), tried.steps[0].error.as_deref()), (Some("keep_type@geo"), Some("keep_type")));
    // Enabled as a newer page would, to run beside the other.
    lab.ws.stored({
        let b = b.clone();
        move |store| {
            let db = store.db.write()?;
            let version = store::version(&db, &b, 1)?.unwrap();
            store::enable(&db, &b, &store::Authorization { version: 1, hash: &version.hash, targets: &[WEATHER.to_owned()], account: "" })
        }
    })
    .await
    .unwrap();
    let geo_before = lab.count(GEO);
    lab.reply(GEO, Reply::Slow(geo(), 600));
    lab.run(Utc::now()).await;
    assert_eq!(lab.count(GEO), geo_before + 1, "one request for both");
    assert!(lab.snapshot(&a).await.is_some());
    let (wa, wb) = (lab.widget(&a).await, lab.widget(&b).await);
    assert_eq!((wa.failures, wb.failures, wb.last_error.as_deref()), (0, 1, Some("keep_type@geo")));
}

#[tokio::test(flavor = "multi_thread")]
async fn c8_cached_values_are_kept_apart_and_go_with_their_grant_epoch_and_mapping() {
    let lab = lab().await;
    let a = lab.draft(chain()).await;
    lab.enable(&a, 1).await.unwrap();
    let t = Utc::now();
    let slot = |n: i64| t + Span::minutes(30 * n);
    let geo_of = |lab: &Lab| lab.count(GEO);
    assert_eq!(geo_of(&lab), 1, "the trial reads every step and keeps nothing");
    assert_eq!(lab.ws.widgets.kept_count(), 0);
    lab.run(slot(0)).await;
    assert_eq!((geo_of(&lab), lab.ws.widgets.kept_count()), (2, 1));
    lab.run(slot(1)).await;
    assert_eq!((geo_of(&lab), lab.count(FORECAST)), (2, 3), "within its cacheMinutes the place is not asked again");
    // A refresh the user asks for reads every step.
    schedule::refresh_now(&lab.ws, &a).await.unwrap();
    lab.settle(&a).await;
    assert_eq!(geo_of(&lab), 3);
    lab.ws.widgets.age_kept(Duration::from_secs(1441 * 60));
    lab.run(slot(2)).await;
    assert_eq!(geo_of(&lab), 4, "after it");
    // Another mapping of the same request never reads them.
    let b = lab.draft(with(chain(), "/before/0/keep/lat/min", json!(-80))).await;
    lab.enable(&b, 1).await.unwrap();
    let geo_now = geo_of(&lab);
    lab.run(slot(3)).await;
    assert_eq!(geo_of(&lab), geo_now + 1, "b read it; a used its own");
    // Paused and resumed: another epoch.
    schedule::pause(&lab.ws, &a).await.unwrap();
    schedule::resume(&lab.ws, &a).await.unwrap();
    let geo_now = geo_of(&lab);
    lab.run(slot(4)).await;
    assert_eq!(geo_of(&lab), geo_now + 1, "a read it again; b used its own");
    // Another version: another grant.
    let v2 = lab.redraft(&a, chain_of("Berlin, DE")).await;
    lab.enable(&a, v2).await.unwrap();
    let geo_now = geo_of(&lab);
    lab.run(slot(5)).await;
    assert_eq!(geo_of(&lab), geo_now + 1);
    // A trial neither reads nor keeps them.
    let kept = lab.ws.widgets.kept_count();
    lab.try_now(&a, v2).await.unwrap();
    assert_eq!((geo_of(&lab), lab.ws.widgets.kept_count()), (geo_now + 2, kept));
    // Deleted: its values go; a Core that starts again has none.
    schedule::delete(&lab.ws, &a).await.unwrap();
    assert_eq!(lab.ws.widgets.kept_count(), kept - 1);
    let lab = lab.restart().await;
    assert_eq!(lab.ws.widgets.kept_count(), 0);
    let geo_now = geo_of(&lab);
    lab.run(slot(6)).await;
    assert_eq!(geo_of(&lab), geo_now + 1);
}

// ---- C9, C10, C11: what a source asks, and the run's own bounds.

#[tokio::test(flavor = "multi_thread")]
async fn c9_a_wait_a_step_is_asked_for_holds_for_every_widget_that_sends_it() {
    let lab = lab().await;
    let (a, b, c) = (lab.draft(chain()).await, lab.draft(chain()).await, lab.draft(chain()).await);
    for id in [&a, &b, &c] {
        lab.enable(id, 1).await.unwrap();
    }
    lab.reply(GEO, Reply::Limited(2));
    let geo_before = lab.count(GEO);
    let one = schedule::tick(&lab.ws, Utc::now(), false).await.unwrap().started;
    assert_eq!(one.len(), 3);
    for id in [&a, &b, &c] {
        lab.settle(id).await;
    }
    assert_eq!(lab.count(GEO), geo_before + 1, "one 429, then nothing more is sent");
    let errors: Vec<Option<String>> = futures_util::future::join_all([&a, &b, &c].map(|id| lab.widget(id))).await.into_iter()
        .map(|widget| widget.last_error).collect();
    assert!(errors.iter().all(|e| matches!(e.as_deref(), Some("rate_limited_429@geo" | "rate_limited@geo"))), "{errors:?}");
    assert_eq!(code(&schedule::refresh_now(&lab.ws, &a).await.unwrap_err()), "rate_limited");
    // Once the wait is over, each reads again.
    lab.reply(GEO, Reply::Ok(geo()));
    tokio::time::sleep(Duration::from_millis(2200)).await;
    lab.run(Utc::now() + Span::minutes(2)).await;
    for id in [&a, &b, &c] {
        assert!(lab.snapshot(id).await.is_some(), "{id}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn c10_a_step_refused_its_key_pauses_the_widget_naming_the_step() {
    let lab = lab().await;
    let id = lab.draft(chain()).await;
    lab.enable(&id, 1).await.unwrap();
    lab.reply(GEO, Reply::Status(401));
    lab.run(Utc::now()).await;
    let widget = lab.widget(&id).await;
    assert_eq!((widget.state, widget.paused, widget.last_error.as_deref()), (State::Paused, Some(Paused::Auth), Some("auth_401@geo")));
    assert_eq!(lab.count(FORECAST), 1, "only the trial's");
}

#[tokio::test(flavor = "multi_thread")]
async fn c11_a_run_is_bounded_in_steps_bytes_and_time_and_a_value_not_kept_pauses_after_three() {
    let lab = lab().await;
    let id = lab.draft(chain()).await;
    lab.enable(&id, 1).await.unwrap();
    let t = Utc::now();
    lab.reply(GEO, Reply::Ok(json!({"results": []})));
    lab.run(t).await;
    assert_eq!(lab.widget(&id).await.last_error.as_deref(), Some("keep_missing@geo"));
    lab.reply(GEO, Reply::Ok(json!({"results": [{"latitude": "north", "longitude": 13.41}]})));
    lab.run(t + Span::hours(2)).await;
    assert_eq!(lab.widget(&id).await.last_error.as_deref(), Some("keep_type@geo"));
    lab.reply(GEO, Reply::Ok(json!({"results": [{"latitude": 91.0, "longitude": 13.41}]})));
    lab.run(t + Span::hours(4)).await;
    let widget = lab.widget(&id).await;
    assert_eq!((widget.state, widget.paused, widget.failures), (State::Paused, Some(Paused::Failing), 3), "out of range is no value");
    assert_eq!(lab.count(FORECAST), 1, "only the trial's");

    // More steps than the user's maxSteps; more bytes than maxRunKiB; longer than runTimeoutSeconds.
    lab.reply(GEO, Reply::Ok(geo()));
    let bounded = lab.draft(chain()).await;
    lab.enable(&bounded, 1).await.unwrap();
    let t = Utc::now();
    lab.save_run_limits(RunLimits { max_steps: 1, ..RunLimits::default() }).await;
    lab.run(t).await;
    assert_eq!(lab.widget(&bounded).await.last_error.as_deref(), Some("steps"));
    lab.save_run_limits(RunLimits { version: 1, max_run_kib: 256, ..RunLimits::default() }).await;
    let padding = "x".repeat(150 * 1024);
    lab.reply(GEO, Reply::Ok(json!({"results": [{"latitude": 52.52, "longitude": 13.41}], "padding": padding})));
    lab.reply(FORECAST, Reply::Ok(json!({"current": {"temperature_2m": 6.5}, "padding": padding})));
    lab.run(t + Span::hours(1)).await;
    assert_eq!(lab.widget(&bounded).await.last_error.as_deref(), Some("run_too_large"));
    lab.save_run_limits(RunLimits { version: 2, run_timeout_seconds: 10, ..RunLimits::default() }).await;
    // The place is cached from the read before: the forecast alone outlasts the run.
    lab.reply(FORECAST, Reply::Slow(forecast(6.5), 11_000));
    lab.run(t + Span::hours(3)).await;
    assert_eq!(lab.widget(&bounded).await.last_error.as_deref(), Some("run_timeout"));
}

// ---- C12: the run guard.

#[tokio::test(flavor = "multi_thread")]
async fn c12_a_run_checks_its_widget_grant_and_keys_before_each_request_and_each_cached_value() {
    let lab = lab().await;
    // (a) Paused while its first step waits for its turn: nothing is sent.
    let id = lab.draft(chain()).await;
    lab.enable(&id, 1).await.unwrap();
    let sent = lab.server.requests().len();
    let (there, go) = lab.hold_at("turn");
    lab.tick(Utc::now()).await;
    there.await.unwrap();
    lab.pause_quietly(&id).await;
    go.send(()).unwrap();
    lab.settle(&id).await;
    assert_eq!(lab.server.requests().len(), sent, "(a) no step sent");
    assert_eq!(reason(&lab.runs(&id).await[0]), (RunStatus::Cancelled, Some(store::PAUSED)));
    schedule::delete(&lab.ws, &id).await.unwrap();

    // (b) Another version enabled while its first step is under way: its second is never sent, nothing written.
    let id = lab.draft(chain()).await;
    lab.enable(&id, 1).await.unwrap();
    let forecasts = lab.count(FORECAST);
    lab.reply(GEO, Reply::Slow(geo(), 600));
    let geos = lab.count(GEO);
    lab.tick(Utc::now()).await;
    lab.seen(GEO, geos + 1).await;
    let wid = id.clone();
    lab.ws.stored(move |store| {
        let db = store.db.write()?;
        let version = store::add_version(&db, &wid, "user", &chain_of("Paris"))?;
        store::enable(&db, &wid, &store::Authorization { version: version.version, hash: &version.hash, targets: &[WEATHER.to_owned()],
            account: "" })
    })
    .await
    .unwrap();
    lab.settle(&id).await;
    assert_eq!((lab.count(FORECAST), lab.snapshot(&id).await.is_none()), (forecasts, true), "(b)");
    lab.reply(GEO, Reply::Ok(geo()));
    schedule::delete(&lab.ws, &id).await.unwrap();

    // (c) A key set again between its steps: the second is never sent, and the widget pauses.
    lab.set_key("weather-demo-key-one");
    let id = lab.draft(keyed()).await;
    lab.enable(&id, 1).await.unwrap();
    let forecasts = lab.count(FORECAST);
    lab.reply(GEO, Reply::Slow(geo(), 600));
    let geos = lab.count(GEO);
    lab.tick(Utc::now()).await;
    lab.seen(GEO, geos + 1).await;
    lab.set_key("weather-demo-key-two");
    lab.settle(&id).await;
    let widget = lab.widget(&id).await;
    assert_eq!(lab.count(FORECAST), forecasts, "(c)");
    assert_eq!((widget.state, widget.paused, widget.last_error.as_deref()), (State::Paused, Some(Paused::Auth), Some("secret_changed")));
    schedule::delete(&lab.ws, &id).await.unwrap();

    // (d) Paused after it joined another widget's request: it goes no further.
    let a = lab.draft(chain()).await;
    let b = lab.draft(with(chain(), "/source/url",
        json!("https://weather.example.test/v1/forecast2?latitude={geo.lat}&longitude={geo.lon}"))).await;
    lab.reply(GEO, Reply::Ok(geo()));
    lab.enable(&a, 1).await.unwrap();
    lab.enable(&b, 1).await.unwrap();
    let (forecasts, seconds) = (lab.count(FORECAST), lab.count("/v1/forecast2"));
    lab.reply(GEO, Reply::Slow(geo(), 800));
    let geos = lab.count(GEO);
    let started = lab.tick(Utc::now()).await;
    assert!(started.iter().any(|run| run.widget_id == a) && started.iter().any(|run| run.widget_id == b));
    lab.seen(GEO, geos + 1).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    lab.pause_quietly(&b).await;
    lab.settle(&a).await;
    lab.settle(&b).await;
    assert_eq!((lab.count(GEO), lab.count(FORECAST), lab.count("/v1/forecast2")), (geos + 1, forecasts + 1, seconds), "(d)");
    schedule::delete(&lab.ws, &a).await.unwrap();
    schedule::delete(&lab.ws, &b).await.unwrap();

    // (e) Paused before it uses a cached value: it uses none and sends nothing.
    lab.reply(GEO, Reply::Ok(geo()));
    let id = lab.draft(chain()).await;
    lab.enable(&id, 1).await.unwrap();
    let t = Utc::now() + Span::minutes(30);
    lab.run(t).await;
    let (sent, hits) = (lab.server.requests().len(), lab.ws.widgets.cache_hits.load(Ordering::SeqCst));
    let (there, go) = lab.hold_at("step");
    lab.tick(t + Span::minutes(30)).await;
    there.await.unwrap();
    lab.pause_quietly(&id).await;
    go.send(()).unwrap();
    lab.settle(&id).await;
    assert_eq!((lab.server.requests().len(), lab.ws.widgets.cache_hits.load(Ordering::SeqCst)), (sent, hits), "(e)");
}

/// `chain`, its first step sending the key in slot `weather-key`, and its
/// source the key in `source_key` or none.
fn keyed_first(source_key: Option<&str>) -> Value {
    let mut spec = chain();
    spec["before"][0]["source"]["secretHeaders"] = json!({"x-api-key": "weather-key"});
    if let Some(slot) = source_key {
        spec["source"]["secretHeaders"] = json!({"x-api-key": slot});
    }
    spec
}

/// The lead's review of #1227 ① (design r2 §5.2, T5): a trial goes on only
/// while every key of its chain is the version tried, though each step sends
/// only its own. Here only the first step sends a key, and the source sends
/// none or another one: the first step's key set again while it is under
/// way stops the source before it is sent, and the trial is stale, with no
/// ID.
#[tokio::test(flavor = "multi_thread")]
async fn t5_an_earlier_steps_key_set_again_stops_a_trials_later_step_that_sends_another_key_or_none() {
    let lab = lab().await;
    lab.keys().put("forecast-key", WEATHER, Secret::new("forecast-demo-key".into())).unwrap();
    for source_key in [None, Some("forecast-key")] {
        lab.set_key("weather-demo-key-one");
        lab.reply(GEO, Reply::Slow(geo(), 600));
        let id = lab.draft(keyed_first(source_key)).await;
        let offer = lab.offer(&id, 1).await.unwrap();
        let (forecasts, geos) = (lab.count(FORECAST), lab.count(GEO));
        let (ws, wid, body) = (lab.ws.clone(), id.clone(), scope(&offer));
        let trying = tokio::spawn(async move { schedule::trial(&ws, &wid, 1, Some(body)).await });
        lab.seen(GEO, geos + 1).await;
        lab.set_key("weather-demo-key-two");
        let tried = trying.await.unwrap().unwrap();
        assert_eq!(lab.count(FORECAST), forecasts, "{source_key:?}: the trial's source was never sent");
        assert_eq!((tried.ok, tried.stale, tried.trial_id.as_ref(), tried.error.as_deref()), (false, true, None, Some("offer_changed")),
            "{source_key:?}: {tried:?}");
        schedule::delete(&lab.ws, &id).await.unwrap();
    }
}

/// The same for a run (C12 (c), the lead's review of #1227 ①): the source
/// is never sent, nothing is written, and the widget pauses for its key.
#[tokio::test(flavor = "multi_thread")]
async fn c12_an_earlier_steps_key_set_again_stops_a_runs_later_step_that_sends_another_key_or_none() {
    let lab = lab().await;
    lab.keys().put("forecast-key", WEATHER, Secret::new("forecast-demo-key".into())).unwrap();
    for source_key in [None, Some("forecast-key")] {
        lab.set_key("weather-demo-key-one");
        lab.reply(GEO, Reply::Ok(geo()));
        let id = lab.draft(keyed_first(source_key)).await;
        lab.enable(&id, 1).await.unwrap();
        let forecasts = lab.count(FORECAST);
        lab.reply(GEO, Reply::Slow(geo(), 600));
        let geos = lab.count(GEO);
        lab.tick(Utc::now()).await;
        lab.seen(GEO, geos + 1).await;
        lab.set_key("weather-demo-key-two");
        lab.settle(&id).await;
        let widget = lab.widget(&id).await;
        assert_eq!(lab.count(FORECAST), forecasts, "{source_key:?}: the run's source was never sent");
        assert!(lab.snapshot(&id).await.is_none(), "{source_key:?}: nothing written");
        assert_eq!((widget.state, widget.paused, widget.last_error.as_deref()), (State::Paused, Some(Paused::Auth), Some("secret_changed")),
            "{source_key:?}");
        schedule::delete(&lab.ws, &id).await.unwrap();
    }
}

/// The lead's review of #1227 (15987; design r2 §3.5, the write): a run's
/// answer is written only while every key of its grant is still the version
/// granted. Held where it writes (`commit`), its last request sent and
/// answered, a key of the grant set again or removed meanwhile (the
/// source's, or one only the first step sends) leaves the snapshot, the
/// history and the slots done as they were, and pauses the widget for its
/// key. A key of a slot the grant does not name changes nothing: the run
/// writes as always.
#[tokio::test(flavor = "multi_thread")]
async fn c12_a_key_set_again_or_removed_before_a_run_writes_leaves_what_it_showed_and_pauses_it() {
    let lab = lab().await;
    let cases: [(Option<&str>, &str, bool, Option<&str>); 4] = [
        (Some("forecast-key"), "forecast-key", false, Some("secret_changed")),
        (None, "weather-key", false, Some("secret_changed")),
        (Some("forecast-key"), "forecast-key", true, Some("secret_missing")),
        (None, "other-key", false, None),
    ];
    for (source_key, slot, removed, paused) in cases {
        let case = format!("{slot} {}", if removed { "removed" } else { "set again" });
        lab.set_key("weather-demo-key-one");
        lab.keys().put("forecast-key", WEATHER, Secret::new("forecast-demo-key-one".into())).unwrap();
        lab.reply(GEO, Reply::Ok(geo()));
        lab.reply(FORECAST, Reply::Ok(forecast(6.5)));
        let id = lab.draft(keyed_first(source_key)).await;
        let grant = lab.enable(&id, 1).await.unwrap();
        let t = Utc::now();
        lab.run(t).await;
        let (shown, done) = (lab.snapshot(&id).await.unwrap(), lab.done_through(&grant.id).await);
        assert_eq!((lab.history(&id).await, done.is_some()), (vec![6.5], true), "{case}");

        lab.reply(FORECAST, Reply::Ok(forecast(7.0)));
        let forecasts = lab.count(FORECAST);
        let (there, go) = lab.hold_at("commit");
        lab.tick(t + Span::minutes(30)).await;
        there.await.unwrap();
        assert_eq!(lab.count(FORECAST), forecasts + 1, "{case}: its source was answered");
        if removed {
            lab.keys().remove(slot).unwrap();
        } else {
            lab.keys().put(slot, WEATHER, Secret::new("weather-demo-key-two".into())).unwrap();
        }
        go.send(()).unwrap();
        lab.settle(&id).await;
        let widget = lab.widget(&id).await;
        match paused {
            Some(reason) => {
                assert_eq!((widget.state, widget.paused, widget.last_error.as_deref()), (State::Paused, Some(Paused::Auth), Some(reason)),
                    "{case}");
                assert_eq!(lab.snapshot(&id).await.as_ref(), Some(&shown), "{case}: what it showed stays");
                assert_eq!(lab.history(&id).await, [6.5], "{case}");
                assert_eq!(lab.done_through(&grant.id).await, done, "{case}: no slot is done by it");
            }
            None => {
                assert_eq!((widget.state, widget.last_error), (State::Active, None), "{case}");
                assert_eq!(lab.history(&id).await, [6.5, 7.0], "{case}");
                assert!(lab.done_through(&grant.id).await > done, "{case}");
            }
        }
        schedule::delete(&lab.ws, &id).await.unwrap();
    }
}

impl Lab {
    async fn done_through(&self, grant_id: &str) -> Option<String> {
        let grant_id = grant_id.to_owned();
        self.ws.stored(move |store| store::done_through(&*store.db.read()?, &grant_id)).await.unwrap()
    }
}

// ---- A later Core's definition with a transform (design r2 §8, 2-4's way back).

impl Lab {
    /// `definition` kept as widget `id`'s next version and enabled as a
    /// later Core would have, before a rollback to this one: never checked
    /// by this Core, granted the host it names, and due at once. Its version.
    pub(super) async fn kept_and_enabled(&self, id: &str, definition: Value) -> i64 {
        let id = id.to_owned();
        self.ws.stored(move |store| {
            let db = store.db.write()?;
            let version = store::add_version(&db, &id, "user", &definition)?;
            let targets = vec![WEATHER.to_owned()];
            store::enable(&db, &id, &store::Authorization { version: version.version, hash: &version.hash, targets: &targets, account: "" })?;
            Ok(version.version)
        })
        .await
        .unwrap()
    }

    /// What that later Core showed of it: a good read of its own, by hand,
    /// so that the slot due now is still to read.
    async fn shown_by_a_later_core(&self, id: &str) -> store::Snapshot {
        let wid = id.to_owned();
        self.ws.stored(move |store| {
            let db = store.db.write()?;
            let run = store::start_run(&db, &wid, "manual-later", store::Trigger::Manual, 0)?.unwrap();
            let outcome = store::Outcome::Ok { observed_at: crate::model::now(), body: json!({"root": "m", "elements": {}}), point: Some(4.5) };
            store::commit(&db, &run.id, outcome, 288, &store::Then::default())?;
            Ok(())
        })
        .await
        .unwrap();
        self.snapshot(id).await.unwrap()
    }
}

/// The lead's review of #1227 ②, as PR 2-4 reads it (design r2 §4.10, X9):
/// a spec 2 definition with a transform is drafted and read, and runs only
/// where transforms may run. Enabled where they could (here, as a later
/// Core would have before a rollback, before the platform was closed, or
/// before the user turned transforms off), it pauses as failing at its first
/// run (`transforms_off`), sending nothing, starting nothing and keeping its
/// last good read; no later look starts it, and resuming or trying it is
/// refused. A transform no Core keeps (on spec 1, not an object, or with the
/// rest of its definition refused) is a definition refused as it is: tried
/// again after a minute (`core_error`), never taken for a later one.
#[tokio::test(flavor = "multi_thread")]
async fn a_transform_enabled_where_the_platform_is_closed_pauses_at_once_sends_nothing_and_keeps_the_last_read() {
    let lab = lab().await;
    lab.ws.widgets.set_platform(false);
    a_transform_enabled_where_none_may_run(lab).await;
}

/// The same with the platform open and the user's switch off: no runner is
/// read or started (this lab has none to check).
#[tokio::test(flavor = "multi_thread")]
async fn a_transform_enabled_where_transforms_are_off_pauses_at_once_sends_nothing_and_keeps_the_last_read() {
    let lab = lab().await;
    lab.ws.widgets.set_platform(true);
    let now = lab.ws.stored(|store| limits::run_limits(&*store.db.read()?)).await.unwrap();
    let changes = json!({"version": now.version, "transforms": "off"}).as_object().unwrap().clone();
    assert!(!schedule::save_run_limits(&lab.ws, changes).await.unwrap().transforms_on());
    a_transform_enabled_where_none_may_run(lab).await;
}

async fn a_transform_enabled_where_none_may_run(lab: Lab) {
    let transform = json!({"lang": "js", "fields": {"temp": {"path": "/current/temperature_2m"}},
        "code": "function transform({temp}) { return {metrics: [{label: 'Now', value: temp}]}; }"});
    let coded = with(with(chain(), "/transform", transform.clone()), "/display", json!({}));
    let refused = [
        with(spec_one(), "/transform", transform.clone()),
        with(chain(), "/transform", json!("return 1")),
        with(coded.clone(), "/title", json!("")),
        with(coded.clone(), "/source/url", json!("https://geocode.example.test/v1/forecast?latitude={geo.lat}&longitude={geo.lon}")),
    ];

    let id = lab.draft(chain()).await;
    let version = lab.kept_and_enabled(&id, coded.clone()).await;
    let shown = lab.shown_by_a_later_core(&id).await;
    let sent = lab.server.requests().len();
    let now = Utc::now();
    assert_eq!(lab.run(now).await.len(), 1, "due at once");
    let widget = lab.widget(&id).await;
    assert_eq!((widget.state, widget.paused, widget.last_error.as_deref()), (State::Paused, Some(Paused::Failing), Some("transforms_off")));
    assert_eq!(widget.grant.as_ref().map(|grant| grant.version), Some(version));
    assert_eq!(lab.server.requests().len(), sent, "nothing sent");
    assert_eq!(lab.snapshot(&id).await.as_ref(), Some(&shown), "its last good read stays");
    assert!(lab.tick(now + Span::days(1)).await.is_empty(), "no later look starts it");
    assert_eq!(code(&schedule::resume(&lab.ws, &id).await.unwrap_err()), "transforms_off");
    let offer = lab.offer(&id, version).await.unwrap();
    assert_eq!(code(&schedule::trial(&lab.ws, &id, version, Some(scope(&offer))).await.unwrap_err()), "transforms_off");
    assert_eq!(lab.server.requests().len(), sent, "nothing sent");
    // The user's way back: enabling a version that runs no code.
    lab.enable(&id, 1).await.unwrap();
    lab.run(Utc::now()).await;
    assert_eq!((lab.widget(&id).await.state, lab.widget(&id).await.last_error), (State::Active, None));

    for value in &refused {
        let id = lab.draft(chain()).await;
        lab.kept_and_enabled(&id, value.clone()).await;
        let sent = lab.server.requests().len();
        lab.run(Utc::now()).await;
        let widget = lab.widget(&id).await;
        assert_eq!((widget.state, widget.paused, widget.last_error.as_deref()), (State::Active, None, Some("core_error")), "{value}");
        assert_eq!(lab.server.requests().len(), sent, "{value}");
        schedule::delete(&lab.ws, &id).await.unwrap();
    }

    // Drafting keeps a transform and refuses each of the others; none is a later Core's.
    assert!(spec::parse(&coded).is_ok());
    for value in &refused {
        assert!(!spec::parse(value).unwrap_err().is::<spec::Unsupported>(), "{value}");
    }
}

// ---- C13: the canary key.

async fn agent(ws: &Workspace, id: &str) {
    let detail: AgentDetail = serde_json::from_value(json!({
        "agent": {"id": id, "name": id, "cwd": "/tmp", "model": "test", "color": "sage", "threadId": null, "status": "offline",
            "createdAt": "2026-12-23T00:00:00Z", "updatedAt": "2026-12-23T00:00:00Z", "unreadCount": 0, "pendingCount": 0,
            "lastMessage": null, "lastSeq": 0, "reviewedSeq": 0, "error": null},
        "turns": [], "pending": [], "artifacts": []
    }))
    .unwrap();
    ws.store.insert(&detail).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn c13_a_key_goes_only_in_its_header_to_its_host_and_nowhere_else() {
    let lab = lab().await;
    lab.set_key(CANARY);
    let echoing = json!({"results": [{"latitude": 52.52, "longitude": 13.41}], "echo": CANARY});
    lab.reply(GEO, Reply::Ok(echoing));
    let app = server::router(lab.ws.clone(), lab.ws.data_dir.join("assets"));
    let id = lab.draft(keyed()).await;
    lab.enable(&id, 1).await.unwrap();
    lab.run(Utc::now()).await;
    assert!(lab.snapshot(&id).await.is_some());
    // A step that keeps what echoes it keeps nothing: the answer has it redacted.
    let keeps = lab.draft(with(keyed(), "/before/0/keep/lat", json!({"path": "/echo", "type": "text"}))).await;
    let tried = lab.try_now(&keeps, 1).await.unwrap();
    assert_eq!((tried.error.as_deref(), tried.steps[0].answer.as_ref().unwrap()["echo"].clone()),
        (Some("keep_type@geo"), json!("[redacted]")));
    // It went in its header alone, to its host alone.
    let heads = lab.server.requests();
    assert!(!heads.is_empty());
    for head in &heads {
        let mut lines = head.lines();
        assert!(!lines.next().unwrap().contains(CANARY), "never in a URL: {head}");
        let host = head.lines().find_map(|line| line.to_ascii_lowercase().strip_prefix("host: ").map(str::to_owned)).unwrap();
        assert!(host.starts_with(WEATHER), "{head}");
        assert!(head.lines().filter(|line| line.contains(CANARY)).all(|line| line.to_ascii_lowercase().starts_with("x-api-key:")));
    }
    let mut answers = Vec::new();
    for path in ["/api/widgets".to_owned(), format!("/api/widgets/{id}/versions/1")] {
        answers.push(call(&app, "GET", &path, None).await.1);
    }
    let offer = lab.offer(&id, 1).await.unwrap();
    answers.push(call(&app, "POST", &format!("/api/widgets/{id}/versions/1/trial"), Some(scope(&offer))).await.1);
    agent(&lab.ws, "agent-canary").await;
    for input in [json!({}), json!({"widgetId": id}), json!({"widgetId": id, "version": 1})] {
        answers.push(lab.ws.collaboration_call(Some("agent-canary"), tools::GET, input).await.unwrap());
    }
    for answer in &answers {
        assert!(!answer.to_string().contains(CANARY), "{answer}");
    }
    let db = lab.ws.store.db.read().unwrap();
    for (table, (_, rows)) in super::tests::dump(&db, true) {
        assert!(rows.iter().all(|row| !row.contains(CANARY)), "{table}");
    }
}

// ---- T1–T8: the trial of a spec 2 version, and the enable it allows.

#[tokio::test(flavor = "multi_thread")]
async fn t1_t2_a_trial_names_the_offer_it_shows_or_nothing_is_sent() {
    let lab = lab().await;
    let app = server::router(lab.ws.clone(), lab.ws.data_dir.join("assets"));
    lab.set_key("weather-demo-key-one");
    let id = lab.draft(keyed()).await;
    let trial = format!("/api/widgets/{id}/versions/1/trial");
    for body in [Some(json!({})), None, Some(Value::Null), Some(json!({"hash": "x"}))] {
        let (status, refused) = call(&app, "POST", &trial, body.clone()).await;
        assert_eq!((status, refused["error"].clone()), (StatusCode::CONFLICT, json!("needs_newer_page")), "{body:?}");
    }
    let (status, refused) = call(&app, "POST", &trial, Some(json!({"hash": "x", "extra": 1}))).await;
    assert_eq!((status, refused["error"].clone()), (StatusCode::BAD_REQUEST, json!("invalid_input")));
    let shown = lab.offer(&id, 1).await.unwrap();
    // T2: a key set again since the page read the offer; a flow or code it does not have.
    lab.set_key("weather-demo-key-two");
    let (status, refused) = call(&app, "POST", &trial, Some(scope(&shown))).await;
    assert_eq!((status, refused["error"].clone()), (StatusCode::CONFLICT, json!("offer_changed")));
    let now = lab.offer(&id, 1).await.unwrap();
    assert_eq!(refused["offer"], json!(now), "the offer now comes with it");
    for (field, value) in [("flowDigest", json!("0".repeat(64))), ("runCode", json!({"sha256": "0".repeat(64)}))] {
        let (status, refused) = call(&app, "POST", &trial, Some(with(scope(&now), &format!("/{field}"), value))).await;
        assert_eq!((status, refused["error"].clone()), (StatusCode::CONFLICT, json!("offer_changed")), "{field}");
    }
    assert_eq!(lab.server.requests().len(), 0, "nothing resolved or sent");
    let (status, tried) = call(&app, "POST", &trial, Some(scope(&now))).await;
    assert_eq!((status, tried["ok"].clone()), (StatusCode::OK, json!(true)), "{tried}");
}

#[tokio::test(flavor = "multi_thread")]
async fn t3_a_trial_reads_each_step_once_gives_an_id_and_schedules_nothing() {
    let lab = lab().await;
    let id = lab.draft(chain()).await;
    let tried = lab.try_now(&id, 1).await.unwrap();
    assert!(tried.ok && !tried.stale && tried.error.is_none(), "{tried:?}");
    assert!(tried.trial_id.as_deref().is_some_and(|id| id.starts_with("t-")));
    assert_eq!(json!(tried.steps), json!([{"id": "geo", "host": WEATHER, "ok": true, "answer": geo(), "kept": {"lat": 52.52, "lon": 13.41}}]));
    assert_eq!(tried.answer, Some(forecast(6.5)));
    assert!(tried.snapshot.is_some());
    assert_eq!((lab.count(GEO), lab.count(FORECAST)), (1, 1));
    // A second trial reads each step again: a trial uses no cached value.
    lab.try_now(&id, 1).await.unwrap();
    assert_eq!((lab.count(GEO), lab.count(FORECAST)), (2, 2));
    // Not enabled: nothing on schedule.
    let t = Utc::now();
    assert!(lab.run(t).await.is_empty());
    assert!(lab.run(t + Span::minutes(30)).await.is_empty());
    assert_eq!(lab.server.requests().len(), 4);
    assert_eq!(lab.widget(&id).await.state, State::Draft);
}

#[tokio::test(flavor = "multi_thread")]
async fn t4_t5_one_trial_of_a_version_at_once_and_a_key_set_again_meanwhile_makes_it_stale() {
    let lab = lab().await;
    let id = lab.draft(chain()).await;
    lab.reply(GEO, Reply::Slow(geo(), 600));
    let offer = lab.offer(&id, 1).await.unwrap();
    let (ws, wid, body) = (lab.ws.clone(), id.clone(), scope(&offer));
    let first = tokio::spawn(async move { schedule::trial(&ws, &wid, 1, Some(body)).await });
    lab.seen(GEO, 1).await;
    assert_eq!(code(&lab.try_now(&id, 1).await.unwrap_err()), "trial_running");
    assert!(first.await.unwrap().unwrap().trial_id.is_some());
    assert_eq!((lab.count(GEO), lab.count(FORECAST)), (1, 1), "one set of requests");

    lab.set_key("weather-demo-key-one");
    let keyed = lab.draft(keyed()).await;
    let offer = lab.offer(&keyed, 1).await.unwrap();
    let (ws, wid, body) = (lab.ws.clone(), keyed.clone(), scope(&offer));
    let trying = tokio::spawn(async move { schedule::trial(&ws, &wid, 1, Some(body)).await });
    lab.seen(GEO, 2).await;
    lab.set_key("weather-demo-key-two");
    let tried = trying.await.unwrap().unwrap();
    assert_eq!((tried.ok, tried.stale, tried.trial_id.as_ref(), tried.error.as_deref()), (false, true, None, Some("offer_changed")));
    assert_eq!(lab.count(FORECAST), 1, "its second step was never sent");
}

#[tokio::test(flavor = "multi_thread")]
async fn t6_t8_a_spec_2_version_is_enabled_once_with_the_id_of_a_good_trial_of_its_offer() {
    let lab = lab().await;
    let id = lab.draft(chain()).await;
    let offer = lab.offer(&id, 1).await.unwrap();
    let enable = |flow: Option<String>, trial: Option<String>| {
        let (ws, id, offer) = (lab.ws.clone(), id.clone(), offer.clone());
        async move { schedule::enable(&ws, &id, 1, offer.hash, offer.targets, offer.account, flow, trial).await }
    };
    let flow = Some(offer.flow_digest.clone());
    // An older page's four fields; one of the two; an ID never given.
    assert_eq!(code(&enable(None, None).await.unwrap_err()), "needs_newer_page");
    assert_eq!(code(&enable(flow.clone(), None).await.unwrap_err()), "needs_newer_page");
    assert_eq!(code(&enable(None, Some("t-x".into())).await.unwrap_err()), "needs_newer_page");
    assert_eq!(code(&enable(flow.clone(), Some("t-unknown".into())).await.unwrap_err()), "trial_missing");
    // T8: a failed trial gives none; nor does one whose answer Home cannot show.
    lab.reply(FORECAST, Reply::Status(500));
    let failed = lab.try_now(&id, 1).await.unwrap();
    assert_eq!((failed.ok, failed.error.as_deref(), failed.trial_id.as_ref()), (false, Some("http_500"), None));
    lab.reply(FORECAST, Reply::Ok(json!({"current": {}})));
    let unshown = lab.try_now(&id, 1).await.unwrap();
    assert!(unshown.ok && unshown.error.is_some() && unshown.trial_id.is_none(), "{unshown:?}");
    lab.reply(FORECAST, Reply::Ok(forecast(6.5)));
    // Expired.
    let old = lab.try_now(&id, 1).await.unwrap().trial_id.unwrap();
    lab.ws.widgets.tried.age(&old, Duration::from_secs(31 * 60));
    assert_eq!(code(&enable(flow.clone(), Some(old)).await.unwrap_err()), "trial_expired");
    // Another version's trial.
    let v2 = lab.redraft(&id, chain_of("Paris")).await;
    let other = lab.try_now(&id, v2).await.unwrap().trial_id.unwrap();
    assert_eq!(code(&enable(flow.clone(), Some(other)).await.unwrap_err()), "offer_changed");
    assert_eq!(code(&enable(Some("0".repeat(64)), None).await.unwrap_err()), "needs_newer_page");
    // Two enables with one ID at once: one enables, the other is refused.
    let good = lab.try_now(&id, 1).await.unwrap().trial_id.unwrap();
    let (one, two) = tokio::join!(enable(flow.clone(), Some(good.clone())), enable(flow.clone(), Some(good.clone())));
    let outcomes = [one.map(|_| "ok".to_owned()).unwrap_or_else(|e| code(&e)), two.map(|_| "ok".to_owned()).unwrap_or_else(|e| code(&e))];
    let mut sorted = outcomes.clone();
    sorted.sort();
    assert_eq!(sorted, ["ok", "trial_used"], "{outcomes:?}");
    assert_eq!(code(&enable(flow.clone(), Some(good)).await.unwrap_err()), "trial_used");
    assert_eq!(lab.widget(&id).await.state, State::Active);
    // A key set again after a trial: its ID no longer enables.
    lab.set_key("weather-demo-key-one");
    let k = lab.draft(keyed()).await;
    let tried = lab.try_now(&k, 1).await.unwrap().trial_id.unwrap();
    lab.set_key("weather-demo-key-two");
    let now = lab.offer(&k, 1).await.unwrap();
    let refused = schedule::enable(&lab.ws, &k, 1, now.hash, now.targets, now.account, Some(now.flow_digest), Some(tried)).await.unwrap_err();
    assert_eq!(code(&refused), "offer_changed");
    assert_eq!(lab.widget(&k).await.state, State::Draft);
}

// ---- The run limits' own settings, and what the list and the Agent read.

#[tokio::test(flavor = "multi_thread")]
async fn run_limits_are_kept_apart_from_the_limits_and_keep_what_a_later_core_saved() {
    let lab = lab().await;
    lab.ws.widgets.set_platform(false);
    let app = server::router(lab.ws.clone(), lab.ws.data_dir.join("assets"));
    let (status, read) = call(&app, "GET", "/api/widgets/run-limits", None).await;
    assert_eq!((status, read), (StatusCode::OK, json!({"version": 0, "maxSteps": 3, "runTimeoutSeconds": 45, "maxRunKiB": 2048,
        "transforms": "on", "transformMemoryMiB": 64, "transformDeadlineMs": 500, "transformInputKiB": 1024, "transformOutputKiB": 256})));
    // As 2-1 kept it, with a field of a later Core's beside it.
    lab.ws.stored(|store| Ok(store.db.write()?.execute(
        "INSERT INTO workspace_meta(key,value) VALUES('widgets.runLimits', ?1)",
        [r#"{"version":4,"maxSteps":2,"runTimeoutSeconds":45,"maxRunKiB":2048,"transforms":"off","transformCpus":2}"#])?)).await.unwrap();
    let (status, read) = call(&app, "GET", "/api/widgets/run-limits", None).await;
    assert_eq!((status, read["version"].clone(), read["maxSteps"].clone(), read["transforms"].clone(), read["transformDeadlineMs"].clone()),
        (StatusCode::OK, json!(4), json!(2), json!("off"), json!(500)));
    for (body, expected) in [
        (json!({"version": 3, "maxSteps": 4}), "version_conflict"),
        (json!({"version": 4, "maxSteps": 6}), "invalid_input"),
        (json!({"version": 4, "transformDeadlineMs": 49}), "invalid_input"),
        (json!({"version": 4, "transformMemoryMiB": 257}), "invalid_input"),
        (json!({"version": 4, "transforms": "maybe"}), "invalid_input"),
        (json!({"version": 4, "transformCpus": 2}), "invalid_input"),
        (json!({"maxSteps": 4}), "invalid_input"),
    ] {
        let (_, refused) = call(&app, "PUT", "/api/widgets/run-limits", Some(body.clone())).await;
        assert_eq!(refused["error"], json!(expected), "{body}");
    }
    // A page that knows only 2-1's fields changes none of the others: the switch stays off.
    let (status, saved) = call(&app, "PUT", "/api/widgets/run-limits",
        Some(json!({"version": 4, "maxSteps": 4, "runTimeoutSeconds": 60, "maxRunKiB": 1024}))).await;
    assert_eq!((status, saved["version"].clone(), saved["transforms"].clone()), (StatusCode::OK, json!(5), json!("off")));
    let stored: String = lab.ws.stored(|store| Ok(store.db.read()?.query_row(
        "SELECT value FROM workspace_meta WHERE key='widgets.runLimits'", [], |row| row.get(0))?)).await.unwrap();
    let stored: Value = serde_json::from_str(&stored).unwrap();
    assert_eq!((stored["transforms"].clone(), stored["transformCpus"].clone()), (json!("off"), json!(2)), "a later Core's field is kept");
    let (_, limits) = call(&app, "GET", "/api/widgets/limits", None).await;
    assert_eq!(limits["version"], json!(1), "the limits are their own: only this lab's save");
    let (_, listed) = call(&app, "GET", "/api/widgets", None).await;
    assert_eq!(listed["capabilities"], json!({"specs": [1, 2, 3], "transforms": "unsupported"}));
    // Open, the switch kept off is what the list says (no runner is read).
    lab.ws.widgets.set_platform(true);
    let (_, listed) = call(&app, "GET", "/api/widgets", None).await;
    assert_eq!(listed["capabilities"], json!({"specs": [1, 2, 3], "transforms": "off"}));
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
async fn run_limits_core_cannot_read_turn_transforms_off_and_say_so_until_a_valid_save() {
    let lab = lab().await;
    lab.ws.widgets.set_platform(true);
    let app = server::router(lab.ws.clone(), lab.ws.data_dir.join("assets"));
    let app = &app;
    let defaults = |version: i64, transforms: &str| json!({"version": version, "maxSteps": 3, "runTimeoutSeconds": 45, "maxRunKiB": 2048,
        "transforms": transforms, "transformMemoryMiB": 64, "transformDeadlineMs": 500, "transformInputKiB": 1024, "transformOutputKiB": 256});
    let capability = move || async move { call(app, "GET", "/api/widgets", None).await.1["capabilities"]["transforms"].clone() };
    // None saved: the defaults, transforms on, nothing to say.
    let (status, read) = call(app, "GET", "/api/widgets/run-limits", None).await;
    assert_eq!((status, read), (StatusCode::OK, defaults(0, "on")));
    let on = capability().await;
    assert_ne!(on, json!("off"));
    // Saved ones that read, each as saved: on, off, an earlier Core's with no switch (on, as it always read), a later
    // Core's field beside them.
    for (text, transforms) in [
        (r#"{"version":4,"maxSteps":2,"runTimeoutSeconds":45,"maxRunKiB":2048,"transforms":"on"}"#, "on"),
        (r#"{"version":4,"maxSteps":2,"runTimeoutSeconds":45,"maxRunKiB":2048,"transforms":"off"}"#, "off"),
        (r#"{"version":4,"maxSteps":2,"runTimeoutSeconds":45,"maxRunKiB":2048}"#, "on"),
        (r#"{"version":4,"maxSteps":2,"runTimeoutSeconds":45,"maxRunKiB":2048,"transforms":"off","transformCpus":2}"#, "off"),
    ] {
        store_run_limits(&lab, text).await;
        let (_, read) = call(app, "GET", "/api/widgets/run-limits", None).await;
        assert_eq!((read["version"].clone(), read["maxSteps"].clone(), read["transforms"].clone(), read.get(limits::UNREADABLE)),
            (json!(4), json!(2), json!(transforms), None), "{text}");
        assert_eq!(capability().await, if transforms == "on" { on.clone() } else { json!("off") }, "{text}");
    }
    // Saved ones that don't: not JSON, not an object, a field of another type, a value out of its range with the switch
    // off or on, a switch this Core has no word for, no version. Each reads as the defaults with transforms off, at the
    // version saved where that reads, and says so without anything saved (a key pasted in a field included).
    let secret = "sk-test-RUNLIMITS-5c1e9a07";
    let pasted = format!(r#"{{"version":6,"maxSteps":"{secret}","runTimeoutSeconds":45,"maxRunKiB":2048,"transforms":"on"}}"#);
    for (text, version) in [
        ("{not json", 0),
        (r#"[{"version":6,"transforms":"on"}]"#, 0),
        (pasted.as_str(), 6),
        (r#"{"version":6,"maxSteps":3,"runTimeoutSeconds":45,"maxRunKiB":2048,"transforms":true}"#, 6),
        (r#"{"version":6,"maxSteps":99,"runTimeoutSeconds":45,"maxRunKiB":2048,"transforms":"off"}"#, 6),
        (r#"{"version":6,"maxSteps":3,"runTimeoutSeconds":45,"maxRunKiB":2048,"transforms":"on","transformMemoryMiB":512}"#, 6),
        (r#"{"version":6,"maxSteps":3,"runTimeoutSeconds":45,"maxRunKiB":2048,"transforms":"auto"}"#, 6),
        (r#"{"maxSteps":3,"runTimeoutSeconds":45,"maxRunKiB":2048,"transforms":"on"}"#, 0),
    ] {
        store_run_limits(&lab, text).await;
        let (status, read) = call(app, "GET", "/api/widgets/run-limits", None).await;
        let mut expected = defaults(version, "off");
        expected[limits::UNREADABLE] = json!(true);
        assert_eq!((status, &read), (StatusCode::OK, &expected), "{text}");
        assert!(!read.to_string().contains(secret), "{text}");
        assert_eq!(capability().await, json!("off"), "{text}");
    }
    // Damaged with a later Core's field beside it, the switch on. Refused saves leave it as it was: an older version, a
    // value out of range, a field this Core doesn't know.
    store_run_limits(&lab, r#"{"version":6,"maxSteps":99,"runTimeoutSeconds":45,"maxRunKiB":2048,"transforms":"on","transformCpus":2}"#).await;
    for (body, expected) in [
        (json!({"version": 5, "maxSteps": 4}), "version_conflict"),
        (json!({"version": 6, "maxSteps": 6}), "invalid_input"),
        (json!({"version": 6, "transformCpus": 3}), "invalid_input"),
    ] {
        let (_, refused) = call(app, "PUT", "/api/widgets/run-limits", Some(body.clone())).await;
        assert_eq!(refused["error"], json!(expected), "{body}");
        let (_, read) = call(app, "GET", "/api/widgets/run-limits", None).await;
        assert_eq!((read["version"].clone(), read["transforms"].clone(), read[limits::UNREADABLE].clone()), (json!(6), json!("off"), json!(true)));
    }
    // A save that names no switch reads it as off, and keeps it off: valid again, nothing to say.
    let (status, saved) = call(app, "PUT", "/api/widgets/run-limits", Some(json!({"version": 6, "maxSteps": 4}))).await;
    let mut expected = defaults(7, "off");
    expected["maxSteps"] = json!(4);
    assert_eq!((status, &saved), (StatusCode::OK, &expected));
    let (_, read) = call(app, "GET", "/api/widgets/run-limits", None).await;
    assert_eq!(read, saved);
    let stored: String = lab.ws.stored(|store| Ok(store.db.read()?.query_row(
        "SELECT value FROM workspace_meta WHERE key='widgets.runLimits'", [], |row| row.get(0))?)).await.unwrap();
    let stored: Value = serde_json::from_str(&stored).unwrap();
    assert_eq!((stored["maxSteps"].clone(), stored["transforms"].clone(), stored["transformCpus"].clone()), (json!(4), json!("off"), json!(2)),
        "valid as saved, a later Core's field kept");
    assert_eq!(capability().await, json!("off"));
    // Damaged again, then saved as a page sends what it read: every field, `unreadable` too, the switch turned on. Two
    // pages that read it at once: the first saves, the second is refused (version_conflict), as for any save.
    store_run_limits(&lab, "{not json").await;
    let (_, read) = call(app, "GET", "/api/widgets/run-limits", None).await;
    let mut page = read.clone();
    page["transforms"] = json!("on");
    let (status, saved) = call(app, "PUT", "/api/widgets/run-limits", Some(page.clone())).await;
    assert_eq!((status, saved["version"].clone(), saved["transforms"].clone(), saved.get(limits::UNREADABLE)),
        (StatusCode::OK, json!(1), json!("on"), None));
    let (_, refused) = call(app, "PUT", "/api/widgets/run-limits", Some(page)).await;
    assert_eq!(refused["error"], json!("version_conflict"));
    let (_, read) = call(app, "GET", "/api/widgets/run-limits", None).await;
    assert_eq!(read, defaults(1, "on"));
    assert_eq!(capability().await, on);
    // A database that can't be read is an error, as ever: not the defaults.
    let broken = rusqlite::Connection::open_in_memory().unwrap();
    assert!(limits::read_run_limits(&broken).is_err());
    assert!(limits::run_limits(&broken).is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_drafts_a_chain_and_reads_its_steps_but_not_another_authors_paths() {
    let lab = lab().await;
    agent(&lab.ws, "agent-a").await;
    agent(&lab.ws, "agent-b").await;
    let drafted = lab.ws.collaboration_call(Some("agent-a"), tools::DRAFT, json!({"requestId": "r-1", "spec": chain()})).await.unwrap();
    let id = drafted["widgetId"].as_str().unwrap().to_owned();
    assert_eq!(drafted["needs"]["steps"], json!([
        {"id": "geo", "host": WEATHER, "path": "/v1/geocode", "secretSlots": [], "sends": ["name", "count"], "cacheMinutes": 1440},
        {"id": "source", "host": WEATHER, "path": "/v1/forecast", "secretSlots": [], "sends": ["latitude", "longitude", "current"]}]));
    assert_eq!((drafted["needs"]["hosts"].clone(), drafted["needs"]["requests"]["scheduledExpected"].clone()), (json!([WEATHER]), json!(49)));
    let theirs = lab.ws.collaboration_call(Some("agent-b"), tools::GET, json!({"widgetId": id, "version": 1})).await.unwrap();
    assert!(theirs["version"]["needs"]["steps"].as_array().unwrap().iter().all(|step| step.get("path").is_none()), "{theirs}");
    assert!(theirs["version"].get("spec").is_none());
    let listed = lab.ws.collaboration_call(Some("agent-b"), tools::GET, json!({})).await.unwrap();
    assert_eq!(listed["capabilities"]["specs"], json!([1, 2, 3]));
    let refused = lab.ws.collaboration_call(Some("agent-a"), tools::DRAFT,
        json!({"requestId": "r-2", "spec": with(chain(), "/source/url", json!("https://geocode.example.test/v1/f?lat={geo.lat}&lon={geo.lon}"))}))
        .await.unwrap_err();
    assert_eq!(code(&refused), "flow");
    // A failure at a step keeps its code as an Agent reads it.
    lab.enable(&id, 1).await.unwrap();
    lab.reply(GEO, Reply::Status(500));
    lab.run(Utc::now()).await;
    let read = lab.ws.collaboration_call(Some("agent-a"), tools::GET, json!({"widgetId": id})).await.unwrap();
    assert_eq!(read["widget"]["lastError"], json!("http_500@geo"));
}
