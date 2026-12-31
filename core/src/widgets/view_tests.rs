//! YN-310 PR A: a widget's own page (spec 3 `view`). What drafting refuses,
//! what a page's data is taken as, a trial and a run of one, the bounded
//! larger draft, what an Agent reads back, and the page opened on its card.
//! The chain tests' lab: a Workspace in a temporary folder, every read to a
//! stand-in on 127.0.0.1. Synthetic hosts, places and values only.
use super::{
    chain_tests::{call, lab, scope, Reply, FORECAST},
    schedule,
    spec,
    store::{self, RunStatus, State},
    tools,
    tools_tests::agent,
    view::{self, ViewFailure},
};
use crate::{previews::{Asker, Source}, server};
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
};
use chrono::{Duration as Span, Utc};
use serde_json::{json, Map, Value};
use sha2::{Digest as _, Sha256};
use tower::ServiceExt;

const PAGE: &str = "<!doctype html><meta charset=\"utf-8\"><title>Places</title><main id=\"places\">…</main>\n\
    <script>addEventListener(\"message\", (event) => { document.getElementById(\"places\").textContent = \
    JSON.stringify(event.data) })</script>\n";
const CORE: &str = "http://localhost:4317";
const AGENT: &str = "agent-page-a";

/// Two places' forecasts in one read, each place's values named one by one;
/// the coordinates it sends are the definition's own inputs.
fn page_spec() -> Value {
    json!({"spec":3,"title":"Places","intervalMinutes":30,"size":"wide",
        "inputs":{"lat":{"type":"text","value":"52.52,48.85"},"lon":{"type":"text","value":"13.41,2.35"}},
        "source":{"type":"http","url":"https://weather.example.test/v1/forecast?latitude={lat}&longitude={lon}&current=temperature_2m&hourly=temperature_2m",
            "headers":{},"secretHeaders":{}},
        "view":{"fields":{"places":{"each":"","take":{"now":"/current/temperature_2m","hours":"/hourly/time",
            "temps":"/hourly/temperature_2m","zone":"/timezone"}}},"html":PAGE},
        "display":{},
        "attribution":{"text":"Synthetic forecasts","url":"https://weather.example.test/about"}})
}

/// A page whose coordinates a step before the source looks up by name on
/// the same host; and the same reads shown without a page (spec 2).
fn chained(page: bool) -> Value {
    let mut spec = json!({"spec":2,"title":"Places","intervalMinutes":30,"size":"small",
        "inputs":{"city":{"type":"text","value":"Berlin"}},
        "before":[{"id":"geo",
            "source":{"type":"http","url":"https://weather.example.test/v1/geocode?name={city}&count=1","headers":{},"secretHeaders":{}},
            "keep":{"lat":{"path":"/results/0/latitude","type":"number","min":-90,"max":90},
                "lon":{"path":"/results/0/longitude","type":"number","min":-180,"max":180}},
            "cacheMinutes":1440}],
        "source":{"type":"http","url":"https://weather.example.test/v1/forecast?latitude={geo.lat}&longitude={geo.lon}&current=temperature_2m",
            "headers":{},"secretHeaders":{}},
        "display":{"metrics":[{"label":"Now","path":"/current/temperature_2m","unit":"°C"}]}});
    if page {
        spec["spec"] = json!(3);
        spec["display"] = json!({});
        spec["view"] = json!({"fields":{"now":{"path":"/current/temperature_2m"}},"html":PAGE});
    }
    spec
}

/// A definition YN-309's experiment wrote as its spec 3 (never merged): a
/// weather source with the user's places, which this Core does not read.
fn experiment() -> Value {
    json!({"spec":3,"title":"Weather","intervalMinutes":30,"size":"small","source":{"type":"weather","places":[
        {"id":"berlin","name":"Berlin","region":"Germany","latitude":52.52,"longitude":13.41,"timezone":"Europe/Berlin"}]},
        "display":{}})
}

/// What the stand-in answers for both places: a list, each with the
/// coordinates echoed beside the values asked for.
fn forecasts(now: [f64; 2]) -> Value {
    json!([
        {"latitude":52.52,"longitude":13.419998,"timezone":"Europe/Berlin","current":{"time":1767150000,"temperature_2m":now[0]},
            "hourly":{"time":[1767150000,1767153600],"temperature_2m":[now[0], now[0] + 0.5]}},
        {"latitude":48.86,"longitude":2.3500004,"timezone":"Europe/Paris","current":{"time":1767150000,"temperature_2m":now[1]},
            "hourly":{"time":[1767150000,1767153600],"temperature_2m":[now[1], now[1] - 0.5]}}])
}

fn with(mut value: Value, pointer: &str, to: Value) -> Value {
    let (parent, field) = pointer.rsplit_once('/').unwrap();
    match value.pointer_mut(parent).unwrap_or_else(|| panic!("{pointer}")) {
        Value::Object(object) => {
            object.insert(field.to_owned(), to);
        }
        _ => panic!("{pointer}"),
    }
    value
}

fn refusal(value: &Value) -> String {
    refusal_text(value).split(':').next().unwrap().to_owned()
}

fn refusal_text(value: &Value) -> String {
    spec::parse(value).unwrap_err().to_string()
}

fn sha(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

fn shown(answer: &Value) -> Result<Value, ViewFailure> {
    view::snapshot(spec::parse(&page_spec()).unwrap().view.as_ref().unwrap(), answer, 1 << 20, None)
}

/// A page of exactly `bytes`: PAGE, then a comment.
fn page_of(bytes: usize) -> String {
    let mut page = format!("{PAGE}<!--");
    page.push_str(&"a".repeat(bytes - page.len() - 3));
    page.push_str("-->");
    assert_eq!(page.len(), bytes);
    page
}

#[test]
fn p1_a_page_parses_and_each_refusal_has_its_code() {
    let parsed = spec::parse(&page_spec()).unwrap();
    assert_eq!((parsed.spec, parsed.view.as_ref().map(|view| view.fields.len())), (3, Some(1)));
    let field = |to: Value| with(page_spec(), "/view/fields/places", to);
    let many = |n: usize, path: &str| -> Value {
        Value::Object((0..n).map(|i| (format!("v{i}"), json!(format!("{path}{i}")))).collect::<Map<_, _>>())
    };
    let cases: Vec<(Value, &str)> = vec![
        // A page is spec 3.
        (with(page_spec(), "/spec", json!(2)), "spec_invalid"),
        // Its page or a transform's output, and never a display beside it.
        (with(page_spec(), "/transform", json!({"lang":"js","fields":{"now":{"path":"/0/current"}},
            "code":"function transform(input) { return {metrics: []} }"})), "view"),
        (with(page_spec(), "/display", json!({"metrics":[{"label":"Now","path":"/0/current/temperature_2m"}]})), "view"),
        // Every value by a pointer of its own: never the answer, or an item, whole.
        (field(json!({"path": ""})), "view"),
        (field(json!({"each": "", "take": {}})), "view"),
        (field(json!({"each": "", "take": {"all": ""}})), "view"),
        (field(json!({"path": "/0/current", "each": "", "take": {"now": "/current/temperature_2m"}})), "view"),
        (field(json!({"path": "/0/current", "take": {"now": "/temperature_2m"}})), "view"),
        (field(json!({"each": "/places"})), "view"),
        (field(json!({"each": "places", "take": {"now": "/current/temperature_2m"}})), "view"),
        (field(json!({"each": "", "take": {"now": "current/temperature_2m"}})), "view"),
        (field(json!({"each": "", "take": {"Now": "/current/temperature_2m"}})), "view"),
        (field(json!({"each": "", "take": {"now": "/current/temperature_2m"}, "keep": "geo.lat"})), "view"),
        // Never what a read sends, nor an answer's echo of it.
        (field(json!({"each": "", "take": {"lat": "/latitude"}})), "view"),
        (field(json!({"path": "/1/longitude"})), "view"),
        // Its page: 1 to MAX_HTML bytes, no control character but tab and line ends.
        (with(page_spec(), "/view/html", json!("")), "view"),
        (with(page_spec(), "/view/html", json!(page_of(spec::MAX_HTML + 1))), "view"),
        (with(page_spec(), "/view/html", json!("<p>\u{0}</p>")), "view"),
        (with(page_spec(), "/view/html", json!("<p>\u{1b}[0m</p>")), "view"),
        // 1 to 16 fields, 64 pointers in all.
        (with(page_spec(), "/view/fields", json!({})), "view"),
        (with(page_spec(), "/view/fields", Value::Object((0..17).map(|i| (format!("f{i}"), json!({"path": format!("/0/current/v{i}")})))
            .collect())), "view"),
        (with(page_spec(), "/view/fields/places/take", many(64, "/current/v")), "view"),
        (with(page_spec(), "/view/more", json!(1)), "view"),
        // A usage widget never has one.
        (json!({"spec":3,"title":"Usage","intervalMinutes":5,"size":"small","source":{"type":"quota","show":["claude"]},"display":{},
            "view":{"fields":{"left":{"path":"/left"}},"html":PAGE}}), "view"),
        // No read with a key: the source's, or a step's before it.
        (with(page_spec(), "/source/secretHeaders", json!({"x-api-key": "weather-key"})), "view"),
        (with(chained(true), "/source/secretHeaders", json!({"x-api-key": "weather-key"})), "view"),
        (with(chained(true), "/before/0/source/secretHeaders", json!({"x-api-key": "weather-key"})), "view"),
        // Beside its page, at most what a definition without one is.
        (with(page_spec(), "/attribution/text", json!("a".repeat(spec::MAX_BESIDE_PAGE))), "view"),
        (with(page_spec(), "/view/fields/places/take/pad", json!("/".repeat(spec::MAX_BESIDE_PAGE))), "view"),
    ];
    for (value, expected) in cases {
        assert_eq!(refusal(&value), expected, "{value}");
    }
    let keyed = spec::parse(&with(chained(true), "/before/0/source/secretHeaders", json!({"x-api-key": "weather-key"})))
        .unwrap_err().to_string();
    assert!(keyed.contains("step geo") && keyed.contains("secretHeaders"), "{keyed}");
    let large = refusal_text(&with(page_spec(), "/attribution/text", json!("a".repeat(spec::MAX_BESIDE_PAGE))));
    assert!(large.contains("beside its page"), "{large}");
    // The same reads with a key and no page are drafted as before; a page without a key is too.
    for keyed in ["/source/secretHeaders", "/before/0/source/secretHeaders"] {
        spec::parse(&with(chained(false), keyed, json!({"x-api-key": "weather-key"}))).unwrap();
    }
    spec::parse(&chained(true)).unwrap();
    // Tab and line ends are text; MAX_HTML bytes is a page; 63 pointers are pointers.
    spec::parse(&with(page_spec(), "/view/html", json!(format!("<pre>\t\r\n</pre>{}", page_of(spec::MAX_HTML - 15))))).unwrap();
    spec::parse(&with(page_spec(), "/view/fields/places/take", many(63, "/current/v"))).unwrap();
    // A name only a later step's would echo is not a parameter the source sends.
    spec::parse(&field(json!({"each": "", "take": {"at": "/current/time", "zone": "/timezone_abbreviation"}}))).unwrap();
}

/// The version's digest covers every byte of the page and every pointer;
/// so does the offer's flowDigest, which a trial and an enable name.
#[tokio::test(flavor = "multi_thread")]
async fn p2_a_byte_of_the_page_or_a_pointer_changed_is_another_version_and_offer() {
    let other = with(page_spec(), "/view/html", json!(PAGE.replace("Places", "Placez")));
    assert_ne!(store::digest(&page_spec()), store::digest(&other));
    let lab = lab().await;
    let id = lab.draft(page_spec()).await;
    let first = lab.offer(&id, 1).await.unwrap();
    let view = first.view.clone().unwrap();
    assert_eq!((view["sha256"].as_str(), view["bytes"].as_u64()), (Some(sha(PAGE).as_str()), Some(PAGE.len() as u64)));
    assert_eq!(view["fields"]["places"]["take"]["now"], json!("/current/temperature_2m"));
    assert_eq!(lab.redraft(&id, other).await, 2);
    let moved = with(page_spec(), "/view/fields/places/take/now", json!("/current/time"));
    assert_eq!(lab.redraft(&id, moved).await, 3);
    let (second, third) = (lab.offer(&id, 2).await.unwrap(), lab.offer(&id, 3).await.unwrap());
    assert_eq!((first.targets.clone(), first.steps.clone()), (second.targets.clone(), second.steps.clone()));
    let digests = [&first.flow_digest, &second.flow_digest, &third.flow_digest];
    assert!(digests[0] != digests[1] && digests[1] != digests[2] && digests[0] != digests[2], "{digests:?}");
    // A trial naming version 1's offer for version 2 tries nothing.
    let refused = schedule::trial(&lab.ws, &id, 2, Some(scope(&first))).await.unwrap_err();
    assert!(refused.to_string().starts_with("offer_changed"), "{refused}");
    assert_eq!(lab.count(FORECAST), 0);
}

#[test]
fn p3_a_page_is_given_the_values_named_and_nothing_else() {
    let body = shown(&forecasts([6.5, 9.0])).unwrap();
    assert_eq!(body, json!({"view": {"places": [
        {"hours": [1767150000, 1767153600], "now": 6.5, "temps": [6.5, 7.0], "zone": "Europe/Berlin"},
        {"hours": [1767150000, 1767153600], "now": 9.0, "temps": [9.0, 8.5], "zone": "Europe/Paris"}]}}));
    let text = body.to_string();
    for echoed in ["latitude", "longitude", "13.419998", "52.52", "2.3500004"] {
        assert!(!text.contains(echoed), "{echoed} reached the page: {text}");
    }
    // One place answered as an object is a list of one; no place, none.
    assert_eq!(shown(&forecasts([6.5, 9.0])[0]).unwrap()["view"]["places"].as_array().unwrap().len(), 1);
    assert_eq!(shown(&json!([])).unwrap(), json!({"view": {"places": []}}));
    // A value one item lacks is null there; one that no item has names nothing.
    let without = |items: &[usize]| {
        let mut answer = forecasts([6.5, 9.0]);
        for &i in items {
            answer[i]["current"].as_object_mut().unwrap().remove("temperature_2m");
        }
        answer
    };
    assert_eq!(shown(&without(&[1])).unwrap()["view"]["places"][1]["now"], Value::Null);
    assert_eq!(shown(&without(&[0, 1])), Err(ViewFailure::Missing));
    // Only a value or a list of values: never a subtree, nor a list holding one.
    let mut nested = forecasts([6.5, 9.0]);
    nested[0]["timezone"] = json!({"name": "Europe/Berlin", "latitude": 52.52});
    assert_eq!(shown(&nested), Err(ViewFailure::Type));
    nested = forecasts([6.5, 9.0]);
    nested[1]["hourly"]["time"] = json!([[1767150000], [1767153600]]);
    assert_eq!(shown(&nested), Err(ViewFailure::Type));
    assert_eq!(shown(&json!("Berlin")), Err(ViewFailure::Type));
    assert_eq!(shown(&json!(7)), Err(ViewFailure::Type));
    // A field's own value: a value or a list of values, there.
    let one = spec::parse(&with(page_spec(), "/view/fields", json!({"zone": {"path": "/0/timezone"}, "times": {"path": "/0/hourly/time"},
        "hourly": {"path": "/0/hourly"}}))).unwrap();
    assert_eq!(view::snapshot(one.view.as_ref().unwrap(), &forecasts([6.5, 9.0]), 1 << 20, None), Err(ViewFailure::Type));
    let one = spec::parse(&with(page_spec(), "/view/fields", json!({"zone": {"path": "/0/timezone"}, "times": {"path": "/0/hourly/time"}})))
        .unwrap();
    assert_eq!(view::snapshot(one.view.as_ref().unwrap(), &forecasts([6.5, 9.0]), 1 << 20, None).unwrap(),
        json!({"view": {"times": [1767150000, 1767153600], "zone": "Europe/Berlin"}}));
    assert_eq!(view::snapshot(one.view.as_ref().unwrap(), &json!([{"timezone": "UTC"}]), 1 << 20, None), Err(ViewFailure::Missing));
    // At most the bound, as Core writes it.
    let bytes = store::canonical(&body).len();
    let view = spec::parse(&page_spec()).unwrap().view.unwrap();
    assert_eq!(view::snapshot(&view, &forecasts([6.5, 9.0]), bytes, None).as_ref(), Ok(&body));
    assert_eq!(view::snapshot(&view, &forecasts([6.5, 9.0]), bytes - 1, None), Err(ViewFailure::TooLarge));
}

/// A trial gives the page's data, and an ID that enables the version only
/// when it took it; a run keeps it as the snapshot, and one that cannot
/// keeps the last good one, with the code of why.
#[tokio::test(flavor = "multi_thread")]
async fn p4_a_trial_and_a_run_keep_the_pages_data_and_a_failed_read_keeps_the_last() {
    let lab = lab().await;
    lab.reply(FORECAST, Reply::Ok(json!([{"timezone": "Europe/Berlin"}])));
    let id = lab.draft(page_spec()).await;
    let failed = lab.try_now(&id, 1).await.unwrap();
    assert_eq!((failed.ok, failed.error.as_deref(), failed.snapshot.is_none(), failed.trial_id.is_none()),
        (true, Some("view_missing"), true, true), "{failed:?}");

    lab.reply(FORECAST, Reply::Ok(forecasts([6.5, 9.0])));
    let tried = lab.try_now(&id, 1).await.unwrap();
    assert!(tried.ok && tried.error.is_none() && tried.trial_id.is_some(), "{tried:?}");
    let snapshot = tried.snapshot.clone().unwrap();
    assert_eq!(snapshot, shown(&forecasts([6.5, 9.0])).unwrap());
    let sent = lab.sent(FORECAST);
    assert!(sent.iter().all(|target| target.contains("latitude=52.52%2C48.85&longitude=13.41%2C2.35&")), "{sent:?}");

    lab.enable(&id, 1).await.unwrap();
    let now = Utc::now();
    assert_eq!(lab.run(now).await.len(), 1);
    let kept = lab.snapshot(&id).await.unwrap();
    assert_eq!(kept.body, snapshot);
    assert!(lab.history(&id).await.is_empty(), "a page's read keeps no history point");

    lab.reply(FORECAST, Reply::Ok(json!({"timezone": "Europe/Berlin"})));
    assert_eq!(lab.run(now + Span::minutes(31)).await.len(), 1);
    let runs = lab.runs(&id).await;
    let failed: Vec<_> = runs.iter().filter(|run| run.status == RunStatus::Failed).map(|run| run.reason.as_deref()).collect();
    assert_eq!(failed, [Some("view_missing")]);
    assert_eq!(lab.widget(&id).await.last_error.as_deref(), Some("view_missing"));
    assert_eq!(lab.snapshot(&id).await.unwrap(), kept, "the last good read stays");
}

/// Only a definition with a page takes the larger body, and that one is
/// bounded; Home's list names the page of the version it shows.
#[tokio::test(flavor = "multi_thread")]
async fn p5_only_a_page_takes_a_larger_draft_and_the_list_names_it() {
    let lab = lab().await;
    let app = server::router(lab.ws.clone(), lab.ws.data_dir.join("assets"));
    let padded = json!({"spec": {"spec":1,"title":"Weather","intervalMinutes":30,"size":"small",
        "source":{"type":"http","url":"https://weather.example.test/v1/now"},
        "display":{"metrics":[{"label":"Now","path":"/now"}]}, "attribution": {"text": "a".repeat(70 << 10)}}});
    let (status, refused) = call(&app, "POST", "/api/widgets", Some(padded)).await;
    assert_eq!((status, refused["error"].as_str()), (StatusCode::BAD_REQUEST, Some("invalid_input")), "{refused}");
    assert!(refused["message"].as_str().unwrap().contains("with a page of its own"), "{refused}");
    let html = page_of(spec::MAX_HTML);
    let (status, drafted) = call(&app, "POST", "/api/widgets", Some(json!({"spec": with(page_spec(), "/view/html", json!(html))}))).await;
    assert_eq!(status, StatusCode::OK, "{drafted}");
    let id = drafted["id"].as_str().unwrap().to_owned();
    // Every byte of the page a JSON escape, more than the bound: refused before it is read.
    let quoted = "\"".repeat(spec::MAX_HTML);
    let (status, _) = call(&app, "POST", &format!("/api/widgets/{id}/versions"),
        Some(json!({"spec": with(page_spec(), "/view/html", json!(quoted)), "more": "a".repeat(70 << 10)}))).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    // Naming a view is not enough: over 64 KiB, a definition with one that
    // does not check is refused with what it fails, and drafts nothing.
    let large = with(page_spec(), "/view/html", json!(page_of(spec::MAX_HTML)));
    let padding = json!("a".repeat(spec::MAX_BESIDE_PAGE));
    let mut refusals = Vec::new();
    for spec in [with(large.clone(), "/spec", json!(2)), with(large.clone(), "/view", json!({"html": page_of(spec::MAX_HTML)})),
        with(large.clone(), "/source/secretHeaders", json!({"x-api-key": "weather-key"})),
        with(with(page_spec(), "/view", Value::Null), "/attribution/text", padding.clone()),
        with(large.clone(), "/attribution/text", padding.clone())] {
        assert!(spec.to_string().len() > 64 << 10);
        let (status, refused) = call(&app, "POST", &format!("/api/widgets/{id}/versions"), Some(json!({"spec": spec}))).await;
        refusals.push((status, refused["error"].as_str().unwrap_or_default().to_owned()));
    }
    let refused = |code: &str| (StatusCode::BAD_REQUEST, code.to_owned());
    assert_eq!(refusals, [refused("spec_invalid"), refused("view"), refused("view"), refused("view"), refused("view")]);
    let (status, listed) = call(&app, "GET", "/api/widgets", None).await;
    assert_eq!(status, StatusCode::OK);
    let row = listed["widgets"].as_array().unwrap().iter().find(|row| row["id"] == json!(id)).unwrap().clone();
    assert_eq!((row["page"].clone(), row["latestVersion"].clone()), (json!({"version": 1, "sha256": sha(&html), "bytes": spec::MAX_HTML}),
        json!(1)), "nothing refused was drafted");
    assert_eq!(listed["capabilities"]["specs"], json!([1, 2, 3]));
}

/// An Agent drafts a page whole through its tool, and reads it back
/// without the page, within one answer.
#[tokio::test(flavor = "multi_thread")]
async fn p6_an_agent_drafts_a_page_and_reads_it_back_without_its_html() {
    let lab = lab().await;
    agent(&lab.ws, AGENT);
    let html = page_of(spec::MAX_HTML);
    let drafted = lab.ws.collaboration_call(Some(AGENT), tools::DRAFT,
        json!({"requestId": "page-1", "spec": with(page_spec(), "/view/html", json!(html))})).await.unwrap();
    assert_eq!(drafted["needs"]["view"], json!({"bytes": spec::MAX_HTML, "fields": ["places"], "sha256": sha(&html)}));
    let id = drafted["widgetId"].as_str().unwrap();
    let read = lab.ws.collaboration_call(Some(AGENT), tools::GET, json!({"widgetId": id, "version": 1})).await.unwrap();
    let spec = &read["version"]["spec"];
    assert!(spec["view"].get("html").is_none() && spec["view"]["htmlLeftOut"].is_string(), "{spec}");
    assert_eq!(spec["view"]["fields"], page_spec()["view"]["fields"]);
    let bytes = serde_json::to_vec(&read).unwrap().len();
    assert!(bytes < crate::mcp_views::BUDGET, "{bytes}");
    let description = tools::tool_definition(tools::DRAFT)["description"].as_str().unwrap().encode_utf16().count();
    assert!(description <= 2048, "{description}");
}

/// A version without a page has none to open, and an Agent's credential
/// opens none (previews_tests.rs opens one on its card).
#[tokio::test(flavor = "multi_thread")]
async fn p7_only_the_users_page_opens_a_widgets_page_and_only_one_it_holds() {
    let lab = lab().await;
    let id = lab.draft(page_spec()).await;
    let plain = json!({"spec":1,"title":"Weather","intervalMinutes":30,"size":"small",
        "source":{"type":"http","url":"https://weather.example.test/v1/now"},"display":{"metrics":[{"label":"Now","path":"/now"}]}});
    assert_eq!(lab.redraft(&id, plain).await, 2);
    let open = |version: i64| lab.ws.open_preview(Source::WidgetView { widget: id.clone(), version }, Asker::Local(Some(CORE)));
    let none = open(2).await.unwrap_err().to_string();
    assert!(none.starts_with("preview_unsupported"), "{none}");
    assert!(open(3).await.unwrap_err().to_string().starts_with("not_found"));

    let app = server::router(lab.ws.clone(), lab.ws.data_dir.join("assets"));
    let request = Request::builder().method("POST").uri("/api/previews").header("host", "127.0.0.1:4317")
        .header("x-yuzuno-client", "desktop").header("content-type", "application/json").header("authorization", "Bearer agent-token")
        .body(Body::from(json!({"kind": "widgetView", "widget": id, "version": 1}).to_string())).unwrap();
    let response = app.oneshot(request).await.unwrap();
    let status = response.status();
    let body = String::from_utf8_lossy(&to_bytes(response.into_body(), 1 << 16).await.unwrap()).into_owned();
    assert!(status.is_client_error() && body.contains("never with an Agent credential") && !body.contains("url"), "{status} {body}");
}

/// YN-309's experiment (never merged) wrote a weather widget as its spec 3.
/// This Core does not read one as a page or as a later Core's: drafting it
/// is refused for the source it names; kept and enabled by that build, it
/// sends nothing, has no page to list or open, and is tried again as any
/// definition this Core cannot read (`core_error`, schedule.rs).
#[tokio::test(flavor = "multi_thread")]
async fn p8_an_experiments_spec_3_weather_definition_is_never_read_as_a_page() {
    assert_eq!(refusal(&experiment()), "source");
    assert!(!spec::parse(&experiment()).unwrap_err().is::<spec::Unsupported>());
    let lab = lab().await;
    let app = server::router(lab.ws.clone(), lab.ws.data_dir.join("assets"));
    let (status, refused) = call(&app, "POST", "/api/widgets", Some(json!({"spec": experiment()}))).await;
    assert_eq!((status, refused["error"].as_str()), (StatusCode::BAD_REQUEST, Some("source")), "{refused}");

    let id = lab.draft(page_spec()).await;
    let version = lab.kept_and_enabled(&id, experiment()).await;
    assert_eq!(lab.run(Utc::now()).await.len(), 1);
    let widget = lab.widget(&id).await;
    assert_eq!((widget.state, widget.last_error.as_deref()), (State::Active, Some("core_error")));
    assert_eq!((lab.server.requests().len(), lab.snapshot(&id).await), (0, None), "nothing sent, nothing shown");
    let (_, listed) = call(&app, "GET", "/api/widgets", None).await;
    let row = listed["widgets"].as_array().unwrap().iter().find(|row| row["id"] == json!(id)).unwrap().clone();
    assert_eq!((row["page"].clone(), row["enabled"]["version"].clone()), (Value::Null, json!(version)));
    let opened = lab.ws.open_preview(Source::WidgetView { widget: id.clone(), version }, Asker::Local(Some(CORE))).await;
    assert!(opened.unwrap_err().to_string().starts_with("preview_unsupported"));
}

/// A page of exactly `bytes` made as a weather page is: one day's markup in
/// Chinese and English, with its quotes and line ends, again and again.
fn weather_like(bytes: usize) -> String {
    const DAY: &str = "<section class=\"day\" data-day=\"1\">\n  <h3 class=\"name\">周三 · Wednesday</h3>\n  \
        <p class=\"temps\"><span class=\"hi\">21°</span> / <span class=\"lo\">12°</span></p>\n</section>\n";
    let mut page = String::from(PAGE);
    while page.len() + DAY.len() <= bytes {
        page.push_str(DAY);
    }
    page.push_str(&" ".repeat(bytes - page.len()));
    page
}

/// Lead comment 17139: a page drafts through the Agent's own MCP endpoint as
/// its harness sends it, where the whole call is at most 128 KiB of JSON
/// (collaboration_mcp.rs `MAX_BODY_BYTES`): one as large as the experiment's
/// weather page (78,108 bytes, a quote or line end in about 3.8 of 100), and
/// one of `MAX_HTML` at least as dense. A page whose every byte is a JSON
/// escape does not fit that call, and drafts nothing.
#[tokio::test(flavor = "multi_thread")]
async fn p9_a_page_at_its_limit_drafts_through_the_agents_mcp_endpoint() {
    use rmcp::{
        model::CallToolRequestParams,
        transport::{streamable_http_client::StreamableHttpClientTransportConfig, StreamableHttpClientTransport},
        ServiceExt as _,
    };
    use std::time::Duration;
    let lab = lab().await;
    agent(&lab.ws, AGENT);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    // What Core gives the Agent's harness: its endpoint and credential.
    let config = crate::collaboration_mcp::agent_http_config(&lab.ws, AGENT, &format!("http://127.0.0.1:{port}")).unwrap();
    let token = config["headers"]["Authorization"].as_str().unwrap().strip_prefix("Bearer ").unwrap().to_owned();
    let app = crate::collaboration_mcp::router(lab.ws.clone(), port);
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let transport = StreamableHttpClientTransport::with_client(
        reqwest::Client::builder().timeout(Duration::from_secs(30)).build().unwrap(),
        StreamableHttpClientTransportConfig::with_uri(config["url"].as_str().unwrap().to_owned()).auth_header(token));
    let client = tokio::time::timeout(Duration::from_secs(10), ().serve(transport)).await.unwrap().unwrap();
    let draft = |request: &str, html: &str| {
        CallToolRequestParams::new(tools::DRAFT).with_arguments(
            json!({"requestId": request, "spec": with(page_spec(), "/view/html", json!(html))}).as_object().unwrap().clone())
    };
    let escapes = |html: &str| html.bytes().filter(|byte| matches!(byte, b'"' | b'\\' | b'\n' | b'\r' | b'\t')).count();
    for (request, bytes) in [("weather-sized", 78_108), ("at-limit", spec::MAX_HTML)] {
        let html = weather_like(bytes);
        assert!(escapes(&html) * 1000 >= html.len() * 38, "{request}: as dense as the weather page, or more");
        let called = client.call_tool(draft(request, &html)).await.unwrap();
        assert_ne!(called.is_error, Some(true), "{request}: {called:?}");
        let drafted = called.structured_content.unwrap();
        assert_eq!(drafted["needs"]["view"], json!({"bytes": bytes, "fields": ["places"], "sha256": sha(&html)}), "{request}");
    }
    let quoted = "\"".repeat(spec::MAX_HTML);
    let refused = tokio::time::timeout(Duration::from_secs(30), client.call_tool(draft("quoted", &quoted))).await.unwrap();
    assert!(refused.is_err(), "twice MAX_HTML as JSON is over the call's bound");
    let _ = client.cancel().await;
    server.abort();
    let widgets = lab.ws.stored(|store| store::list(&*store.db.read()?)).await.unwrap();
    assert_eq!(widgets.len(), 2, "the two pages, and nothing of the third");
}
