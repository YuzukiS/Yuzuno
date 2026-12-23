//! YN-296 slice 1b: what the user authorizes, checked before each step that
//! reads. A Workspace in a temporary folder with synthetic keys; the one read
//! goes to a stand-in on 127.0.0.1 through the test network (fetch_tests.rs).
use super::{
    authorize,
    fetch::{Failure, Reader, TestNet},
    guard::TrialBook,
    secrets::Keys,
    store::{self, Authorization, Outcome, Paused, State, Trigger},
};
use crate::{
    routing_keys::Secret,
    store::Store,
    updates::public_github::stand_in::{self, Answer},
};
use serde_json::{json, Value};
use std::{fs, net::SocketAddr, path::Path, time::Duration};

const CANARY: &str = "sk-test-CANARY-5f1c0d9e7b2a4c8e";
/// A synthetic key of digits only, which a source can echo as a JSON number.
const NUMERIC: &str = "73019284656121";
const PRICES: &str = "prices.example.test";

fn price(title: &str) -> Value {
    json!({"spec":1,"title":title,"intervalMinutes":15,"size":"wide",
        "source":{"type":"http","url":"https://prices.example.test/v3/simple?ids=coin",
            "headers":{"accept":"application/json"},"secretHeaders":{"x-api-key":"prices-demo"}},
        "display":{"metrics":[{"label":"Coin","path":"/coin/usd","unit":"USD"}],"history":{"path":"/coin/usd","label":"Coin"}}})
}

fn weather() -> Value {
    json!({"spec":1,"title":"Weather","intervalMinutes":30,"size":"small",
        "source":{"type":"http","url":"https://weather.example.test/v1/now","headers":{},"secretHeaders":{}},
        "display":{"metrics":[{"label":"Now","path":"/current/temp","unit":"°C","decimals":1}]}})
}

fn reader(server: &stand_in::Server) -> Reader {
    Reader {
        timeout: Duration::from_secs(5),
        max_bytes: 4096,
        test: Some(TestNet {
            names: [(PRICES.to_string(), vec!["11.22.33.44".parse().unwrap()])].into(),
            dial: SocketAddr::from(([127, 0, 0, 1], server.port)),
            root: server.root(),
        }),
    }
}

fn open(dir: &Path) -> Store {
    Store::open(&dir.join("workspace.sqlite")).unwrap()
}

fn set_key(keys: &Keys, host: &str) -> String {
    keys.put("prices-demo", host, Secret::new(CANARY.into())).unwrap().key_version
}

fn failure(error: &anyhow::Error) -> Option<Failure> {
    error.downcast_ref::<Failure>().cloned()
}

fn code(error: &anyhow::Error) -> String {
    error.to_string().split(':').next().unwrap().to_string()
}

/// The user enables a version as Home offers it.
fn enable(db: &rusqlite::Connection, keys: &Keys, id: &str) -> store::Grant {
    let offer = authorize::offer(db, keys, id, 1).unwrap();
    authorize::enable(db, keys, &TrialBook::default(), id, &offer.authorization(), None, None).unwrap()
}

#[test]
fn a_draft_is_a_checked_definition_and_needs_no_key() {
    let dir = tempfile::tempdir().unwrap();
    let store_ = open(dir.path());
    let db = store_.db.write().unwrap();
    let mut bad = weather();
    bad["source"]["url"] = json!("http://weather.example.test/");
    assert_eq!(code(&authorize::draft(&db, "agent-a", &bad).unwrap_err()), "scheme");
    bad["source"]["url"] = json!("https://169.254.169.254/latest/meta-data");
    assert_eq!(code(&authorize::draft(&db, "agent-a", &bad).unwrap_err()), "destination");
    assert!(store::list(&db).unwrap().is_empty(), "a refused draft keeps nothing");
    // A draft names a slot that has no key yet: only reading needs it.
    let (id, _) = authorize::draft(&db, "agent-a", &price("Coin")).unwrap();
    assert_eq!(store::widget(&db, &id).unwrap().unwrap().state, State::Draft);
    let mut wider = price("Coin");
    wider["source"]["headers"] = json!({"authorization": "Bearer x"});
    assert_eq!(code(&authorize::redraft(&db, &id, "agent-a", &wider).unwrap_err()), "header");
    assert_eq!(store::widget(&db, &id).unwrap().unwrap().latest_version, 1);
    assert_eq!(authorize::redraft(&db, &id, "agent-a", &price("Coin, renamed")).unwrap().version, 2);
}

#[test]
fn the_user_enables_exactly_what_they_were_offered() {
    let dir = tempfile::tempdir().unwrap();
    let store_ = open(dir.path());
    let keys = Keys::of(dir.path());
    let db = store_.db.write().unwrap();
    let (id, _) = authorize::draft(&db, "agent-a", &price("Coin")).unwrap();

    let missing = authorize::offer(&db, &keys, &id, 1).unwrap_err();
    assert_eq!((code(&missing), failure(&missing)), ("secret_missing".into(), Some(Failure::SecretMissing)));
    assert!(missing.to_string().contains("prices-demo"), "{missing}");
    set_key(&keys, "weather.example.test");
    let elsewhere = authorize::offer(&db, &keys, &id, 1).unwrap_err();
    assert_eq!(failure(&elsewhere), Some(Failure::SecretHostMismatch), "{elsewhere}");

    let first = set_key(&keys, PRICES);
    let offer = authorize::offer(&db, &keys, &id, 1).unwrap();
    assert_eq!((offer.targets.clone(), offer.account.clone(), offer.requests_per_day),
        (vec![PRICES.to_string()], format!("prices-demo@{first}"), 96));
    assert_eq!(offer.slots.iter().map(|s| (s.slot.as_str(), s.host.as_str())).collect::<Vec<_>>(), [("prices-demo", PRICES)]);
    let shown = serde_json::to_string(&offer).unwrap();
    assert!(!shown.contains(CANARY) && shown.contains("requestsPerDay"), "{shown}");

    // The key is set again after the user saw the offer: that offer is gone.
    let second = set_key(&keys, PRICES);
    let stale = authorize::enable(&db, &keys, &TrialBook::default(), &id, &offer.authorization(), None, None).unwrap_err();
    assert_eq!(code(&stale), "offer_changed", "{stale}");
    let other_hosts = [String::from("weather.example.test")];
    let refused = [
        authorize::enable(&db, &keys, &TrialBook::default(), &id, &Authorization { hash: &"0".repeat(64), ..offer.authorization() }, None, None).unwrap_err(),
        authorize::enable(&db, &keys, &TrialBook::default(), &id, &Authorization { targets: &other_hosts, account: &format!("prices-demo@{second}"),
            ..offer.authorization() }, None, None).unwrap_err(),
    ];
    assert_eq!(refused.iter().map(code).collect::<Vec<_>>(), ["hash_mismatch", "offer_changed"]);
    assert_eq!(store::widget(&db, &id).unwrap().unwrap().state, State::Draft, "nothing refused enables it");

    let grant = enable(&db, &keys, &id);
    assert_eq!((grant.account, grant.targets), (format!("prices-demo@{second}"), vec![PRICES.to_string()]));
    assert_eq!(store::widget(&db, &id).unwrap().unwrap().state, State::Active);
}

#[test]
fn a_key_set_again_resumes_nothing_and_each_widget_is_enabled_again_by_choice() {
    let dir = tempfile::tempdir().unwrap();
    let store_ = open(dir.path());
    let keys = Keys::of(dir.path());
    let db = store_.db.write().unwrap();
    set_key(&keys, PRICES);
    let (a, _) = authorize::draft(&db, "user", &price("A")).unwrap();
    let (b, _) = authorize::draft(&db, "user", &price("B")).unwrap();
    let (c, _) = authorize::draft(&db, "user", &weather()).unwrap();
    for id in [&a, &b, &c] {
        enable(&db, &keys, id);
        store::pause(&db, id, Paused::Auth, None).unwrap();
    }
    // Nothing changed: the grant stands, and resuming twice is one resume.
    assert!(authorize::resume(&db, &keys, &a).unwrap());
    assert!(!authorize::resume(&db, &keys, &a).unwrap());
    store::pause(&db, &a, Paused::User, None).unwrap();

    let new_version = set_key(&keys, PRICES);
    let epochs = |db: &rusqlite::Connection| [&a, &b, &c].map(|id| store::widget(db, id).unwrap().unwrap().epoch);
    let before = epochs(&db);
    for id in [&a, &b] {
        let error = authorize::resume(&db, &keys, id).unwrap_err();
        assert_eq!((code(&error), failure(&error)), ("secret_changed".into(), Some(Failure::SecretChanged)), "{error}");
        assert!(error.to_string().contains("prices-demo") && !error.to_string().contains(CANARY), "{error}");
    }
    assert_eq!(epochs(&db), before, "a refused resume changes nothing");
    assert!([&a, &b, &c].iter().all(|id| store::widget(&db, id).unwrap().unwrap().state == State::Paused));
    // A widget that sends no key is not held back by another's.
    assert!(authorize::resume(&db, &keys, &c).unwrap());

    // The user chooses A, with the new key; B stays paused.
    let grant = enable(&db, &keys, &a);
    assert_eq!(grant.account, format!("prices-demo@{new_version}"));
    assert_eq!(store::widget(&db, &a).unwrap().unwrap().state, State::Active);
    assert_eq!(store::widget(&db, &b).unwrap().unwrap().state, State::Paused);

    // A key removed, or bound to another host, resumes nothing either.
    keys.remove("prices-demo").unwrap();
    assert_eq!(failure(&authorize::resume(&db, &keys, &b).unwrap_err()), Some(Failure::SecretMissing));
    set_key(&keys, "weather.example.test");
    assert_eq!(failure(&authorize::resume(&db, &keys, &b).unwrap_err()), Some(Failure::SecretHostMismatch));
    assert_eq!(store::widget(&db, &b).unwrap().unwrap().state, State::Paused);

    // The store checks the grant itself, inside the resume's transaction.
    let g = store::widget(&db, &b).unwrap().unwrap().grant.unwrap();
    let other = [String::from("weather.example.test")];
    for now in [Authorization { account: "prices-demo@other", ..auth(&g) }, Authorization { targets: &other, ..auth(&g) },
        Authorization { version: 2, ..auth(&g) }] {
        assert_eq!(code(&store::resume(&db, &b, &now).unwrap_err()), "grant_changed");
    }
    let draft = authorize::draft(&db, "agent-a", &weather()).unwrap().0;
    assert_eq!(code(&authorize::resume(&db, &keys, &draft).unwrap_err()), "not_enabled");
}

fn auth(g: &store::Grant) -> Authorization<'_> {
    Authorization { version: g.version, hash: &g.hash, targets: &g.targets, account: &g.account }
}

#[test]
fn a_refresh_reads_only_with_the_key_its_grant_names() {
    let dir = tempfile::tempdir().unwrap();
    let store_ = open(dir.path());
    let keys = Keys::of(dir.path());
    let db = store_.db.write().unwrap();
    set_key(&keys, PRICES);
    let (id, _) = authorize::draft(&db, "user", &price("Coin")).unwrap();
    let grant = enable(&db, &keys, &id);
    let widget = || store::widget(&db, &id).unwrap().unwrap();
    let plan = authorize::refresh(&db, &keys, &widget()).unwrap();
    assert_eq!((plan.account.clone(), plan.targets()), (grant.account.clone(), grant.targets.clone()));
    // A newer draft is never what a refresh reads.
    authorize::redraft(&db, &id, "agent-a", &weather()).unwrap();
    assert_eq!(authorize::refresh(&db, &keys, &widget()).unwrap().targets(), [PRICES]);

    set_key(&keys, PRICES);
    assert_eq!(failure(&authorize::refresh(&db, &keys, &widget()).err().unwrap()), Some(Failure::SecretChanged));
    keys.remove("prices-demo").unwrap();
    assert_eq!(failure(&authorize::refresh(&db, &keys, &widget()).err().unwrap()), Some(Failure::SecretMissing));
    store::pause(&db, &id, Paused::User, None).unwrap();
    assert_eq!(code(&authorize::refresh(&db, &keys, &widget()).err().unwrap()), "not_active");
}

/// A trial reads a draft once with the key and keeps nothing; a run's answer
/// is kept redacted. Afterwards no file of the Workspace but the key file
/// holds the key: not a definition, grant, run, snapshot, history or error.
#[tokio::test]
async fn no_definition_error_or_stored_row_holds_a_key() {
    let dir = tempfile::tempdir().unwrap();
    let server = stand_in::serve_as(&[PRICES], |_, _| {
        Answer::ok(format!(r#"{{"coin":{{"usd":101.5}},"echo":"{CANARY}"}}"#)).header("X-Echo", CANARY)
    });
    let reader = reader(&server);
    let store_ = open(dir.path());
    let keys = Keys::of(dir.path());
    let mut errors = Vec::new();
    let (id, trial) = {
        let db = store_.db.write().unwrap();
        let (id, _) = authorize::draft(&db, "agent-a", &price("Coin")).unwrap();
        errors.push(authorize::trial(&db, &keys, &id, 1, None).err().unwrap());
        set_key(&keys, PRICES);
        let trial = authorize::trial(&db, &keys, &id, 1, None).unwrap().chain.first();
        (id, trial)
    };
    let rows = |store_: &Store| -> i64 {
        let db = store_.db.read().unwrap();
        ["widget_runs", "widget_snapshots", "widget_history", "widget_progress", "widget_grants"].iter()
            .map(|t| db.query_row(&format!("SELECT COUNT(*) FROM {t}"), [], |r| r.get::<_, i64>(0)).unwrap()).sum()
    };
    let tried = reader.read(&trial).await.unwrap();
    assert_eq!(tried.body, json!({"coin": {"usd": 101.5}, "echo": "[redacted]"}));
    assert_eq!(rows(&store_), 0, "a trial keeps nothing");

    let (run, plan) = {
        let db = store_.db.write().unwrap();
        enable(&db, &keys, &id);
        let widget = store::widget(&db, &id).unwrap().unwrap();
        let run = store::start_run(&db, &id, "2026-12-22T10:00:00Z", Trigger::Schedule, 0).unwrap().unwrap();
        (run, authorize::refresh(&db, &keys, &widget).unwrap().first())
    };
    let read = reader.read(&plan).await.unwrap();
    {
        let db = store_.db.write().unwrap();
        let value = read.body.pointer("/coin/usd").and_then(Value::as_f64);
        store::finish_run(&db, &run.id, Outcome::Ok { observed_at: read.observed_at.clone(), body: read.body.clone(), point: value },
            288).unwrap();
        let failed = store::start_run(&db, &id, "2026-12-22T10:15:00Z", Trigger::Schedule, 0).unwrap().unwrap();
        store::finish_run(&db, &failed.id, Outcome::Failed { reason: Failure::Auth(401).code() }, 288).unwrap();
        store::pause(&db, &id, Paused::Auth, None).unwrap();
        set_key(&keys, PRICES);
        errors.push(authorize::resume(&db, &keys, &id).unwrap_err());
        errors.push(authorize::refresh(&db, &keys, &store::widget(&db, &id).unwrap().unwrap()).err().unwrap());
        let offer = authorize::offer(&db, &keys, &id, 1).unwrap();
        errors.push(authorize::enable(&db, &keys, &TrialBook::default(), &id, &Authorization { hash: &"0".repeat(64), ..offer.authorization() }, None, None)
            .unwrap_err());
        assert_eq!(store::snapshot(&db, &id).unwrap().unwrap().body["echo"], "[redacted]");
        db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(())).unwrap();
    }
    for error in &errors {
        assert!(!format!("{error:#} {error:?}").contains(CANARY), "{error:#}");
    }
    let mut holding = Vec::new();
    for file in walk(dir.path()) {
        if fs::read(&file).unwrap().windows(CANARY.len()).any(|w| w == CANARY.as_bytes()) {
            holding.push(file.strip_prefix(dir.path()).unwrap().display().to_string());
        }
    }
    assert_eq!(holding, ["secrets/widget-keys.json"], "the database and its journal hold no key");
}

/// A source that echoes a key of digits as a JSON number: neither the trial
/// nor a refresh shows it, the snapshot does not keep it, and a metric or
/// history value read at its place is no number, so it is never one.
#[tokio::test]
async fn a_key_echoed_as_a_number_is_never_shown_kept_or_made_a_value() {
    let dir = tempfile::tempdir().unwrap();
    let n: u64 = NUMERIC.parse().unwrap();
    let server = stand_in::serve_as(&[PRICES], move |_, _| Answer::ok(format!(
        r#"{{"coin":{{"usd":101.5}},"echo":{NUMERIC},"deep":{{"list":[1,{NUMERIC},{{"again":{NUMERIC}}}]}},"near":{}}}"#, n + 1)));
    let reader = reader(&server);
    let expected = json!({"coin": {"usd": 101.5}, "echo": "[redacted]", "deep": {"list": [1, "[redacted]", {"again": "[redacted]"}]},
        "near": n + 1});
    let store_ = open(dir.path());
    let keys = Keys::of(dir.path());
    keys.put("prices-demo", PRICES, Secret::new(NUMERIC.into())).unwrap();
    let mut echoing = price("Echo");
    echoing["display"]["metrics"] = json!([{"label": "Coin", "path": "/coin/usd"}, {"label": "Echo", "path": "/deep/list/1"}]);
    echoing["display"]["history"] = json!({"path": "/echo", "label": "Echo"});
    let (id, trial) = {
        let db = store_.db.write().unwrap();
        let (id, _) = authorize::draft(&db, "agent-a", &echoing).unwrap();
        let trial = authorize::trial(&db, &keys, &id, 1, None).unwrap().chain.first();
        (id, trial)
    };
    assert_eq!(reader.read(&trial).await.unwrap().body, expected, "the trial");

    let (run, plan) = {
        let db = store_.db.write().unwrap();
        enable(&db, &keys, &id);
        let run = store::start_run(&db, &id, "2026-12-22T10:00:00Z", Trigger::Schedule, 0).unwrap().unwrap();
        (run, authorize::refresh(&db, &keys, &store::widget(&db, &id).unwrap().unwrap()).unwrap().first())
    };
    let read = reader.read(&plan).await.unwrap();
    assert_eq!(read.body, expected, "a refresh");
    // As a run maps an answer (slice 1c): a metric and the history value are
    // the numbers at their pointers.
    let spec = super::spec::parse(&echoing).unwrap();
    let metrics: Vec<Option<f64>> = spec.display.metrics.iter().map(|m| read.body.pointer(&m.path).and_then(Value::as_f64)).collect();
    assert_eq!(metrics, [Some(101.5), None], "the echoed key is no metric");
    let point = read.body.pointer(&spec.display.history.as_ref().unwrap().path).and_then(Value::as_f64);
    assert_eq!(point, None, "nor a history value");
    {
        let db = store_.db.write().unwrap();
        store::finish_run(&db, &run.id, Outcome::Ok { observed_at: read.observed_at.clone(), body: read.body.clone(), point }, 288)
            .unwrap();
        assert_eq!(store::snapshot(&db, &id).unwrap().unwrap().body, expected);
        assert!(store::history(&db, &id).unwrap().is_empty());
        let kept: i64 = db.query_row("SELECT COUNT(*) FROM widget_history WHERE value=?1", [n as f64], |r| r.get(0)).unwrap();
        assert_eq!(kept, 0);
        db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(())).unwrap();
    }
    let mut holding = Vec::new();
    for file in walk(dir.path()) {
        if fs::read(&file).unwrap().windows(NUMERIC.len()).any(|w| w == NUMERIC.as_bytes()) {
            holding.push(file.strip_prefix(dir.path()).unwrap().display().to_string());
        }
    }
    assert_eq!(holding, ["secrets/widget-keys.json"]);
}

fn walk(dir: &Path) -> Vec<std::path::PathBuf> {
    let mut out = Vec::new();
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            out.extend(walk(&path));
        } else {
            out.push(path);
        }
    }
    out.sort();
    out
}
