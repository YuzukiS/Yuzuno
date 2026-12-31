//! YN-310 PR B: a list the user chooses on Home (choices.rs), against the
//! lead's decisions in task comments 17130 §1–3, 17139 and the review in
//! 17196. Every refusal
//! asserts the stand-in got no forecast request. The chain tests' lab: a
//! Workspace in a temporary folder, every read to a stand-in on 127.0.0.1;
//! synthetic hosts, places and values only.
use super::{
    chain_tests::{call, lab, scope, Lab, Reply, FORECAST, GEO},
    choices::{self, Add, Asked, Chosen, Entry, Searched, Target, SEARCH_FOR},
    limits::RunLimits,
    schedule, spec,
    store::{RunStatus, Snapshot, State},
    view,
};
use crate::server::{self, RemoteEntry};
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
};
use chrono::{Duration as Span, Utc};
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::Arc};
use tower::ServiceExt;

const PAGE: &str = "<!doctype html><meta charset=\"utf-8\"><title>Places</title><main id=\"places\">…</main>\n";
const PLACE: &str = "place";

/// Places the user picks by name, searched on one host; the forecast of
/// every place at once read on another, its page given one value of each.
fn places() -> Value {
    json!({"spec":3,"title":"Places","intervalMinutes":30,"size":"wide",
        "choices":{"place":{
            "search":{"url":"https://geocode.example.test/v1/geocode?name={query}&count=10&language={locale}","each":"/results"},
            "send":{"lat":{"path":"/latitude","min":-90,"max":90,"decimals":2},"lon":{"path":"/longitude","min":-180,"max":180,"decimals":2}},
            "show":{"name":"/name","region":"/admin1","country":"/country","zone":"/timezone"},
            "max":8}},
        "source":{"type":"http",
            "url":"https://weather.example.test/v1/forecast?latitude={place.lat}&longitude={place.lon}&current=temperature_2m",
            "headers":{},"secretHeaders":{}},
        "view":{"fields":{"places":{"each":"","take":{"now":"/current/temperature_2m","zone":"/timezone"}}},"html":PAGE},
        "display":{}})
}

/// What the search stand-in answers: two places of one name, a third, and
/// one out of range; each with more than the definition takes.
fn found() -> Value {
    json!({"results":[
        {"name":"Riverton","admin1":"Wyoming","country":"United States","timezone":"America/Denver","latitude":43.02496,
            "longitude":-108.3801,"population":10000,"elevation":1500},
        {"name":"Riverton","admin1":"Utah","country":"United States","timezone":"America/Denver","latitude":40.52189,
            "longitude":-111.9391},
        {"name":"Berlin","admin1":"Land Berlin","country":"Germany","timezone":"Europe/Berlin","latitude":52.52437,
            "longitude":13.41053},
        {"name":"Nowhere","latitude":95.0,"longitude":0.0}]})
}

/// A forecast of one place, the coordinates echoed beside it.
fn one(now: f64, zone: &str) -> Value {
    json!({"latitude":52.52,"longitude":13.419998,"timezone":zone,"current":{"time":1767150000,"temperature_2m":now}})
}

fn many(places: &[(f64, &str)]) -> Value {
    Value::Array(places.iter().map(|(now, zone)| one(*now, zone)).collect())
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

fn without(mut value: Value, field: &str) -> Value {
    value.as_object_mut().unwrap().remove(field);
    value
}

fn code(error: &anyhow::Error) -> String {
    error.to_string().split(':').next().unwrap().to_owned()
}

fn refusal(value: &Value) -> String {
    code(&spec::parse(value).unwrap_err())
}

async fn search(lab: &Lab, id: &str, version: i64, query: &str, entry: Entry) -> anyhow::Result<Searched> {
    choices::search(&lab.ws, id, PLACE, Asked { version, query: query.into(), locale: Some("zh".into()) }, entry).await
}

/// What Home sends for candidate `index` of `found`, as it showed it.
fn pick(found: &Searched, index: usize, version: i64) -> Add {
    let candidate = &found.candidates[index];
    Add { search: found.search.clone(), candidate: index, version, send: candidate.send.clone(), show: candidate.show.clone(),
        target: found.target.clone() }
}

async fn list(lab: &Lab, id: &str) -> choices::List {
    let id = id.to_owned();
    lab.ws.stored(move |store| choices::list(&*store.db.read()?, &id, PLACE)).await.unwrap()
}

/// A widget drafted with `places()` and the places at `indexes` of
/// `found()` added to it, never enabled: no forecast read.
async fn drafted(lab: &Lab, indexes: &[usize]) -> String {
    lab.reply(GEO, Reply::Ok(found()));
    let id = lab.draft(places()).await;
    for &index in indexes {
        let found = search(lab, &id, 1, "Riverton", Entry::Local).await.unwrap();
        assert!(choices::add(&lab.ws, &id, PLACE, pick(&found, index, 1), Entry::Local).await.unwrap().added);
    }
    id
}

/// The trial body a page sends that confirms sending the list for `used`.
fn confirming(offer: &super::authorize::Offer, used: &str) -> Value {
    let mut asked = scope(offer);
    asked["sendChoices"] = json!({"use": used});
    asked
}

/// What a change answered is the list as a read gives it right after, by
/// Core and on Home's list: its revision, items in order and default (lead
/// comment 17154: another device compares revisions).
async fn answered_as_kept(lab: &Lab, id: &str, answer: &Value) -> i64 {
    let kept = list(lab, id).await;
    assert_eq!(answer, &kept.view(8), "the answer is the list as kept");
    let mut listed = row(lab, id).await["choices"].clone();
    listed.as_object_mut().unwrap().retain(|key, _| key != "name" && key != "confirmed");
    assert_eq!(answer, &listed, "and as Home lists it next");
    kept.revision
}

async fn row(lab: &Lab, id: &str) -> Value {
    let app = server::router(lab.ws.clone(), lab.ws.data_dir.join("assets"));
    let (status, listed) = call(&app, "GET", "/api/widgets", None).await;
    assert_eq!(status, StatusCode::OK);
    listed["widgets"].as_array().unwrap().iter().find(|row| row["id"] == json!(id)).unwrap().clone()
}

#[test]
fn c1_a_list_parses_and_each_refusal_has_its_code() {
    let parsed = spec::parse(&places()).unwrap();
    assert_eq!(parsed.choices["place"].max, 8);
    spec::parse(&with(places(), "/choices/place/search/url", json!("https://geocode.example.test/v1/geocode?name={query}"))).unwrap();
    let list = |pointer: &str, to: Value| with(places(), &format!("/choices/place{pointer}"), to);
    let source = |url: &str| with(places(), "/source/url", json!(url));
    let cases: Vec<(Value, &str)> = vec![
        // A list is spec 3's, for a page of its own, and one.
        (with(places(), "/spec", json!(2)), "spec_invalid"),
        (with(without(places(), "view"), "/display", json!({"metrics":[{"label":"Now","path":"/0/current/temperature_2m"}]})),
            "choices"),
        (with(places(), "/choices/city", places()["choices"]["place"].clone()), "choices"),
        (with(places(), "/choices/Place", places()["choices"]["place"].clone()), "choices"),
        // Its search: https, the text typed once, Home's language at most, nothing else, no header or key.
        (list("/search/url", json!("http://geocode.example.test/v1/geocode?name={query}")), "choices"),
        (list("/search/url", json!("https://geocode.example.test/v1/geocode?count=10")), "choices"),
        (list("/search/url", json!("https://geocode.example.test/v1/geocode?name={query}&other={query}")), "choices"),
        (list("/search/url", json!("https://geocode.example.test/v1/geocode?name={query}&key={city}")), "choices"),
        (list("/search/headers", json!({"x-api-key": "v"})), "choices"),
        (list("/search/secretHeaders", json!({"x-api-key": "geo-key"})), "choices"),
        (list("/items", json!([{"lat": 1}])), "choices"),
        // Numbers in a range with at most two decimals; texts at pointers of their own; 1 to 8 items.
        (list("/send/lat/decimals", json!(3)), "choices"),
        (list("/send/lat/min", json!(90)), "choices"),
        (list("/send/lat/path", json!("")), "choices"),
        (list("/send", json!({})), "reference"),
        (list("/show", json!({})), "choices"),
        (list("/show/name", json!("")), "choices"),
        (list("/max", json!(0)), "choices"),
        (list("/max", json!(9)), "choices"),
        // The source alone takes the list's numbers, each of them, and only those.
        (source("https://weather.example.test/v1/forecast?latitude={place.lat}"), "choices"),
        (source("https://weather.example.test/v1/forecast?latitude={place.lat}&longitude={place.lon}&a={place.alt}"), "reference"),
        (with(with(places(), "/before", json!([{"id":"geo","source":{"type":"http",
            "url":"https://weather.example.test/v1/geocode?lat={place.lat}","headers":{},"secretHeaders":{}},
            "keep":{"zone":{"path":"/zone","type":"text"}}}])), "/source/url",
            json!("https://weather.example.test/v1/forecast?latitude={place.lat}&longitude={place.lon}&zone={geo.zone}")), "flow"),
        (with(places(), "/before", json!([{"id":"place","source":{"type":"http","url":"https://weather.example.test/v1/a",
            "headers":{},"secretHeaders":{}},"keep":{"lat":{"path":"/lat","type":"number"}}}])), "steps"),
        // Its page takes one value of each item, never what is sent, and reads with no key.
        (with(places(), "/view/fields/zone", json!({"path": "/0/timezone"})), "view"),
        (with(places(), "/view/fields/places/take/lat", json!("/latitude")), "view"),
        (with(places(), "/source/secretHeaders", json!({"x-api-key": "weather-key"})), "view"),
    ];
    for (value, expected) in cases {
        assert_eq!(refusal(&value), expected, "{value}");
    }
}

/// The text typed and Home's language go to the search host alone; Home is
/// given the candidates as the definition takes them, never the answer.
#[tokio::test(flavor = "multi_thread")]
async fn c2_a_search_sends_what_was_typed_to_its_host_and_gives_candidates_alone() {
    let lab = lab().await;
    let id = drafted(&lab, &[]).await;
    let found = search(&lab, &id, 1, " Riverton ", Entry::Local).await.unwrap();
    assert_eq!(lab.sent(GEO), ["/v1/geocode?name=Riverton&count=10&language=zh"]);
    assert_eq!(found.candidates.len(), 3, "the place out of range is none");
    assert_eq!(found.candidates[0].send, BTreeMap::from([("lat".to_owned(), 43.02), ("lon".to_owned(), -108.38)]));
    assert_eq!(found.candidates[1].show["region"].as_deref(), Some("Utah"));
    assert_eq!(found.target, Target { host: "weather.example.test".into(), path: "/v1/forecast".into(),
        params: vec![("latitude".into(), "lat".into()), ("longitude".into(), "lon".into())] });
    assert_eq!(found.interval_minutes, 30);
    let text = serde_json::to_string(&found).unwrap();
    for left in ["population", "elevation", "43.02496", "Nowhere", "results"] {
        assert!(!text.contains(left), "{left} reached Home: {text}");
    }
    // Written as data in its parameter.
    search(&lab, &id, 1, "São Paulo/&x=1", Entry::Local).await.unwrap();
    assert_eq!(lab.sent(GEO)[1], "/v1/geocode?name=S%C3%A3o%20Paulo%2F%26x%3D1&count=10&language=zh");
    // Refused before anything is sent.
    let long = "a".repeat(65);
    for query in ["", "   ", long.as_str(), "Riv\u{7}"] {
        assert_eq!(code(&search(&lab, &id, 1, query, Entry::Local).await.unwrap_err()), "invalid_input", "{query:?}");
    }
    let french = choices::search(&lab.ws, &id, PLACE, Asked { version: 1, query: "Paris".into(), locale: Some("fr".into()) }, Entry::Local);
    assert_eq!(code(&french.await.unwrap_err()), "invalid_input");
    assert_eq!(code(&search(&lab, &id, 2, "Paris", Entry::Local).await.unwrap_err()), "not_found");
    let other = choices::search(&lab.ws, &id, "city", Asked { version: 1, query: "Paris".into(), locale: None }, Entry::Local);
    assert_eq!(code(&other.await.unwrap_err()), "not_found");
    assert_eq!((lab.count(GEO), lab.count(FORECAST)), (2, 0));
}

/// A place is added only as Core found it and Home showed it, for this
/// widget, version, list and entry, once; a draft's is kept for its trial
/// and reads nothing.
#[tokio::test(flavor = "multi_thread")]
async fn c3_a_place_is_added_only_as_found_and_shown_and_a_drafts_reads_nothing() {
    let lab = lab().await;
    let id = drafted(&lab, &[]).await;
    let other = drafted(&lab, &[]).await;
    assert_eq!(lab.redraft(&id, with(places(), "/title", json!("Places 2"))).await, 2);
    let found = search(&lab, &id, 1, "Riverton", Entry::Local).await.unwrap();
    let elsewhere = search(&lab, &other, 1, "Riverton", Entry::Local).await.unwrap();
    let add = |asked: Add, entry: Entry| choices::add(&lab.ws, &id, PLACE, asked, entry);
    let changed = |change: &dyn Fn(&mut Add)| {
        let mut asked = pick(&found, 0, 1);
        change(&mut asked);
        asked
    };
    let cases: Vec<(Add, Entry, &str)> = vec![
        (Add { search: "s-forged".into(), ..pick(&found, 0, 1) }, Entry::Local, "search_missing"),
        (Add { search: elsewhere.search.clone(), ..pick(&elsewhere, 0, 1) }, Entry::Local, "search_other"),
        (pick(&found, 0, 2), Entry::Local, "search_other"),
        (pick(&found, 0, 1), Entry::Phone(7), "search_other"),
        (Add { candidate: 9, ..pick(&found, 0, 1) }, Entry::Local, "candidate_missing"),
        (changed(&|asked| *asked.send.get_mut("lat").unwrap() += 0.01), Entry::Local, "candidate_changed"),
        (changed(&|asked| { asked.send.remove("lon"); }), Entry::Local, "candidate_changed"),
        (changed(&|asked| { asked.show.insert("name".into(), Some("Riverton!".into())); }), Entry::Local, "candidate_changed"),
        (changed(&|asked| asked.target.host = "other.example.test".into()), Entry::Local, "target_changed"),
        (changed(&|asked| asked.target.path = "/v1/forecast2".into()), Entry::Local, "target_changed"),
        (changed(&|asked| asked.target.params.reverse()), Entry::Local, "target_changed"),
    ];
    for (asked, entry, expected) in cases {
        let refused = add(asked, entry).await.unwrap_err();
        assert_eq!(code(&refused), expected, "{refused}");
    }
    assert_eq!(list(&lab, &id).await, choices::List::default());
    let added = add(pick(&found, 0, 1), Entry::Local).await.unwrap();
    assert!(added.added, "{added:?}");
    assert_eq!(answered_as_kept(&lab, &id, &added.list).await, 1, "a first place is revision 1, as written and as answered");
    let kept = list(&lab, &id).await;
    assert_eq!((kept.revision, kept.items.len(), kept.items[0].send["lat"]), (1, 1, 43.02));
    assert_eq!(kept.used_for, choices::use_of(&spec::parse(&places()).unwrap(), PLACE).unwrap());
    assert_eq!(code(&add(pick(&found, 0, 1), Entry::Local).await.unwrap_err()), "search_used");
    let again = search(&lab, &id, 1, "Riverton", Entry::Local).await.unwrap();
    assert_eq!(code(&add(pick(&again, 0, 1), Entry::Local).await.unwrap_err()), "choices_duplicate");
    // Expired, after an add that failed gave it back.
    lab.ws.widgets.searches.age(&again.search, SEARCH_FOR);
    assert_eq!(code(&add(pick(&again, 1, 1), Entry::Local).await.unwrap_err()), "search_expired");
    assert_eq!((list(&lab, &id).await.items.len(), lab.count(FORECAST)), (1, 0));
}

/// The trial reads the list as offered and its ID enables that list alone;
/// an empty list is tried with nothing sent.
#[tokio::test(flavor = "multi_thread")]
async fn c4_a_trial_reads_the_list_it_names_and_enables_no_other() {
    let lab = lab().await;
    let id = drafted(&lab, &[]).await;
    let empty = lab.try_now(&id, 1).await.unwrap_err();
    assert_eq!(code(&empty), "choices_empty", "{empty}");
    assert_eq!(code(&lab.enable(&id, 1).await.unwrap_err()), "choices_empty");
    let found = search(&lab, &id, 1, "Berlin", Entry::Local).await.unwrap();
    assert!(choices::add(&lab.ws, &id, PLACE, pick(&found, 2, 1), Entry::Local).await.unwrap().added);
    let offered = lab.offer(&id, 1).await.unwrap();
    let shown = &offered.choices.as_ref().unwrap()["place"];
    assert_eq!((shown["items"][0]["send"].clone(), shown["confirmed"].clone()), (json!({"lat": 52.52, "lon": 13.41}), json!(true)));
    lab.reply(FORECAST, Reply::Ok(one(6.5, "Europe/Berlin")));
    let first = lab.try_now(&id, 1).await.unwrap();
    assert!(first.trial_id.is_some(), "{first:?}");
    let berlin = list(&lab, &id).await.items[0].id.clone();
    assert_eq!(first.snapshot.clone().unwrap(), json!({"view": {"places": [{"now": 6.5, "zone": "Europe/Berlin"}]},
        "chosen": {"place": [berlin]}}));
    assert_eq!(lab.sent(FORECAST), ["/v1/forecast?latitude=52.52&longitude=13.41&current=temperature_2m"]);

    // Tried with Berlin, then Riverton added (a search adds one place: searched again): that trial enables nothing.
    let again = search(&lab, &id, 1, "Riverton", Entry::Local).await.unwrap();
    assert!(choices::add(&lab.ws, &id, PLACE, pick(&again, 0, 1), Entry::Local).await.unwrap().added);
    let now = lab.offer(&id, 1).await.unwrap();
    assert_ne!(now.flow_digest, offered.flow_digest);
    for flow in [&offered.flow_digest, &now.flow_digest] {
        let refused = schedule::enable(&lab.ws, &id, 1, now.hash.clone(), now.targets.clone(), now.account.clone(), Some(flow.clone()),
            first.trial_id.clone()).await.unwrap_err();
        assert_eq!(code(&refused), "offer_changed", "{refused}");
    }
    // One item for each, or no trial ID.
    lab.reply(FORECAST, Reply::Ok(one(6.5, "Europe/Berlin")));
    let short = lab.try_now(&id, 1).await.unwrap();
    assert_eq!((short.error.as_deref(), short.trial_id.is_none()), (Some("view_items"), true));
    lab.reply(FORECAST, Reply::Ok(many(&[(6.5, "Europe/Berlin"), (-3.0, "America/Denver")])));
    lab.enable(&id, 1).await.unwrap();
    assert_eq!(lab.sent(FORECAST).last().unwrap(), "/v1/forecast?latitude=52.52%2C43.02&longitude=13.41%2C-108.38&current=temperature_2m");
    assert_eq!((lab.widget(&id).await.state, list(&lab, &id).await.items.len()), (State::Active, 2), "its places stay with it");
}

/// Nothing of the card changed: its snapshot and time, its list and default,
/// and it is neither paused nor backed off.
async fn unchanged(lab: &Lab, id: &str, before: &Snapshot, kept: &choices::List) {
    assert_eq!(lab.snapshot(id).await.as_ref(), Some(before), "the snapshot and its time stay");
    assert_eq!(&list(lab, id).await, kept, "the list and its default stay");
    let widget = lab.widget(id).await;
    assert_eq!((widget.state, widget.failures, widget.last_error.as_deref(), widget.retry_at.as_deref()),
        (State::Active, 0, None, None), "nothing paused or backed off");
}

/// Once enabled, a place is added only with a read of the new list that
/// answers each place; a failed one changes nothing and pauses nothing.
#[tokio::test(flavor = "multi_thread")]
async fn c5_a_place_added_once_enabled_is_read_first_and_kept_with_its_read() {
    let lab = lab().await;
    let id = drafted(&lab, &[2]).await;
    lab.reply(FORECAST, Reply::Ok(one(6.5, "Europe/Berlin")));
    lab.enable(&id, 1).await.unwrap();
    assert_eq!(lab.run(Utc::now()).await.len(), 1);
    let (before, kept) = (lab.snapshot(&id).await.unwrap(), list(&lab, &id).await);
    let found = search(&lab, &id, 1, "Riverton", Entry::Local).await.unwrap();
    let sent = lab.count(FORECAST);

    lab.reply(FORECAST, Reply::Status(500));
    let failed = choices::add(&lab.ws, &id, PLACE, pick(&found, 0, 1), Entry::Local).await.unwrap();
    assert_eq!((failed.added, failed.error.as_deref()), (false, Some("http_500")));
    unchanged(&lab, &id, &before, &kept).await;
    assert_eq!(answered_as_kept(&lab, &id, &failed.list).await, kept.revision, "a failure answers the list as it was, its revision kept");
    lab.reply(FORECAST, Reply::Ok(one(6.5, "Europe/Berlin")));
    let short = choices::add(&lab.ws, &id, PLACE, pick(&found, 0, 1), Entry::Local).await.unwrap();
    assert_eq!((short.added, short.error.as_deref()), (false, Some("view_items")));
    unchanged(&lab, &id, &before, &kept).await;
    assert_eq!(lab.count(FORECAST), sent + 2);
    assert!(lab.sent(FORECAST).last().unwrap().contains("latitude=52.52%2C43.02&longitude=13.41%2C-108.38"));

    // The same pick, tried again, is kept with its read.
    lab.reply(FORECAST, Reply::Ok(many(&[(7.0, "Europe/Berlin"), (-3.0, "America/Denver")])));
    let added = choices::add(&lab.ws, &id, PLACE, pick(&found, 0, 1), Entry::Local).await.unwrap();
    assert!(added.added, "{added:?}");
    assert_eq!(answered_as_kept(&lab, &id, &added.list).await, kept.revision + 1);
    let now = list(&lab, &id).await;
    assert_eq!((now.revision, now.items.len()), (kept.revision + 1, 2));
    let after = lab.snapshot(&id).await.unwrap();
    assert_ne!(after.observed_at, before.observed_at);
    assert_eq!(after.body["chosen"]["place"], json!([now.items[0].id, now.items[1].id]));
    assert_eq!(after.body["view"]["places"][1], json!({"now": -3.0, "zone": "America/Denver"}));

    // A source that asks to wait: nothing changes, Home is told when, and nothing is sent before then.
    let utah = search(&lab, &id, 1, "Riverton", Entry::Local).await.unwrap();
    lab.reply(FORECAST, Reply::Limited(120));
    let limited = choices::add(&lab.ws, &id, PLACE, pick(&utah, 1, 1), Entry::Local).await.unwrap();
    assert_eq!((limited.added, limited.error.as_deref()), (false, Some("rate_limited_429")));
    let until = chrono::DateTime::parse_from_rfc3339(limited.retry_at.as_deref().unwrap()).unwrap();
    assert!(until > Utc::now() + Span::seconds(100), "as its source asked: {until}");
    let sent = lab.count(FORECAST);
    let held = choices::add(&lab.ws, &id, PLACE, pick(&utah, 1, 1), Entry::Local).await.unwrap();
    assert_eq!((held.added, held.error.as_deref(), held.retry_at.as_deref(), lab.count(FORECAST)),
        (false, Some("rate_limited"), limited.retry_at.as_deref(), sent), "nothing sent before then");
    assert_eq!(list(&lab, &id).await, now);
    assert_eq!(answered_as_kept(&lab, &id, &held.list).await, now.revision);
    let after = lab.snapshot(&id).await.unwrap();
    unchanged(&lab, &id, &after, &now).await;
}

/// Two confirmations of one pick at once read once.
#[tokio::test(flavor = "multi_thread")]
async fn c6_a_pick_confirmed_twice_at_once_is_read_once() {
    let lab = lab().await;
    let id = drafted(&lab, &[2]).await;
    lab.reply(FORECAST, Reply::Ok(one(6.5, "Europe/Berlin")));
    lab.enable(&id, 1).await.unwrap();
    let found = search(&lab, &id, 1, "Riverton", Entry::Local).await.unwrap();
    let sent = lab.count(FORECAST);
    lab.reply(FORECAST, Reply::Slow(many(&[(7.0, "Europe/Berlin"), (-3.0, "America/Denver")]), 300));
    let (first, second) = tokio::join!(choices::add(&lab.ws, &id, PLACE, pick(&found, 0, 1), Entry::Local),
        choices::add(&lab.ws, &id, PLACE, pick(&found, 0, 1), Entry::Local));
    let outcomes: Vec<String> = [first, second].into_iter()
        .map(|added| added.map_or_else(|error| code(&error), |added| format!("added {}", added.added))).collect();
    assert!(outcomes.contains(&"added true".to_owned()) && outcomes.contains(&"search_busy".to_owned()), "{outcomes:?}");
    assert_eq!((lab.count(FORECAST), list(&lab, &id).await.items.len()), (sent + 1, 2));
}

/// A run that read the list before a place was added writes nothing over
/// the add's read.
#[tokio::test(flavor = "multi_thread")]
async fn c7_a_late_run_of_the_list_before_writes_nothing_over_an_add() {
    let lab = lab().await;
    let id = drafted(&lab, &[2]).await;
    lab.reply(FORECAST, Reply::Ok(one(6.5, "Europe/Berlin")));
    lab.enable(&id, 1).await.unwrap();
    let found = search(&lab, &id, 1, "Riverton", Entry::Local).await.unwrap();
    let (there, go) = lab.hold_at("commit");
    lab.reply(FORECAST, Reply::Ok(one(1.0, "Europe/Berlin")));
    let started = lab.tick(Utc::now()).await;
    assert_eq!(started.len(), 1);
    there.await.unwrap();
    lab.reply(FORECAST, Reply::Ok(many(&[(7.0, "Europe/Berlin"), (-3.0, "America/Denver")])));
    assert!(choices::add(&lab.ws, &id, PLACE, pick(&found, 0, 1), Entry::Local).await.unwrap().added);
    let added = lab.snapshot(&id).await.unwrap();
    go.send(()).unwrap();
    lab.settle(&id).await;
    assert_eq!(lab.snapshot(&id).await.unwrap(), added, "the late run wrote nothing");
    let late = lab.runs(&id).await.into_iter().find(|run| run.id == started[0].id).unwrap();
    assert_eq!((late.status, late.reason.as_deref()), (RunStatus::Cancelled, Some("superseded")));
}

/// Removing, ordering and the default read nothing; a page is given the
/// places the list holds alone; an empty list is read no more, and a place
/// added to it is read first.
#[tokio::test(flavor = "multi_thread")]
async fn c8_removing_reads_nothing_and_an_empty_list_reads_no_more_until_a_place_is_added() {
    let lab = lab().await;
    let id = drafted(&lab, &[2, 0]).await;
    lab.reply(FORECAST, Reply::Ok(many(&[(6.5, "Europe/Berlin"), (-3.0, "America/Denver")])));
    lab.enable(&id, 1).await.unwrap();
    lab.run(Utc::now()).await;
    let (sent, items) = (lab.count(FORECAST), list(&lab, &id).await.items);
    let (berlin, riverton) = (items[0].id.clone(), items[1].id.clone());

    let at = list(&lab, &id).await.revision;
    let defaulted = choices::set_default(&lab.ws, &id, PLACE, Some(riverton.clone())).await.unwrap();
    assert_eq!(answered_as_kept(&lab, &id, &defaulted).await, at + 1);
    let ordered = choices::order(&lab.ws, &id, PLACE, vec![riverton.clone(), berlin.clone()]).await.unwrap();
    assert_eq!(answered_as_kept(&lab, &id, &ordered).await, at + 2);
    let shown = row(&lab, &id).await;
    assert_eq!(shown["snapshot"]["body"]["view"]["places"][0], json!({"now": -3.0, "zone": "America/Denver"}));
    assert_eq!((shown["choices"]["default"].clone(), shown["choices"]["items"][0]["id"].clone()), (json!(riverton), json!(riverton)));
    let text = shown.to_string();
    for sent in ["52.52", "13.41", "43.02", "\"send\""] {
        assert!(!text.contains(sent), "{sent} is in Home's list row: {text}");
    }
    assert_eq!(code(&choices::order(&lab.ws, &id, PLACE, vec![berlin.clone()]).await.unwrap_err()), "choices_changed");
    assert_eq!(list(&lab, &id).await.revision, at + 2, "a refused change writes no revision");

    let removed = choices::remove(&lab.ws, &id, PLACE, riverton.clone()).await.unwrap();
    assert_eq!(answered_as_kept(&lab, &id, &removed).await, at + 3);
    let shown = row(&lab, &id).await;
    assert_eq!(shown["snapshot"]["body"], json!({"view": {"places": [{"now": 6.5, "zone": "Europe/Berlin"}]},
        "chosen": {"place": [berlin]}}));
    assert_eq!(shown["choices"]["default"], Value::Null);
    let emptied = choices::remove(&lab.ws, &id, PLACE, berlin.clone()).await.unwrap();
    assert_eq!(answered_as_kept(&lab, &id, &emptied).await, at + 4);
    assert_eq!((lab.snapshot(&id).await, row(&lab, &id).await["snapshot"].clone()), (None, Value::Null), "cleared at once");
    assert!(lab.tick(Utc::now() + Span::minutes(31)).await.is_empty(), "an empty list is read no more");
    assert!(lab.tick(Utc::now() + Span::hours(5)).await.is_empty());
    assert_eq!(lab.count(FORECAST), sent);

    let found = search(&lab, &id, 1, "Berlin", Entry::Local).await.unwrap();
    lab.reply(FORECAST, Reply::Ok(one(5.0, "Europe/Berlin")));
    let readded = choices::add(&lab.ws, &id, PLACE, pick(&found, 2, 1), Entry::Local).await.unwrap();
    assert!(readded.added, "{readded:?}");
    assert_eq!(answered_as_kept(&lab, &id, &readded.list).await, at + 5);
    assert_eq!(lab.sent(FORECAST).last().unwrap(), "/v1/forecast?latitude=52.52&longitude=13.41&current=temperature_2m");
    assert_eq!(lab.snapshot(&id).await.unwrap().body["view"]["places"], json!([{"now": 5.0, "zone": "Europe/Berlin"}]));
}

/// A version that sends the list otherwise, on the same host too, is tried
/// only as the user confirms that use; one that changes only its page is
/// tried with the list as it is.
#[tokio::test(flavor = "multi_thread")]
async fn c9_another_use_of_the_list_is_confirmed_anew_and_a_new_page_keeps_it() {
    let lab = lab().await;
    let id = drafted(&lab, &[2]).await;
    lab.reply(FORECAST, Reply::Ok(one(6.5, "Europe/Berlin")));
    lab.enable(&id, 1).await.unwrap();
    lab.reply("/v1/forecast2", Reply::Ok(one(7.5, "Europe/Berlin")));
    let moved = with(places(), "/source/url",
        json!("https://weather.example.test/v1/forecast2?latitude={place.lat}&longitude={place.lon}&current=temperature_2m"));
    let swapped = with(places(), "/source/url",
        json!("https://weather.example.test/v1/forecast?latitude={place.lon}&longitude={place.lat}&current=temperature_2m"));
    let wider = with(places(), "/choices/place/send/lat/decimals", json!(1));
    let restyled = with(places(), "/view/html", json!(PAGE.replace("Places", "Cities")));
    let taller = with(with(places(), "/choices/place/send/alt", json!({"path": "/elevation", "min": -500, "max": 9000, "decimals": 0})),
        "/source/url", json!("https://weather.example.test/v1/forecast?latitude={place.lat}&longitude={place.lon}&elevation={place.alt}\
            &current=temperature_2m"));
    let mut versions = Vec::new();
    for spec in [moved, swapped, wider, restyled, taller] {
        versions.push(lab.redraft(&id, spec).await);
    }
    let (sent, other) = (lab.count(FORECAST), lab.count("/v1/forecast2"));
    for version in &versions[..3] {
        let offer = lab.offer(&id, *version).await.unwrap();
        assert_eq!(offer.choices.as_ref().unwrap()["place"]["confirmed"], json!(false));
        assert_eq!(code(&lab.try_now(&id, *version).await.unwrap_err()), "choices_not_confirmed");
        let wrong = schedule::trial(&lab.ws, &id, *version, Some(confirming(&offer, "another"))).await.unwrap_err();
        assert_eq!(code(&wrong), "offer_changed");
    }
    assert_eq!((lab.count(FORECAST), lab.count("/v1/forecast2")), (sent, other), "nothing sent before the user confirms");
    let restyled = lab.offer(&id, versions[3]).await.unwrap();
    assert_eq!(restyled.choices.as_ref().unwrap()["place"]["confirmed"], json!(true));
    assert!(lab.try_now(&id, versions[3]).await.unwrap().trial_id.is_some());
    // A version that sends a number the places were not picked with sends none of them, confirmed or not.
    let taller = lab.offer(&id, versions[4]).await.unwrap();
    assert_eq!(taller.choices.as_ref().unwrap()["place"]["complete"], json!(false));
    let used = taller.choices.as_ref().unwrap()["place"]["use"].as_str().unwrap().to_owned();
    assert_eq!(code(&lab.try_now(&id, versions[4]).await.unwrap_err()), "choices_incomplete");
    assert_eq!(code(&schedule::trial(&lab.ws, &id, versions[4], Some(confirming(&taller, &used))).await.unwrap_err()), "choices_incomplete");
    assert_eq!(lab.count(FORECAST), sent + 1, "the restyled trial alone read");

    // Confirmed for the moved path, it reads there and keeps the list for that use once enabled.
    let offer = lab.offer(&id, versions[0]).await.unwrap();
    let used = offer.choices.as_ref().unwrap()["place"]["use"].as_str().unwrap().to_owned();
    let tried = schedule::trial(&lab.ws, &id, versions[0], Some(confirming(&offer, &used))).await.unwrap();
    assert_eq!(lab.sent("/v1/forecast2"), ["/v1/forecast2?latitude=52.52&longitude=13.41&current=temperature_2m"]);
    schedule::enable(&lab.ws, &id, versions[0], offer.hash, offer.targets, offer.account, Some(offer.flow_digest), tried.trial_id)
        .await.unwrap();
    assert_eq!(list(&lab, &id).await.used_for, used);
    assert_eq!(lab.offer(&id, 1).await.unwrap().choices.unwrap()["place"]["confirmed"], json!(false), "the first use is not reused");
}

/// The routes are the user's, from the entry that searched; an Agent's
/// credential reaches none and its draft carries no list's items.
#[tokio::test(flavor = "multi_thread")]
async fn c10_only_the_users_page_through_the_entry_that_searched_adds_a_place() {
    let lab = lab().await;
    let id = drafted(&lab, &[]).await;
    let app = server::router(lab.ws.clone(), lab.ws.data_dir.join("assets"));
    let at = |what: &str| format!("/api/widgets/{id}/choices/place/{what}");
    let (status, found) = call(&app, "POST", &at("search"), Some(json!({"version": 1, "query": "Berlin", "locale": "en"}))).await;
    assert_eq!(status, StatusCode::OK, "{found}");
    let candidate = found["candidates"][2].clone();
    let body = json!({"search": found["search"], "candidate": 2, "version": 1, "send": candidate["send"], "show": candidate["show"],
        "target": found["target"]});
    let send = |body: Value, agent: bool, phone: Option<Arc<RemoteEntry>>| {
        let mut request = Request::builder().method("POST").uri(at("items")).header("host", "127.0.0.1:4317")
            .header("x-yuzuno-client", "desktop").header("content-type", "application/json");
        if agent {
            request = request.header("authorization", "Bearer agent-token-synthetic");
        }
        let mut request = request.body(Body::from(body.to_string())).unwrap();
        if let Some(entry) = phone {
            request.extensions_mut().insert(entry);
        }
        let app = app.clone();
        async move {
            let response = app.oneshot(request).await.unwrap();
            let status = response.status();
            (status, serde_json::from_slice::<Value>(&to_bytes(response.into_body(), 1 << 16).await.unwrap()).unwrap_or(Value::Null))
        }
    };
    let (status, _) = send(body.clone(), true, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    for what in ["search", "items", "remove", "order", "default"] {
        let request = Request::builder().method("POST").uri(at(what)).header("host", "127.0.0.1:4317").header("x-yuzuno-client", "desktop")
            .header("content-type", "application/json").header("authorization", "Bearer agent-token-synthetic")
            .body(Body::from("{}")).unwrap();
        assert_eq!(app.clone().oneshot(request).await.unwrap().status(), StatusCode::FORBIDDEN, "{what}");
    }
    let phone = Arc::new(RemoteEntry::new("https://phone.example.ts.net", "user@example.com").unwrap());
    let (status, refused) = send(body.clone(), false, Some(phone)).await;
    assert_eq!((status, refused["error"].as_str()), (StatusCode::BAD_REQUEST, Some("search_other")), "{refused}");
    let (status, added) = send(body, false, None).await;
    assert_eq!((status, added["added"].clone()), (StatusCode::OK, json!(true)), "{added}");
    assert_eq!(lab.count(FORECAST), 0);
    // An Agent's draft names how a list is searched for, never its items.
    let carried = with(places(), "/choices/place/items", json!([{"id": "c-1", "send": {"lat": 1.0, "lon": 2.0}}]));
    assert_eq!(refusal(&carried), "choices");
}

/// A place whose read is out while another device changes the list, or
/// while the widget is paused, is kept with nothing: the other change
/// stands, the card's data stays, and the answer is the list as it is now
/// (lead decision 17139).
#[tokio::test(flavor = "multi_thread")]
async fn c11_a_read_out_while_the_list_changes_or_the_widget_pauses_keeps_nothing() {
    let lab = lab().await;
    let id = drafted(&lab, &[2, 0]).await;
    lab.reply(FORECAST, Reply::Ok(many(&[(6.5, "Europe/Berlin"), (-3.0, "America/Denver")])));
    lab.enable(&id, 1).await.unwrap();
    lab.run(Utc::now()).await;
    let before = lab.snapshot(&id).await.unwrap();
    let riverton = list(&lab, &id).await.items[1].id.clone();
    let adding = |found: &Searched| {
        let (ws, id, asked) = (lab.ws.clone(), id.clone(), pick(found, 1, 1));
        tokio::spawn(async move { choices::add(&ws, &id, PLACE, asked, Entry::Local).await })
    };

    // Another device removes a place while the new list is read.
    let found = search(&lab, &id, 1, "Riverton", Entry::Local).await.unwrap();
    lab.reply(FORECAST, Reply::Ok(many(&[(7.0, "Europe/Berlin"), (-3.0, "America/Denver"), (1.0, "America/Denver")])));
    let (there, go) = lab.hold_at("choice");
    let add = adding(&found);
    there.await.unwrap();
    let removed = choices::remove(&lab.ws, &id, PLACE, riverton).await.unwrap();
    go.send(()).unwrap();
    let late = add.await.unwrap().unwrap();
    assert_eq!((late.added, late.error.as_deref()), (false, Some("choices_changed")), "{late:?}");
    assert_eq!(late.list, removed, "answered as the other device left it");
    answered_as_kept(&lab, &id, &late.list).await;
    assert_eq!(lab.snapshot(&id).await.unwrap(), before, "its read wrote nothing");

    // The widget paused while the new list is read: nothing is kept, and it stays paused.
    let found = search(&lab, &id, 1, "Riverton", Entry::Local).await.unwrap();
    lab.reply(FORECAST, Reply::Ok(many(&[(7.0, "Europe/Berlin"), (1.0, "America/Denver")])));
    let (there, go) = lab.hold_at("choice");
    let add = adding(&found);
    there.await.unwrap();
    assert!(schedule::pause(&lab.ws, &id).await.unwrap());
    go.send(()).unwrap();
    let late = add.await.unwrap().unwrap();
    assert_eq!((late.added, late.error.as_deref()), (false, Some("choices_changed")), "{late:?}");
    assert_eq!(late.list, removed, "the list as the other device left it");
    assert_eq!(lab.snapshot(&id).await.unwrap(), before);
    assert_eq!(lab.widget(&id).await.state, State::Paused);
}

/// A request not yet sent when the widget pauses, starts again under
/// another epoch or loses a place sends nothing of the list before (lead
/// comment 17196 §1): an add's, checked as a run's step is right before it
/// is sent, and a scheduled run's of a list emptied meanwhile.
#[tokio::test(flavor = "multi_thread")]
async fn c12_a_read_waiting_for_its_turn_sends_nothing_once_the_widget_or_its_list_changed() {
    let lab = lab().await;
    let id = drafted(&lab, &[2, 0]).await;
    lab.reply(FORECAST, Reply::Ok(many(&[(6.5, "Europe/Berlin"), (-3.0, "America/Denver")])));
    lab.enable(&id, 1).await.unwrap();
    lab.run(Utc::now()).await;
    let before = lab.snapshot(&id).await.unwrap();
    let items = list(&lab, &id).await.items;
    let (berlin, riverton) = (items[0].id.clone(), items[1].id.clone());
    lab.reply(FORECAST, Reply::Ok(many(&[(7.0, "Europe/Berlin"), (-3.0, "America/Denver"), (1.0, "America/Denver")])));
    let held = |found: &Searched| {
        let (there, go) = lab.hold_at("turn");
        let (ws, id, asked) = (lab.ws.clone(), id.clone(), pick(found, 1, 1));
        (there, go, tokio::spawn(async move { choices::add(&ws, &id, PLACE, asked, Entry::Local).await }))
    };

    // A place removed on another device while the add waits for its turn.
    let found = search(&lab, &id, 1, "Riverton", Entry::Local).await.unwrap();
    let sent = lab.count(FORECAST);
    let (there, go, add) = held(&found);
    there.await.unwrap();
    let removed = choices::remove(&lab.ws, &id, PLACE, riverton).await.unwrap();
    go.send(()).unwrap();
    let late = add.await.unwrap().unwrap();
    assert_eq!((late.added, late.error.as_deref(), lab.count(FORECAST)), (false, Some("choices_changed"), sent), "{late:?}");
    assert_eq!(late.list, removed);
    answered_as_kept(&lab, &id, &late.list).await;
    assert_eq!(lab.snapshot(&id).await.unwrap(), before, "nothing written");

    // Paused, and paused then started again (another epoch), while it waits: nothing sent either way.
    for restart in [false, true] {
        let found = search(&lab, &id, 1, "Riverton", Entry::Local).await.unwrap();
        let (there, go, add) = held(&found);
        there.await.unwrap();
        assert!(schedule::pause(&lab.ws, &id).await.unwrap());
        if restart {
            assert!(schedule::resume(&lab.ws, &id).await.unwrap());
        }
        go.send(()).unwrap();
        let late = add.await.unwrap().unwrap();
        assert_eq!((late.added, late.error.as_deref(), lab.count(FORECAST)), (false, Some("choices_changed"), sent), "{late:?}");
        assert_eq!((late.list.clone(), lab.snapshot(&id).await.unwrap()), (removed.clone(), before.clone()));
        assert_eq!(lab.widget(&id).await.state, if restart { State::Active } else { State::Paused });
        if !restart {
            assert!(schedule::resume(&lab.ws, &id).await.unwrap());
        }
    }

    // A scheduled run of the list waits for its turn while its last place is removed: nothing is sent.
    let (there, go) = lab.hold_at("turn");
    let started = lab.tick(Utc::now() + Span::minutes(31)).await;
    assert_eq!(started.len(), 1);
    there.await.unwrap();
    choices::remove(&lab.ws, &id, PLACE, berlin).await.unwrap();
    go.send(()).unwrap();
    lab.settle(&id).await;
    assert_eq!((lab.count(FORECAST), lab.snapshot(&id).await), (sent, None), "the old list is not sent, and the card shows nothing");
    let late = lab.runs(&id).await.into_iter().find(|run| run.id == started[0].id).unwrap();
    assert_eq!((late.status, late.reason.as_deref()), (RunStatus::Cancelled, Some("superseded")));
}

/// A place added to a draft while the version is enabled with the list it
/// tried is not kept without a read (lead comment 17196 §2): the add is
/// refused with the list as it is, and added again it is read first.
#[tokio::test(flavor = "multi_thread")]
async fn c13_a_drafts_add_that_meets_its_first_enable_keeps_nothing_and_is_read_when_added_again() {
    let lab = lab().await;
    let id = drafted(&lab, &[2]).await;
    lab.reply(FORECAST, Reply::Ok(one(6.5, "Europe/Berlin")));
    let tried = lab.try_now(&id, 1).await.unwrap();
    let kept = list(&lab, &id).await;
    let found = search(&lab, &id, 1, "Riverton", Entry::Local).await.unwrap();
    let sent = lab.count(FORECAST);
    let (there, go) = lab.hold_at("choice");
    let (ws, wid, asked) = (lab.ws.clone(), id.clone(), pick(&found, 0, 1));
    let add = tokio::spawn(async move { choices::add(&ws, &wid, PLACE, asked, Entry::Local).await });
    there.await.unwrap();
    let offer = lab.offer(&id, 1).await.unwrap();
    schedule::enable(&lab.ws, &id, 1, offer.hash, offer.targets, offer.account, Some(offer.flow_digest), tried.trial_id).await.unwrap();
    go.send(()).unwrap();
    let late = add.await.unwrap().unwrap();
    assert_eq!((late.added, late.error.as_deref()), (false, Some("choices_changed")), "{late:?}");
    assert_eq!(answered_as_kept(&lab, &id, &late.list).await, kept.revision, "the list enabled, as it was tried");
    assert_eq!((list(&lab, &id).await, lab.widget(&id).await.state, lab.count(FORECAST)), (kept, State::Active, sent));

    let again = search(&lab, &id, 1, "Riverton", Entry::Local).await.unwrap();
    lab.reply(FORECAST, Reply::Ok(many(&[(7.0, "Europe/Berlin"), (-3.0, "America/Denver")])));
    let added = choices::add(&lab.ws, &id, PLACE, pick(&again, 0, 1), Entry::Local).await.unwrap();
    assert!(added.added, "{added:?}");
    assert_eq!(lab.count(FORECAST), sent + 1, "read first");
    assert_eq!(lab.snapshot(&id).await.unwrap().body["view"]["places"][1], json!({"now": -3.0, "zone": "America/Denver"}));
}

/// A read of a list in which a place has no value in any field is no
/// answer for it (lead comment 17196 §3): an add keeps nothing and a run
/// keeps the card's data, while a place missing some values reads as it
/// is, and a definition with no list takes its items as before.
#[tokio::test(flavor = "multi_thread")]
async fn c14_a_place_answered_with_nothing_is_no_answer_for_it_and_one_missing_a_value_is() {
    let lab = lab().await;
    let id = drafted(&lab, &[2, 0]).await;
    lab.reply(FORECAST, Reply::Ok(many(&[(6.5, "Europe/Berlin"), (-3.0, "America/Denver")])));
    lab.enable(&id, 1).await.unwrap();
    lab.run(Utc::now()).await;
    let (before, kept) = (lab.snapshot(&id).await.unwrap(), list(&lab, &id).await);
    let found = search(&lab, &id, 1, "Riverton", Entry::Local).await.unwrap();
    for nothing in [json!({}), Value::Null, json!({"current": {"temperature_2m": null}, "timezone": null})] {
        lab.reply(FORECAST, Reply::Ok(json!([one(7.0, "Europe/Berlin"), one(-3.0, "America/Denver"), nothing])));
        let empty = choices::add(&lab.ws, &id, PLACE, pick(&found, 1, 1), Entry::Local).await.unwrap();
        assert_eq!((empty.added, empty.error.as_deref()), (false, Some("view_items")), "{nothing}: {empty:?}");
        unchanged(&lab, &id, &before, &kept).await;
        assert_eq!(answered_as_kept(&lab, &id, &empty.list).await, kept.revision);
    }
    // A run of the list whose second place came back empty keeps the card's data, as a failed mapping does.
    lab.reply(FORECAST, Reply::Ok(json!([one(7.0, "Europe/Berlin"), {}])));
    lab.run(Utc::now() + Span::minutes(31)).await;
    assert_eq!(lab.snapshot(&id).await.unwrap(), before);
    assert_eq!(lab.widget(&id).await.last_error.as_deref(), Some("view_items"));

    // A place missing a value (its temperature now, say) is still its answer.
    let partial = with(one(1.0, "America/Denver"), "/current/temperature_2m", Value::Null);
    lab.reply(FORECAST, Reply::Ok(json!([one(7.0, "Europe/Berlin"), one(-3.0, "America/Denver"), partial])));
    let found = search(&lab, &id, 1, "Riverton", Entry::Local).await.unwrap();
    let added = choices::add(&lab.ws, &id, PLACE, pick(&found, 1, 1), Entry::Local).await.unwrap();
    assert!(added.added, "{added:?}");
    assert_eq!(lab.snapshot(&id).await.unwrap().body["view"]["places"][2], json!({"now": null, "zone": "America/Denver"}));

    // With no list, items come as they are: an empty one keeps its place.
    let shown = spec::parse(&places()).unwrap().view.unwrap();
    let answer = json!([one(6.5, "Europe/Berlin"), {}]);
    assert_eq!(view::snapshot(&shown, &answer, 1 << 16, None).unwrap()["view"]["places"][1], json!({"now": null, "zone": null}));
    let two = Chosen { name: PLACE.into(), ids: vec!["c-1".into(), "c-2".into()], revision: 1 };
    assert_eq!(view::snapshot(&shown, &answer, 1 << 16, Some(&two)).unwrap_err(), view::ViewFailure::Items);
}

/// An add's read is bounded as a trial's is: one that outlasts the run
/// timeout keeps nothing, and the card goes on as it was (17196 §1).
#[tokio::test(flavor = "multi_thread")]
async fn c15_an_adds_read_that_outlasts_the_run_timeout_keeps_nothing() {
    let lab = lab().await;
    let id = drafted(&lab, &[2]).await;
    lab.reply(FORECAST, Reply::Ok(one(6.5, "Europe/Berlin")));
    lab.enable(&id, 1).await.unwrap();
    lab.run(Utc::now()).await;
    let (before, kept) = (lab.snapshot(&id).await.unwrap(), list(&lab, &id).await);
    lab.save_run_limits(RunLimits { run_timeout_seconds: 10, ..RunLimits::default() }).await;
    let found = search(&lab, &id, 1, "Riverton", Entry::Local).await.unwrap();
    lab.reply(FORECAST, Reply::Slow(many(&[(7.0, "Europe/Berlin"), (-3.0, "America/Denver")]), 11_000));
    let slow = choices::add(&lab.ws, &id, PLACE, pick(&found, 0, 1), Entry::Local).await.unwrap();
    assert_eq!((slow.added, slow.error.as_deref()), (false, Some("run_timeout")), "{slow:?}");
    unchanged(&lab, &id, &before, &kept).await;
    assert_eq!(answered_as_kept(&lab, &id, &slow.list).await, kept.revision);
}

/// An add read and kept is a read that answered: it ends the card's
/// failures as a manual run that answered does, and leaves its schedule as
/// it was. Found in the lab (YN-310 round 2): after a failed read, a place
/// added and read went on showing "the last data" and a refresh still
/// waited for the failure's retry.
#[tokio::test(flavor = "multi_thread")]
async fn c16_an_add_read_and_kept_ends_the_cards_failures_as_a_run_that_answered_does() {
    let lab = lab().await;
    let id = drafted(&lab, &[2]).await;
    lab.reply(FORECAST, Reply::Ok(one(6.5, "Europe/Berlin")));
    lab.enable(&id, 1).await.unwrap();
    lab.run(Utc::now()).await;
    lab.reply(FORECAST, Reply::Status(500));
    lab.run(Utc::now() + Span::minutes(31)).await;
    let failed = lab.widget(&id).await;
    assert_eq!((failed.failures, failed.last_error.is_some(), failed.retry_at.is_some()), (1, true, true), "{failed:?}");
    assert!(schedule::refresh_now(&lab.ws, &id).await.unwrap_err().to_string().starts_with("rate_limited"));

    let found = search(&lab, &id, 1, "Riverton", Entry::Local).await.unwrap();
    lab.reply(FORECAST, Reply::Ok(many(&[(7.0, "Europe/Berlin"), (-3.0, "America/Denver")])));
    let added = choices::add(&lab.ws, &id, PLACE, pick(&found, 0, 1), Entry::Local).await.unwrap();
    assert!(added.added, "{added:?}");
    let now = lab.widget(&id).await;
    assert_eq!((now.failures, now.last_error.as_deref(), now.last_error_at.as_deref(), now.retry_at.as_deref()), (0, None, None, None));
    assert_eq!(now.next_due, failed.next_due);
    assert!(schedule::refresh_now(&lab.ws, &id).await.is_ok());
}

// ---- A new version with a list beside an enabled one without it (lead comment 17230).

/// One place's weather, as a card drafted before lists: a version with none.
fn one_place() -> Value {
    json!({"spec":2,"title":"Berlin","intervalMinutes":30,"size":"small",
        "source":{"type":"http","url":"https://weather.example.test/v1/forecast?latitude=52.52&longitude=13.41&current=temperature_2m",
            "headers":{},"secretHeaders":{}},
        "display":{"metrics":[{"label":"Now","path":"/current/temperature_2m","unit":"°C"}]}})
}

/// `places()` with its list named `city`: a version whose list is another.
fn by_city() -> Value {
    let mut spec = with(places(), "/source/url",
        json!("https://weather.example.test/v1/forecast?latitude={city.lat}&longitude={city.lon}&current=temperature_2m"));
    let list = spec["choices"]["place"].clone();
    spec["choices"] = json!({"city": list});
    spec
}

/// The card as it reads now: its widget (grant, epoch, state, failures,
/// schedule) and its snapshot.
async fn card(lab: &Lab, id: &str) -> (super::store::Widget, Option<Snapshot>) {
    (lab.widget(id).await, lab.snapshot(id).await)
}

async fn list_of(lab: &Lab, id: &str, name: &str) -> choices::List {
    let (id, name) = (id.to_owned(), name.to_owned());
    lab.ws.stored(move |store| choices::list(&*store.db.read()?, &id, &name)).await.unwrap()
}

fn adding(lab: &Lab, id: &str, name: &str, asked: Add) -> tokio::task::JoinHandle<anyhow::Result<choices::Added>> {
    let (ws, id, name) = (lab.ws.clone(), id.to_owned(), name.to_owned());
    tokio::spawn(async move { choices::add(&ws, &id, &name, asked, Entry::Local).await })
}

/// Waits until an add started by `adding` reaches the step held at; an add that ends before (refused at once, as a Core
/// that adds only for the enabled version refuses a new version's place) fails the test rather than waits for ever.
async fn reached(there: tokio::sync::oneshot::Receiver<()>, add: &mut tokio::task::JoinHandle<anyhow::Result<choices::Added>>) {
    tokio::select! {
        held = there => held.unwrap(),
        ended = add => panic!("the add ended before the step held: {ended:?}"),
    }
}

/// A card enabled with a version that has no list takes places for a new
/// version that has one, as that version sends them, for its trial alone:
/// nothing is read, the card goes on reading as it was, a failed trial and
/// a list emptied leave it, and enabling the new version keeps the card.
#[tokio::test(flavor = "multi_thread")]
async fn c17_places_of_a_new_version_beside_an_enabled_one_without_a_list_are_for_its_trial_alone() {
    let lab = lab().await;
    lab.reply(GEO, Reply::Ok(found()));
    let id = lab.draft(one_place()).await;
    lab.reply(FORECAST, Reply::Ok(one(6.5, "Europe/Berlin")));
    lab.enable(&id, 1).await.unwrap();
    lab.run(Utc::now()).await;
    assert_eq!(lab.redraft(&id, places()).await, 2);
    let before = card(&lab, &id).await;
    assert!(before.1.is_some());
    let sent = lab.count(FORECAST);

    let found = search(&lab, &id, 2, "Riverton", Entry::Local).await.unwrap();
    assert_eq!(found.target.path, "/v1/forecast", "the new version's target");
    assert_eq!(code(&choices::add(&lab.ws, &id, PLACE, pick(&found, 0, 1), Entry::Local).await.unwrap_err()), "not_found",
        "version 1 has no list");
    let added = choices::add(&lab.ws, &id, PLACE, pick(&found, 0, 2), Entry::Local).await.unwrap();
    assert!(added.added, "{added:?}");
    let berlin = search(&lab, &id, 2, "Berlin", Entry::Local).await.unwrap();
    let added = choices::add(&lab.ws, &id, PLACE, pick(&berlin, 2, 2), Entry::Local).await.unwrap();
    assert!(added.added, "{added:?}");
    let kept = list(&lab, &id).await;
    assert_eq!((kept.revision, kept.items.len(), added.list.clone()), (2, 2, kept.view(8)));
    assert_eq!(kept.used_for, choices::use_of(&spec::parse(&places()).unwrap(), PLACE).unwrap());
    assert_eq!((card(&lab, &id).await, lab.count(FORECAST)), (before, sent), "nothing read, the card as it was");
    let shown = row(&lab, &id).await;
    assert_eq!(shown["choices"], Value::Null, "Home's card lists version 1's: none");
    let offered = lab.offer(&id, 2).await.unwrap();
    assert_eq!(offered.choices.as_ref().unwrap()["place"]["items"].as_array().unwrap().len(), 2, "version 2's review lists them");

    // Version 1 goes on reading its own place, with none of the list.
    lab.reply(FORECAST, Reply::Ok(one(7.0, "Europe/Berlin")));
    assert_eq!(lab.run(Utc::now() + Span::minutes(31)).await.len(), 1);
    assert_eq!(lab.sent(FORECAST).last().unwrap(), "/v1/forecast?latitude=52.52&longitude=13.41&current=temperature_2m");
    let before = card(&lab, &id).await;

    // A failed trial of version 2 leaves the card.
    lab.reply(FORECAST, Reply::Status(500));
    let failed = lab.try_now(&id, 2).await.unwrap();
    assert_eq!((failed.trial_id.is_none(), failed.error.as_deref()), (true, Some("http_500")), "{failed:?}");
    assert!(lab.sent(FORECAST).last().unwrap().contains("latitude=43.02%2C52.52&longitude=-108.38%2C13.41"), "it read the list");
    assert_eq!(card(&lab, &id).await, before, "a failed trial leaves version 1 as it was");

    // Emptying version 2's list reads nothing and leaves version 1's card.
    let sent = lab.count(FORECAST);
    for item in kept.items {
        let left = choices::remove(&lab.ws, &id, PLACE, item.id).await.unwrap();
        assert_eq!(left["max"], json!(8), "as version 2 holds");
    }
    assert!(list(&lab, &id).await.items.is_empty());
    assert_eq!((card(&lab, &id).await, lab.count(FORECAST)), (before.clone(), sent), "emptied, version 1's card stays");
    assert_eq!(code(&lab.try_now(&id, 2).await.unwrap_err()), "choices_empty");
    assert_eq!(card(&lab, &id).await, before);

    // Tried with a place and enabled: the same card reads version 2's list from then on.
    let found = search(&lab, &id, 2, "Riverton", Entry::Local).await.unwrap();
    assert!(choices::add(&lab.ws, &id, PLACE, pick(&found, 0, 2), Entry::Local).await.unwrap().added);
    lab.reply(FORECAST, Reply::Ok(one(-3.0, "America/Denver")));
    let grant = lab.enable(&id, 2).await.unwrap();
    let now = lab.widget(&id).await;
    assert_eq!((now.id.as_str(), now.state, now.grant.map(|grant| grant.version), grant.version), (id.as_str(), State::Active, Some(2), 2));
    assert_eq!(list(&lab, &id).await.used_for, choices::use_of(&spec::parse(&places()).unwrap(), PLACE).unwrap());
    lab.reply(FORECAST, Reply::Ok(one(-2.0, "America/Denver")));
    assert_eq!(lab.run(Utc::now()).await.len(), 1);
    assert_eq!(lab.sent(FORECAST).last().unwrap(), "/v1/forecast?latitude=43.02&longitude=-108.38&current=temperature_2m");
    assert_eq!(lab.snapshot(&id).await.unwrap().body["view"]["places"], json!([{"now": -2.0, "zone": "America/Denver"}]));
}

/// Such a place keeps nothing once the widget pauses, starts again under
/// another epoch, enables another version or its list changes while it is
/// added; a paused widget takes none.
#[tokio::test(flavor = "multi_thread")]
async fn c18_a_new_versions_place_beside_an_enabled_one_keeps_nothing_once_the_widget_or_its_list_changed() {
    let lab = lab().await;
    lab.reply(GEO, Reply::Ok(found()));
    let id = lab.draft(one_place()).await;
    lab.reply(FORECAST, Reply::Ok(one(6.5, "Europe/Berlin")));
    lab.enable(&id, 1).await.unwrap();
    lab.run(Utc::now()).await;
    assert_eq!(lab.redraft(&id, places()).await, 2);
    let sent = lab.count(FORECAST);

    for restart in [false, true] {
        let found = search(&lab, &id, 2, "Riverton", Entry::Local).await.unwrap();
        let (there, go) = lab.hold_at("choice");
        let mut add = adding(&lab, &id, PLACE, pick(&found, 0, 2));
        reached(there, &mut add).await;
        assert!(schedule::pause(&lab.ws, &id).await.unwrap());
        if restart {
            assert!(schedule::resume(&lab.ws, &id).await.unwrap());
        }
        go.send(()).unwrap();
        let late = add.await.unwrap().unwrap();
        assert_eq!((late.added, late.error.as_deref()), (false, Some("choices_changed")), "{late:?}");
        assert_eq!(list(&lab, &id).await, choices::List::default());
        if !restart {
            let found = search(&lab, &id, 2, "Riverton", Entry::Local).await.unwrap();
            assert_eq!(code(&choices::add(&lab.ws, &id, PLACE, pick(&found, 0, 2), Entry::Local).await.unwrap_err()), "not_active");
            assert!(schedule::resume(&lab.ws, &id).await.unwrap());
        }
    }

    // Another version enabled while it is added.
    assert_eq!(lab.redraft(&id, with(one_place(), "/title", json!("Berlin 2"))).await, 3);
    let found = search(&lab, &id, 2, "Riverton", Entry::Local).await.unwrap();
    let (there, go) = lab.hold_at("choice");
    let mut add = adding(&lab, &id, PLACE, pick(&found, 0, 2));
    reached(there, &mut add).await;
    lab.enable(&id, 3).await.unwrap();
    go.send(()).unwrap();
    let late = add.await.unwrap().unwrap();
    assert_eq!((late.added, late.error.as_deref()), (false, Some("choices_changed")), "{late:?}");
    assert_eq!(list(&lab, &id).await, choices::List::default());

    // Its list changed on another device while it is added.
    let found = search(&lab, &id, 2, "Berlin", Entry::Local).await.unwrap();
    assert!(choices::add(&lab.ws, &id, PLACE, pick(&found, 2, 2), Entry::Local).await.unwrap().added);
    let first = list(&lab, &id).await.items[0].id.clone();
    let found = search(&lab, &id, 2, "Riverton", Entry::Local).await.unwrap();
    let (there, go) = lab.hold_at("choice");
    let mut add = adding(&lab, &id, PLACE, pick(&found, 0, 2));
    reached(there, &mut add).await;
    let removed = choices::remove(&lab.ws, &id, PLACE, first).await.unwrap();
    go.send(()).unwrap();
    let late = add.await.unwrap().unwrap();
    assert_eq!((late.added, late.error.as_deref(), late.list.clone()), (false, Some("choices_changed"), removed), "{late:?}");
    assert_eq!(lab.count(FORECAST), sent + 1, "version 3's trial and nothing else");
}

/// A list named otherwise is another list: places of the new version's
/// leave the enabled version's list and card, emptied too, while emptying
/// the enabled version's own list clears its card as before. A version
/// whose list the enabled one reads too takes places for the enabled one.
#[tokio::test(flavor = "multi_thread")]
async fn c19_a_list_named_otherwise_is_the_new_versions_alone_and_one_named_alike_is_the_enabled_ones() {
    let lab = lab().await;
    lab.reply(GEO, Reply::Ok(found()));
    let id = lab.draft(by_city()).await;
    let asked = |version: i64, query: &str| Asked { version, query: query.into(), locale: Some("en".into()) };
    let city = choices::search(&lab.ws, &id, "city", asked(1, "Berlin"), Entry::Local).await.unwrap();
    assert!(choices::add(&lab.ws, &id, "city", pick(&city, 2, 1), Entry::Local).await.unwrap().added);
    lab.reply(FORECAST, Reply::Ok(one(6.5, "Europe/Berlin")));
    lab.enable(&id, 1).await.unwrap();
    lab.run(Utc::now()).await;
    assert_eq!(lab.redraft(&id, places()).await, 2);
    let (before, cities, sent) = (card(&lab, &id).await, list_of(&lab, &id, "city").await, lab.count(FORECAST));
    assert!(before.1.is_some());

    assert_eq!(code(&choices::add(&lab.ws, &id, "city", pick(&city, 0, 2), Entry::Local).await.unwrap_err()), "not_found",
        "version 2 has no list city");
    let found = search(&lab, &id, 2, "Riverton", Entry::Local).await.unwrap();
    assert!(choices::add(&lab.ws, &id, PLACE, pick(&found, 0, 2), Entry::Local).await.unwrap().added);
    assert_eq!((card(&lab, &id).await, list_of(&lab, &id, "city").await, lab.count(FORECAST)), (before.clone(), cities.clone(), sent));
    let item = list(&lab, &id).await.items[0].id.clone();
    choices::remove(&lab.ws, &id, PLACE, item).await.unwrap();
    assert_eq!((card(&lab, &id).await, list_of(&lab, &id, "city").await), (before, cities.clone()), "emptied, version 1's card stays");
    choices::remove(&lab.ws, &id, "city", cities.items[0].id.clone()).await.unwrap();
    assert_eq!(lab.snapshot(&id).await, None, "version 1's own list emptied clears its card at once");

    // Named alike: places are the enabled version's, read first, as before.
    let other = drafted(&lab, &[2]).await;
    lab.reply(FORECAST, Reply::Ok(one(6.5, "Europe/Berlin")));
    lab.enable(&other, 1).await.unwrap();
    assert_eq!(lab.redraft(&other, with(places(), "/title", json!("Places 2"))).await, 2);
    let (kept, sent) = (list(&lab, &other).await, lab.count(FORECAST));
    let found = search(&lab, &other, 2, "Riverton", Entry::Local).await.unwrap();
    assert_eq!(code(&choices::add(&lab.ws, &other, PLACE, pick(&found, 0, 2), Entry::Local).await.unwrap_err()), "version_conflict");
    assert_eq!((list(&lab, &other).await, lab.count(FORECAST)), (kept, sent), "nothing kept or read");
}
