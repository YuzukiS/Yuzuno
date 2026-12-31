//! YN-296 slice 1b: the widget key file and a widget's read, against a
//! stand-in HTTPS server on 127.0.0.1 (updates/public_github/stand_in.rs).
//! The test network resolves synthetic names and dials the stand-in in place
//! of each address it checked; synthetic keys only, and nothing leaves the
//! machine.
use super::{
    fetch::{self, Class, Failure, Reader, TestNet},
    secrets::{Keys, Redactor},
    spec::Source,
};
use crate::{
    routing_keys::Secret,
    updates::public_github::stand_in::{self, Answer},
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    net::SocketAddr,
    os::unix::fs::PermissionsExt,
    path::Path,
    time::Duration,
};

const CANARY: &str = "sk-test-CANARY-5f1c0d9e7b2a4c8e";
/// A synthetic key of digits only, which a source can echo as a JSON number.
const NUMERIC: &str = "73019284656121";
/// A public address the test network dials the stand-in at.
const PUBLIC: &str = "11.22.33.44";
const PRICES: &str = "prices.example.test";

fn reader(server: &stand_in::Server, names: &[(&str, &str)]) -> Reader {
    Reader {
        timeout: Duration::from_secs(5),
        max_bytes: 4096,
        test: Some(TestNet {
            names: names.iter().map(|(name, ips)| (name.to_string(), ips.split(',').map(|ip| ip.parse().unwrap()).collect())).collect(),
            dial: SocketAddr::from(([127, 0, 0, 1], server.port)),
            root: server.root(),
        }),
    }
}

fn source(url: &str, slot: Option<&str>) -> Source {
    Source {
        kind: "http".into(),
        url: url.into(),
        headers: BTreeMap::from([("accept".into(), "application/json".into())]),
        secret_headers: slot.map(|slot| BTreeMap::from([("x-api-key".to_string(), slot.to_string())])).unwrap_or_default(),
        show: Vec::new(),
        places: Vec::new(),
    }
}

fn keys(dir: &Path, host: &str) -> Keys {
    let keys = Keys::of(dir);
    keys.put("prices-demo", host, Secret::new(CANARY.into())).unwrap();
    keys
}

fn slots(names: &[&str]) -> BTreeSet<String> {
    names.iter().map(|s| s.to_string()).collect()
}

fn has_canary(text: &str) -> bool {
    text.contains(CANARY) || text.contains("CANARY")
}

#[test]
fn a_key_is_kept_0600_never_read_back_and_gets_a_new_version_each_time_it_is_set() {
    let dir = tempfile::tempdir().unwrap();
    let keys = Keys::of(dir.path());
    assert!(keys.list().unwrap().is_empty());
    assert!(!dir.path().join("secrets").exists(), "a listing makes nothing");

    let first = keys.put("prices-demo", "Prices.Example.Test", Secret::new(format!("  {CANARY}  "))).unwrap();
    assert_eq!((first.slot.as_str(), first.host.as_str(), first.key_version.len()), ("prices-demo", PRICES, 16));
    assert!(!has_canary(&format!("{first:?} {}", serde_json::to_string(&first).unwrap())));
    let folder = dir.path().join("secrets");
    let file = folder.join(super::secrets::FILE);
    assert_eq!(fs::metadata(&folder).unwrap().permissions().mode() & 0o777, 0o700);
    assert_eq!(fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
    assert!(fs::read_to_string(&file).unwrap().contains(&format!("\"{CANARY}\"")), "kept trimmed, in the key file only");

    let second = keys.put("prices-demo", PRICES, Secret::new(CANARY.into())).unwrap();
    assert_ne!(second.key_version, first.key_version, "the same key set again is a new key version");
    assert_eq!(keys.list().unwrap(), std::slice::from_ref(&second));
    let found = keys.get(&slots(&["prices-demo", "absent"])).unwrap();
    assert_eq!(found.keys().collect::<Vec<_>>(), ["prices-demo"]);
    assert_eq!(found["prices-demo"].value.expose(), CANARY);
    assert!(!has_canary(&format!("{:?}", found["prices-demo"])), "a key prints as [redacted]");

    let refused = [
        keys.put("prices-demo", PRICES, Secret::new("short".into())).unwrap_err(),
        keys.put("prices-demo", PRICES, Secret::new(format!("{CANARY}\nX-Other: 1"))).unwrap_err(),
        keys.put("Prices", PRICES, Secret::new(CANARY.into())).unwrap_err(),
        keys.put("prices-demo", "10.0.0.1", Secret::new(CANARY.into())).unwrap_err(),
        keys.put("prices-demo", "localhost", Secret::new(CANARY.into())).unwrap_err(),
    ];
    let codes: Vec<String> = refused.iter().map(|e| e.to_string().split(':').next().unwrap().to_string()).collect();
    assert_eq!(codes, ["secret_value", "secret_value", "secret_slot", "destination", "destination"]);
    assert!(refused.iter().all(|e| !has_canary(&format!("{e:#}"))), "no refusal repeats the key");
    assert_eq!(keys.list().unwrap(), [second], "a refused key changes nothing");

    // A file others may read, or a link, is refused, and its text never quoted.
    fs::set_permissions(&file, fs::Permissions::from_mode(0o640)).unwrap();
    let error = format!("{:#}", keys.list().unwrap_err());
    assert!(error.contains("other users") && !has_canary(&error), "{error}");
    fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
    let elsewhere = dir.path().join("elsewhere.json");
    fs::rename(&file, &elsewhere).unwrap();
    std::os::unix::fs::symlink(&elsewhere, &file).unwrap();
    let error = format!("{:#}", keys.list().unwrap_err());
    assert!(error.contains("link") && !has_canary(&error), "{error}");
    fs::remove_file(&file).unwrap();
    fs::rename(&elsewhere, &file).unwrap();
    // A file cut short is refused saying where, never quoting it.
    let kept = fs::read_to_string(&file).unwrap();
    fs::write(&file, &kept[..kept.find(CANARY).unwrap() + 4]).unwrap();
    let error = format!("{:#}", keys.list().unwrap_err());
    assert!(error.contains("not readable") && !has_canary(&error), "{error}");
    fs::write(&file, kept).unwrap();

    assert!(keys.remove("prices-demo").unwrap());
    assert!(!keys.remove("prices-demo").unwrap());
    assert!(keys.list().unwrap().is_empty());
}

#[test]
fn redaction_replaces_every_key_sent_and_the_token_inside_it() {
    let key = Secret::new(format!("Bearer {CANARY}"));
    let redactor = Redactor::of([&key]);
    assert_eq!(redactor.text(&format!("sent Bearer {CANARY}; echoed {CANARY}; Bearer alone")),
        "sent [redacted]; echoed [redacted]; Bearer alone");
    let mut answer = json!({"echo": {"x-api-key": CANARY, "auth": format!("Bearer {CANARY}")}, CANARY: [1, format!("a{CANARY}b")],
        "price": 101.5, "ok": true});
    redactor.json(&mut answer);
    assert_eq!(answer, json!({"echo": {"x-api-key": "[redacted]", "auth": "[redacted]"}, "[redacted]": [1, "a[redacted]b"],
        "price": 101.5, "ok": true}));
    let mut untouched = json!({"a": "Bearer"});
    Redactor::of([]).json(&mut untouched);
    assert_eq!(untouched, json!({"a": "Bearer"}));
}

/// A key of digits echoed as a JSON number is replaced wherever it is, as an
/// integer or a float; every other number, and every other type, stays.
#[test]
fn a_key_echoed_as_a_number_is_redacted_and_other_numbers_stay() {
    let n: u64 = NUMERIC.parse().unwrap();
    for key in [NUMERIC.to_string(), format!("Bearer {NUMERIC}")] {
        let key = Secret::new(key);
        let mut answer = json!({"echo": n, "float": n as f64, "deep": {"list": [1, n, {"again": n}]}, "near": n + 1, "times": n * 10,
            "zero": 0, "price": 101.5, "flag": true, "none": null, "text": format!("{NUMERIC} as text"), NUMERIC: n});
        Redactor::of([&key]).json(&mut answer);
        assert_eq!(answer, json!({"echo": "[redacted]", "float": "[redacted]", "deep": {"list": [1, "[redacted]", {"again": "[redacted]"}]},
            "near": n + 1, "times": n * 10, "zero": 0, "price": 101.5, "flag": true, "none": null, "text": "[redacted] as text",
            "[redacted]": "[redacted]"}), "{key:?}");
    }
    let negative = Secret::new(format!("-{NUMERIC}"));
    let mut answer = json!({"echo": -(n as i64), "positive": n});
    Redactor::of([&negative]).json(&mut answer);
    assert_eq!(answer, json!({"echo": "[redacted]", "positive": n}));
}

#[tokio::test]
async fn a_key_a_source_echoes_as_a_number_never_comes_back_from_a_read() {
    let dir = tempfile::tempdir().unwrap();
    let keys = Keys::of(dir.path());
    keys.put("prices-demo", PRICES, Secret::new(NUMERIC.into())).unwrap();
    let n: u64 = NUMERIC.parse().unwrap();
    let server = stand_in::serve_as(&[PRICES], move |_, _| Answer::ok(format!(
        r#"{{"coin":{{"usd":101.5}},"echo":{NUMERIC},"deep":[{{"k":{NUMERIC}.0}},[{NUMERIC}]],"near":{}}}"#, n + 1)));
    let plan = fetch::plan(&source("https://prices.example.test/now", Some("prices-demo")),
        &keys.get(&slots(&["prices-demo"])).unwrap()).unwrap();
    let reading = reader(&server, &[(PRICES, PUBLIC)]).read(&plan).await.unwrap();
    assert_eq!(reading.body, json!({"coin": {"usd": 101.5}, "echo": "[redacted]", "deep": [{"k": "[redacted]"}, ["[redacted]"]],
        "near": n + 1}));
    assert!(!reading.body.to_string().contains(NUMERIC), "{}", reading.body);
}

/// An IPv6 address is one address however the URL writes it: the read
/// reaches what drafting checked, and only a public address.
#[tokio::test]
async fn an_ipv6_address_reads_as_drafted_however_it_is_written() {
    let server = stand_in::serve_as(&["2606:4700:4700::1111"], |_, _| Answer::ok(r#"{"ok":1}"#));
    let reader = reader(&server, &[]);
    let written = ["https://[2606:4700:4700::1111]/q", "https://[2606:4700:4700:0:0:0:0:1111]/q", "https://[2606:4700:4700:0::1111]:443/q",
        "https://[2606:4700:4700:0000:0000:0000:0000:1111]/q"];
    for url in written {
        let (_, host) = super::address::url(url).unwrap();
        assert_eq!(host.authority(), "[2606:4700:4700::1111]", "{url}");
        let plan = fetch::plan(&source(url, None), &BTreeMap::new()).unwrap();
        assert_eq!(plan.targets(), ["[2606:4700:4700::1111]"], "{url}");
        assert_eq!(reader.read(&plan).await.map(|r| r.body), Ok(json!({"ok": 1})), "{url}");
    }
    assert_eq!(server.requests().len(), written.len());
    for url in ["https://[0:0:0:0:0:0:0:1]/", "https://[fd00:0::1]/", "https://[0:0:0:0:0:ffff:7f00:1]/", "https://[2001:db8:0::1]/"] {
        assert_eq!(fetch::plan(&source(url, None), &BTreeMap::new()).unwrap_err(), Failure::DestinationRefused, "{url}");
    }
}

#[test]
fn the_connection_is_only_for_the_planned_host_and_port() {
    use super::address::Host;
    let six = Host::Ip("2606:4700:4700::1111".parse().unwrap());
    let name = Host::Name(PRICES.into());
    for (uri, host, same) in [
        ("https://[2606:4700:4700:0::1111]/q", &six, true),
        ("https://[2606:4700:4700:0:0:0:0:1111]:443/q", &six, true),
        ("https://[2606:4700:4700::1112]/q", &six, false),
        ("https://[2606:4700:4700::1111]:8443/q", &six, false),
        ("https://Prices.Example.Test/now", &name, true),
        ("https://other.example.test/now", &name, false),
        ("https://prices.example.test:444/now", &name, false),
        ("https://11.22.33.44/now", &name, false),
    ] {
        assert_eq!(fetch::connects_to(&uri.parse().unwrap(), host), same, "{uri}");
    }
}

#[tokio::test]
async fn a_read_sends_the_key_only_in_its_header_to_its_host_and_redacts_any_echo() {
    let dir = tempfile::tempdir().unwrap();
    let keys = keys(dir.path(), PRICES);
    let server = stand_in::serve_as(&[PRICES], |path, _| if path == "/v3/simple?ids=coin" {
        // A source that repeats what it was sent, escaped as JSON may write it.
        Answer::ok(format!(r#"{{"coin":{{"usd":101.5}},"echo":"{}","you":{{"{CANARY}":true}}}}"#, CANARY.replace('-', "\\u002d")))
    } else {
        Answer::status(404)
    });
    let plan = fetch::plan(&source("https://prices.example.test/v3/simple?ids=coin", Some("prices-demo")),
        &keys.get(&slots(&["prices-demo"])).unwrap()).unwrap();
    let version = keys.list().unwrap()[0].key_version.clone();
    assert_eq!((plan.account.as_str(), plan.targets()), (format!("prices-demo@{version}").as_str(), vec![PRICES.to_string()]));
    assert!(!has_canary(&format!("{plan:?}")), "{plan:?}");

    let reading = reader(&server, &[(PRICES, PUBLIC)]).read(&plan).await.unwrap();
    assert_eq!(reading.body, json!({"coin": {"usd": 101.5}, "echo": "[redacted]", "you": {"[redacted]": true}}));
    let heads = server.requests();
    assert_eq!(heads.len(), 1, "{heads:?}");
    let head = heads[0].to_ascii_lowercase();
    assert!(head.starts_with("get /v3/simple?ids=coin http/1.1\r\n"), "{head}");
    assert!(head.contains("\r\nhost: prices.example.test\r\n"), "{head}");
    assert!(head.contains(&format!("\r\nx-api-key: {}\r\n", CANARY.to_ascii_lowercase())), "the key, in its header: {head}");
    assert!(head.contains("\r\naccept: application/json\r\n") && head.contains("\r\nuser-agent: yuzuno-core/"), "{head}");
    assert_eq!(head.matches(&CANARY.to_ascii_lowercase()).count(), 1, "in that header only, not the URL: {head}");
}

#[tokio::test]
async fn a_read_refuses_any_host_that_is_not_public_before_connecting() {
    let names = ["inside.example.test", "mixed.example.test", "loop.example.test", "six.example.test", "mapped.example.test",
        "nat64.example.test", "unknown.example.test"];
    let server = stand_in::serve_as(&names, |_, _| Answer::ok("{}"));
    let network = [("inside.example.test", "10.0.0.5"), ("mixed.example.test", "11.22.33.44,192.168.1.10"),
        ("loop.example.test", "127.0.0.1"), ("six.example.test", "::1"), ("mapped.example.test", "::ffff:10.0.0.1"),
        ("nat64.example.test", "64:ff9b::a9fe:a9fe")];
    let reader = reader(&server, &network);
    for (name, _) in network {
        let plan = fetch::plan(&source(&format!("https://{name}/"), None), &BTreeMap::new()).unwrap();
        assert_eq!(reader.read(&plan).await, Err(Failure::DestinationRefused), "{name}");
    }
    let plan = fetch::plan(&source("https://unknown.example.test/", None), &BTreeMap::new()).unwrap();
    assert_eq!(reader.read(&plan).await, Err(Failure::Connect), "a name that resolves to nothing");
    // What a definition could never hold is refused by the same check.
    for url in ["https://10.0.0.1/", "https://127.0.0.1/", "http://prices.example.test/", "https://localhost/",
        "https://prices.example.test:8443/", "https://[fd00::1]/"] {
        assert_eq!(fetch::plan(&source(url, None), &BTreeMap::new()).unwrap_err(), Failure::DestinationRefused, "{url}");
    }
    assert!(server.requests().is_empty(), "nothing reached the stand-in: {:?}", server.requests());
}

#[tokio::test]
async fn a_key_goes_only_to_the_host_its_slot_is_bound_to() {
    let dir = tempfile::tempdir().unwrap();
    let keys = keys(dir.path(), PRICES);
    let found = keys.get(&slots(&["prices-demo"])).unwrap();
    assert_eq!(fetch::plan(&source("https://weather.example.test/now", Some("prices-demo")), &found).unwrap_err(),
        Failure::SecretHostMismatch);
    assert_eq!(fetch::plan(&source("https://prices.example.test/now", Some("absent")), &found).unwrap_err(), Failure::SecretMissing);
    assert_eq!(fetch::plan(&source("https://prices.example.test/now", Some("prices-demo")), &BTreeMap::new()).unwrap_err(),
        Failure::SecretMissing);
    // A source no definition could hold is refused here too, before any key.
    let mut wider = source("https://prices.example.test/now", Some("prices-demo"));
    wider.headers.insert("authorization".into(), "Bearer elsewhere".into());
    assert_eq!(fetch::plan(&wider, &found).unwrap_err(), Failure::SourceRefused);
    let mut other = source("https://prices.example.test/now", None);
    other.kind = "script".into();
    assert_eq!(fetch::plan(&other, &found).unwrap_err(), Failure::SourceRefused);
}

#[tokio::test]
async fn a_redirect_is_refused_and_never_followed() {
    let server = stand_in::serve_as(&[PRICES], |path, _| match path {
        "/go" => Answer::redirect("https://prices.example.test/elsewhere"),
        _ => Answer::ok("{}"),
    });
    let plan = fetch::plan(&source("https://prices.example.test/go", None), &BTreeMap::new()).unwrap();
    assert_eq!(reader(&server, &[(PRICES, PUBLIC)]).read(&plan).await, Err(Failure::RedirectRefused));
    assert_eq!(server.requests().len(), 1, "the Location was not asked for");
}

#[tokio::test]
async fn tls_is_verified_for_the_host_the_url_names() {
    let server = stand_in::serve_as(&[PRICES], |_, _| Answer::ok("{}"));
    // The stand-in holds no certificate for this name, though it is dialled.
    let plan = fetch::plan(&source("https://other.example.test/", None), &BTreeMap::new()).unwrap();
    assert_eq!(reader(&server, &[("other.example.test", PUBLIC)]).read(&plan).await, Err(Failure::Connect));
    // Nor is a root the reader does not trust taken.
    let stranger = stand_in::serve_as(&[PRICES], |_, _| Answer::ok("{}"));
    let mut untrusting = reader(&server, &[(PRICES, PUBLIC)]);
    untrusting.test.as_mut().unwrap().root = stranger.root();
    let plan = fetch::plan(&source("https://prices.example.test/", None), &BTreeMap::new()).unwrap();
    assert_eq!(untrusting.read(&plan).await, Err(Failure::Connect));
    assert!(server.requests().is_empty(), "no request was sent over an unverified connection");
}

#[tokio::test]
async fn each_answer_that_is_not_a_reading_is_a_fixed_code_without_the_key() {
    let dir = tempfile::tempdir().unwrap();
    let keys = keys(dir.path(), PRICES);
    let big = format!(r#"{{"pad":"{}"}}"#, "x".repeat(5000));
    let cases: Vec<(Answer, Failure, &str, Class)> = vec![
        (Answer::status(401).header("X-Echo", CANARY), Failure::Auth(401), "auth_401", Class::Auth),
        (Answer::status(403), Failure::Auth(403), "auth_403", Class::Auth),
        (Answer::status(429).header("Retry-After", "3"), Failure::RateLimited { status: 429, retry_after: Some(Duration::from_secs(3)) },
            "rate_limited_429", Class::RateLimited),
        (Answer::status(429), Failure::RateLimited { status: 429, retry_after: None }, "rate_limited_429", Class::RateLimited),
        (Answer::status(503).header("Retry-After", "Wed, 21 Oct 2015 07:28:00 GMT"),
            Failure::RateLimited { status: 503, retry_after: Some(Duration::ZERO) }, "rate_limited_503", Class::RateLimited),
        (Answer::status(503).header("Retry-After", "99999999"),
            Failure::RateLimited { status: 503, retry_after: Some(fetch::MAX_RETRY_AFTER) }, "rate_limited_503", Class::RateLimited),
        (Answer::status(503).header("Retry-After", "soon"), Failure::Http(503), "http_503", Class::Temporary),
        (Answer::status(500).header("X-Echo", CANARY), Failure::Http(500), "http_500", Class::Temporary),
        (Answer::status(404), Failure::Http(404), "http_404", Class::Permanent),
        (Answer::status(301).header("Location", "https://prices.example.test/x"), Failure::RedirectRefused, "redirect_refused",
            Class::Permanent),
        (Answer::ok(format!("not json, but the key {CANARY}")), Failure::NotJson, "not_json", Class::Permanent),
        (Answer::ok(big), Failure::TooLarge, "too_large", Class::Permanent),
    ];
    for (answer, expected, code, class) in cases {
        let answer = std::sync::Mutex::new(Some(answer));
        let server = stand_in::serve_as(&[PRICES], move |_, _| answer.lock().unwrap().take().unwrap_or(Answer::status(500)));
        let plan = fetch::plan(&source("https://prices.example.test/now", Some("prices-demo")),
            &keys.get(&slots(&["prices-demo"])).unwrap()).unwrap();
        let failure = reader(&server, &[(PRICES, PUBLIC)]).read(&plan).await.unwrap_err();
        assert_eq!(failure, expected, "{code}");
        assert_eq!((failure.code(), failure.class()), (code.to_string(), class));
        assert!(!has_canary(&format!("{failure} {failure:?}")), "{failure:?}");
    }
    for (failure, class) in [(Failure::Connect, Class::Temporary), (Failure::Timeout, Class::Temporary),
        (Failure::BodyCut, Class::Temporary), (Failure::DestinationRefused, Class::Permanent), (Failure::SourceRefused, Class::Permanent),
        (Failure::SecretMissing, Class::Auth), (Failure::SecretChanged, Class::Auth), (Failure::SecretHostMismatch, Class::Permanent)] {
        assert_eq!(failure.class(), class, "{failure}");
    }
}

#[tokio::test]
async fn a_read_that_takes_too_long_is_cut_off() {
    let server = stand_in::serve_as(&[PRICES], |_, _| Answer { wait: Duration::from_secs(3), ..Answer::ok("{}") });
    let mut slow = reader(&server, &[(PRICES, PUBLIC)]);
    slow.timeout = Duration::from_millis(300);
    let plan = fetch::plan(&source("https://prices.example.test/now", None), &BTreeMap::new()).unwrap();
    assert_eq!(slow.read(&plan).await, Err(Failure::Timeout));
}

#[test]
fn reads_share_an_answer_only_with_the_same_source_and_key_version() {
    let dir = tempfile::tempdir().unwrap();
    let keys = keys(dir.path(), PRICES);
    let dedup = |url: &str, slot: Option<&str>| {
        fetch::plan(&source(url, slot), &keys.get(&slots(&["prices-demo"])).unwrap()).unwrap().dedup
    };
    let first = dedup("https://prices.example.test/now", Some("prices-demo"));
    assert_eq!(dedup("https://prices.example.test/now", Some("prices-demo")), first, "the same read");
    assert_ne!(dedup("https://prices.example.test/now", None), first, "without the key");
    assert_ne!(dedup("https://prices.example.test/later", Some("prices-demo")), first, "another URL");
    keys.put("prices-demo", PRICES, Secret::new(CANARY.into())).unwrap();
    assert_ne!(dedup("https://prices.example.test/now", Some("prices-demo")), first, "the key set again");
    assert!(!has_canary(&first));
}

/// Nothing a read keeps or returns holds a key; the key file alone does.
#[test]
fn only_the_key_file_holds_a_key() {
    let dir = tempfile::tempdir().unwrap();
    let keys = keys(dir.path(), PRICES);
    keys.put("other-demo", "other.example.test", Secret::new(format!("{CANARY}-2"))).unwrap();
    let mut holding = Vec::new();
    for entry in walk(dir.path()) {
        if fs::read(&entry).unwrap().windows(CANARY.len()).any(|w| w == CANARY.as_bytes()) {
            holding.push(entry.strip_prefix(dir.path()).unwrap().display().to_string());
        }
    }
    assert_eq!(holding, ["secrets/widget-keys.json"]);
    assert!(!has_canary(&serde_json::to_string(&keys.list().unwrap()).unwrap()));
    let _: Value = serde_json::from_str(&fs::read_to_string(dir.path().join("secrets/widget-keys.json")).unwrap()).unwrap();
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
