//! YN-296 PR2: usage widgets on the quota reader, in a Workspace of a
//! temporary folder. claude-swap and Codex are stub scripts that count their
//! calls, DeepSeek's balance is a stand-in on 127.0.0.1 (routing_keys
//! balance.rs `TestHost`), and each test drives the reader's passes
//! (quota.rs `quota_pass`) and the scheduler's looks (schedule.rs `tick`)
//! itself. Synthetic accounts, emails and keys only; nothing here asks a
//! real service or reads a real login.
use super::{
    authorize::{self, Offer},
    fetch::{self, Failure},
    limits::{self, Limits},
    quota_source,
    schedule,
    secrets::Keys,
    spec,
    store::{self, Paused, RunStatus, State},
};
use crate::{
    routing_accounts::{self, CodexHome, CswapSettings},
    routing_keys::{Provider, Secret, Store as KeyStore},
    routing_readings::quota::{self, Wanted},
    server,
    updates::public_github::stand_in::{self, Answer},
    workspace::Workspace,
    workspace_backup,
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
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tower::ServiceExt;

const KEY_A: &str = "sk-synthetic-usage-a-0123456789abcdef";
const KEY_A2: &str = "sk-synthetic-usage-a2-fedcba9876543210";
const KEY_B: &str = "sk-synthetic-usage-b-0123456789abcdef";
const KEY_C: &str = "sk-synthetic-usage-c-0123456789abcdef";
const OP_REFERENCE: &str = "op://Vault/deepseek/credential";
const LOGIN_EMAIL: &str = "login@example.com";
const WORK_EMAIL: &str = "work@example.com";
const OTHER_EMAIL: &str = "other-home@example.com";
const BALANCE: &str = r#"{"is_available":true,"balance_infos":[
    {"currency":"CNY","total_balance":"110.00","granted_balance":"10.00","topped_up_balance":"100.00"}]}"#;

/// A stub Codex: logs which home each read is of (`codex-calls`) and each
/// request for its limits (`codex-limits`), names the account in that home's
/// `email` file (the host's own login's is `login-email`), and has 30% of the
/// week used at the login, 50% in a listed home.
const CODEX: &str = r#"
import json, os, sys
root = "ROOT"
home = os.environ.get("CODEX_HOME")
name = os.path.basename(home) if home else "login"
with open(os.path.join(root, "codex-calls"), "a") as log:
    log.write(name + "\n")
path = os.path.join(home, "email") if home else os.path.join(root, "login-email")
email = open(path).read().strip() if os.path.exists(path) else ""
used = 50 if home else 30
for line in sys.stdin:
    msg = json.loads(line)
    if "id" not in msg:
        continue
    m = msg.get("method")
    if m == "account/read":
        result = {"account": {"type": "chatgpt", "email": email, "planType": "plus"}} if email else {"account": None}
    elif m == "account/rateLimits/read":
        with open(os.path.join(root, "codex-limits"), "a") as log:
            log.write(name + "\n")
        result = {"rateLimits": {"limitId": "codex",
            "secondary": {"usedPercent": used, "windowDurationMins": 10080, "resetsAt": 1794500000}}}
    else:
        result = {}
    print(json.dumps({"id": msg["id"], "result": result}), flush=True)
"#;

fn python3() -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).map(|dir| dir.join("python3")).find(|p| p.is_file())
}

fn script(path: &Path, body: &str) {
    fs::write(path, body).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
}

fn usage(title: &str, minutes: u32, show: &[&str]) -> Value {
    json!({"spec":1,"title":title,"intervalMinutes":minutes,"size":"wide","source":{"type":"quota","show":show},
        "display":{"quota":"weekLeft"}})
}

/// A claude-swap account as `cswap list --json` lists it, `used` of its week.
fn account(number: u32, email: &str, organization: Option<&str>, used: Option<f64>) -> Value {
    match used {
        Some(used) => json!({"number":number,"email":email,"organizationUuid":organization,"active":number == 1,"usageStatus":"ok",
            "usage":{"sevenDay":{"pct":used,"resetsAt":"2026-11-12T18:00:00Z"}}}),
        None => json!({"number":number,"email":email,"organizationUuid":organization,"active":number == 1,
            "usageStatus":"token_expired","usage":null}),
    }
}

fn two_accounts() -> Vec<Value> {
    vec![account(1, "person@example.com", None, Some(16.0)), account(2, "second@example.com", Some("org-1"), None)]
}

/// Reads each stub and the stand-in were asked for.
#[derive(Clone, Debug, Default, PartialEq)]
struct Counts {
    cswap: usize,
    codex: BTreeMap<String, usize>,
    /// DeepSeek balance reads with KEY_A or KEY_A2, KEY_B and KEY_C.
    keys: [usize; 3],
}

fn counts(cswap: usize, codex: &[(&str, usize)], keys: [usize; 3]) -> Counts {
    Counts { cswap, codex: codex.iter().map(|(home, n)| (home.to_string(), *n)).collect(), keys }
}

struct Usage {
    dir: tempfile::TempDir,
    ws: Arc<Workspace>,
    deepseek: stand_in::Server,
    balance: Arc<Mutex<String>>,
    /// How long the DeepSeek stand-in waits before it answers, in ms.
    slow: Arc<AtomicU64>,
}

fn open(data: &Path, root: &Path, deepseek: &stand_in::Server) -> Arc<Workspace> {
    let ws = Workspace::new(data.to_path_buf(), root.display().to_string(), root.join("codex").display().to_string()).unwrap();
    ws.widgets.hold.store(true, Ordering::SeqCst);
    // Each test drives the reader's passes itself; a router would start its loop.
    ws.routing_quotas.hold();
    *ws.routing_quotas.balance_reader.lock().unwrap() = Some(crate::routing_keys::balance::Reader {
        test: Some(crate::routing_keys::balance::TestHost { base: format!("https://127.0.0.1:{}", deepseek.port), root: deepseek.root(),
            env: Vec::new() }),
    });
    ws
}

impl Usage {
    /// A Workspace whose claude-swap lists two accounts, whose Codex has the
    /// host's login and the home `work` signed in, and with two local
    /// DeepSeek keys and a 1Password one. None without python3 for the stub.
    async fn new() -> Option<Usage> {
        let Some(python) = python3() else {
            eprintln!("skipped: no python3 on PATH");
            return None;
        };
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        script(&root.join("codex"), &format!("#!{}\n{}", python.display(), CODEX.replace("ROOT", &root.display().to_string())));
        script(&root.join("cswap"), &format!("#!/bin/sh\necho x >> '{0}/cswap-calls'\ncat '{0}/list.json'\n", root.display()));
        let (balance, slow) = (Arc::new(Mutex::new(BALANCE.to_owned())), Arc::new(AtomicU64::new(0)));
        let (answering, waiting) = (balance.clone(), slow.clone());
        let deepseek = stand_in::serve(move |_, _| Answer {
            wait: Duration::from_millis(waiting.load(Ordering::SeqCst)),
            ..Answer::ok(answering.lock().unwrap().clone())
        });
        let ws = open(&root.join("data"), &root, &deepseek);
        let lab = Usage { dir, ws, deepseek, balance, slow };
        lab.accounts(&two_accounts());
        lab.ws.store.save_cswap_settings(&CswapSettings { command: root.join("cswap").display().to_string() }).unwrap();
        lab.sign_in("login", LOGIN_EMAIL);
        lab.home("work", WORK_EMAIL);
        lab.save_homes(&["work"]);
        let keys = KeyStore::of(&lab.ws.data_dir);
        keys.put_local("ds-a", Provider::Deepseek, Secret::new(KEY_A.into())).unwrap();
        keys.put_local("ds-b", Provider::Deepseek, Secret::new(KEY_B.into())).unwrap();
        keys.put_reference("ds-op", Provider::Deepseek, OP_REFERENCE).unwrap();
        lab.limits(|limits| limits.refresh_cooldown_seconds = 0).await;
        Some(lab)
    }

    fn root(&self) -> &Path {
        self.dir.path()
    }

    fn accounts(&self, accounts: &[Value]) {
        let list = json!({"schemaVersion":1,"activeAccountNumber":1,"accounts":accounts});
        fs::write(self.root().join("list.json"), list.to_string()).unwrap();
    }

    /// Signs the Codex home `id` (or the host's own login) in as `email`.
    fn sign_in(&self, id: &str, email: &str) {
        let file = if id == "login" { self.root().join("login-email") } else { self.root().join("homes").join(id).join("email") };
        fs::write(file, email).unwrap();
    }

    fn home(&self, id: &str, email: &str) {
        let home = self.root().join("homes").join(id);
        fs::create_dir_all(&home).unwrap();
        fs::set_permissions(&home, fs::Permissions::from_mode(0o700)).unwrap();
        self.sign_in(id, email);
    }

    fn save_homes(&self, ids: &[&str]) {
        let homes: Vec<CodexHome> = ids.iter().map(|id| CodexHome { id: id.to_string(), label: format!("Home {id}"),
            home: self.root().join("homes").join(id).display().to_string() }).collect();
        self.ws.store.save_codex_homes(&homes).unwrap();
    }

    async fn limits(&self, change: impl FnOnce(&mut Limits) + Send + 'static) {
        self.ws.stored(move |store| {
            let db = store.db.write()?;
            let mut limits = limits::get(&db)?;
            change(&mut limits);
            limits::save(&db, limits)?;
            Ok(())
        })
        .await
        .unwrap();
    }

    fn counts(&self) -> Counts {
        let lines = |name: &str| fs::read_to_string(self.root().join(name)).unwrap_or_default().lines().map(str::to_owned).collect::<Vec<_>>();
        let mut codex = BTreeMap::new();
        for home in lines("codex-calls") {
            *codex.entry(home).or_insert(0) += 1;
        }
        let heads = self.deepseek.requests();
        let with = |keys: &[&str]| heads.iter().filter(|head| keys.iter().any(|key| head.contains(key))).count();
        Counts { cswap: lines("cswap-calls").len(), codex, keys: [with(&[KEY_A, KEY_A2]), with(&[KEY_B]), with(&[KEY_C])] }
    }

    /// The requests for a Codex login's limits so far, by home.
    fn limit_reads(&self) -> BTreeMap<String, usize> {
        let mut reads = BTreeMap::new();
        for home in fs::read_to_string(self.root().join("codex-limits")).unwrap_or_default().lines() {
            *reads.entry(home.to_owned()).or_insert(0) += 1;
        }
        reads
    }

    /// The DeepSeek balance reads so far made with `key`.
    fn reads_with(&self, key: &str) -> usize {
        self.deepseek.requests().iter().filter(|head| head.contains(key)).count()
    }

    /// What was read since `before`.
    fn since(&self, before: &Counts) -> Counts {
        let now = self.counts();
        let codex = now.codex.iter().filter_map(|(home, n)| {
            let more = n - before.codex.get(home).copied().unwrap_or(0);
            (more > 0).then(|| (home.clone(), more))
        }).collect();
        Counts { cswap: now.cswap - before.cswap, codex, keys: [0, 1, 2].map(|i| now.keys[i] - before.keys[i]) }
    }

    /// One pass of the reader, and what it read.
    async fn pass(&self, timed: bool) -> Counts {
        let before = self.counts();
        self.ws.quota_pass(timed).await;
        self.since(&before)
    }

    fn kept(&self) -> Vec<(String, Value, String)> {
        self.ws.store.quotas().unwrap()
    }

    async fn draft(&self, spec: Value) -> String {
        self.ws.stored(move |store| Ok(authorize::draft(&*store.db.write()?, "user", &spec)?.0)).await.unwrap()
    }

    async fn offer(&self, id: &str) -> anyhow::Result<Offer> {
        let (keys, id) = (Keys::of(&self.ws.data_dir), id.to_owned());
        self.ws.stored(move |store| {
            let db = store.db.read()?;
            let latest = store::widget(&db, &id)?.unwrap().latest_version;
            authorize::offer(&db, &keys, &id, latest)
        })
        .await
    }

    /// The user enables the newest version as Home offers it now.
    async fn enable(&self, id: &str) -> anyhow::Result<store::Grant> {
        let offer = self.offer(id).await?;
        schedule::enable(&self.ws, id, offer.version, offer.hash, offer.targets, offer.account, None, None).await
    }

    async fn snapshot(&self, id: &str) -> Option<store::Snapshot> {
        let id = id.to_owned();
        self.ws.stored(move |store| store::snapshot(&*store.db.read()?, &id)).await.unwrap()
    }

    async fn sql(&self, statement: &'static str, values: Vec<String>) {
        self.ws.stored(move |store| Ok(store.db.write()?.execute(statement, rusqlite::params_from_iter(values))?)).await.unwrap();
    }

    /// The scheduler looks at `now`, and the runs it started end.
    async fn tick(&self, now: DateTime<Utc>) -> Vec<store::Run> {
        let started = schedule::tick(&self.ws, now, false).await.unwrap().started;
        for run in &started {
            self.settle(&run.widget_id).await;
        }
        let mut ended = Vec::new();
        for run in started {
            let id = run.id.clone();
            ended.push(self.ws.stored(move |store| Ok(store::run(&*store.db.read()?, &id)?.unwrap())).await.unwrap());
        }
        ended
    }

    async fn settle(&self, id: &str) {
        for _ in 0..500 {
            if self.ws.widgets.going(id).is_none() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("the run of {id} did not end");
    }

    /// Core stops and starts again on the same folder: nothing stays in memory.
    async fn restart(self) -> Usage {
        let Usage { dir, ws, deepseek, balance, slow } = self;
        for _ in 0..250 {
            if Arc::strong_count(&ws) == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let data = ws.data_dir.clone();
        drop(ws);
        let ws = open(&data, dir.path(), &deepseek);
        Usage { dir, ws, deepseek, balance, slow }
    }
}

fn items(snapshot: &store::Snapshot) -> Vec<Value> {
    snapshot.body["elements"]["m"]["props"]["items"].as_array().unwrap().clone()
}

fn labels(snapshot: &store::Snapshot) -> Vec<String> {
    items(snapshot).iter().map(|item| item["label"].as_str().unwrap().to_owned()).collect()
}

fn value(snapshot: &store::Snapshot, label: &str) -> Value {
    items(snapshot).into_iter().find(|item| item["label"] == label).unwrap_or_else(|| panic!("{label}: {:?}", snapshot.body))["value"].clone()
}

fn code(error: &anyhow::Error) -> String {
    error.to_string().split(':').next().unwrap().to_owned()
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

fn claude(email: &str, organization: Option<&str>) -> String {
    format!("claude:{}", routing_accounts::fingerprint(email, organization))
}

fn codex(home: &str, email: &str) -> String {
    format!("codex:{home}:{}", quota::codex_fingerprint(email))
}

async fn set_at(lab: &Usage, key: &str) -> String {
    let (dir, key) = (lab.ws.data_dir.clone(), key.to_owned());
    tokio::task::spawn_blocking(move || KeyStore::of(&dir).keys().unwrap().into_iter().find(|k| k.id == key).unwrap().set_at)
        .await
        .unwrap()
}

/// The write of `key` Core keeps a version of: what a grant names it by.
async fn version(lab: &Usage, key: &str) -> String {
    let (dir, key) = (lab.ws.data_dir.clone(), key.to_owned());
    tokio::task::spawn_blocking(move || KeyStore::of(&dir).keys().unwrap().into_iter().find(|k| k.id == key).unwrap().version.unwrap())
        .await
        .unwrap()
}

/// Design §13 T13, and the lead's 15706: the reader reads for an active
/// usage widget on its timed passes with no page open, and only the accounts
/// granted; paused, deleted or restored it reads nothing for it, and a page
/// and widgets reading the same accounts read each once.
#[tokio::test(flavor = "multi_thread")]
async fn the_reader_reads_for_a_usage_widget_only_the_accounts_granted_and_only_while_it_is_active() {
    let Some(lab) = Usage::new().await else { return };
    assert_eq!(lab.pass(true).await, Counts::default(), "no widget, no page, no policy: a timed pass reads nothing");
    let id = lab.draft(usage("Usage", 5, &["claude", "codex", "deepseek"])).await;

    // Tried before anything was read: the reader is woken for what it shows,
    // as a page wakes it, and never asked for a 1Password key's balance.
    let tried = schedule::trial(&lab.ws, &id, 1, None).await.unwrap();
    assert_eq!((tried.ok, tried.error.as_deref(), tried.reading), (false, Some("quota_unread"), true), "{tried:?}");
    assert_eq!(lab.pass(false).await, counts(1, &[("login", 1), ("work", 1)], [1, 1, 0]), "the woken pass");
    assert!(!lab.kept().iter().any(|(source, _, _)| source == "balance:ds-op"), "never the 1Password key");
    // A trial is not a page showing the allowances: timed passes read nothing for it.
    assert_eq!(lab.pass(true).await, Counts::default());

    let tried = schedule::trial(&lab.ws, &id, 1, None).await.unwrap();
    assert!(tried.ok && !tried.reading, "{tried:?}");
    let offer = lab.offer(&id).await.unwrap();
    assert_eq!(offer.targets, ["quota:claude", "quota:codex", "quota:deepseek"]);
    let mut granted = [claude("person@example.com", None), claude("second@example.com", Some("org-1")), codex("login", LOGIN_EMAIL),
        codex("work", WORK_EMAIL), format!("deepseek:ds-a@{}", version(&lab, "ds-a").await), format!("deepseek:ds-b@{}", version(&lab, "ds-b").await)];
    granted.sort();
    assert_eq!(offer.account, granted.join(","), "each account in its scopes, and not the 1Password key");
    assert_eq!((offer.requests_per_day, offer.slots.len(), offer.accounts.len()), (288, 0, 6));
    let shown = serde_json::to_string(&offer).unwrap() + &serde_json::to_string(&tried).unwrap();
    let root = lab.root().display().to_string();
    let when = set_at(&lab, "ds-a").await;
    for absent in ["example.com", KEY_A, KEY_B, OP_REFERENCE, "ds-op", root.as_str(), when.as_str()] {
        assert!(!shown.contains(absent), "{absent} is not in what the user is shown: {shown}");
    }
    lab.enable(&id).await.unwrap();

    // Accounts added after the grant are neither read nor shown for it.
    let mut three = two_accounts();
    three.push(account(3, "third@example.com", None, Some(50.0)));
    lab.accounts(&three);
    KeyStore::of(&lab.ws.data_dir).put_local("ds-c", Provider::Deepseek, Secret::new(KEY_C.into())).unwrap();
    lab.home("other", OTHER_EMAIL);
    lab.save_homes(&["work", "other"]);
    let granted_reads = counts(1, &[("login", 1), ("work", 1)], [1, 1, 0]);
    assert_eq!(lab.pass(true).await, granted_reads, "a widget on, no page: a timed pass reads what it was granted");
    let standing = lab.ws.stored(|store| super::standing(&*store.db.read()?)).await.unwrap();
    assert_eq!((standing.cswap.len(), standing.codex.len(), standing.balances.len()), (2, 2, 2), "{standing:?}");
    assert!(standing.codex.values().chain(standing.balances.values()).all(|granted| granted.len() == 1), "{standing:?}");

    // Paused: nothing. Resumed (an account added does not stop it): again.
    assert!(schedule::pause(&lab.ws, &id).await.unwrap());
    assert_eq!(lab.pass(true).await, Counts::default(), "paused, the reader goes back to reading only for a page");
    assert!(schedule::resume(&lab.ws, &id).await.unwrap());
    assert_eq!(lab.pass(true).await, granted_reads);

    // Core restarts: what it reads for the widget comes from the database.
    let lab = lab.restart().await;
    assert_eq!(lab.pass(true).await, granted_reads, "after a restart");

    // Deleted: nothing.
    assert!(schedule::delete(&lab.ws, &id).await.unwrap());
    assert_eq!(lab.pass(true).await, Counts::default());

    // A page shows the allowances: each timed pass reads every account, never
    // the 1Password key's balance; with a widget on as well, each once.
    lab.ws.routing_quotas.asked(Wanted::default());
    let everything = counts(1, &[("login", 1), ("other", 1), ("work", 1)], [1, 1, 1]);
    assert_eq!(lab.pass(true).await, everything);
    let again = lab.draft(usage("Usage again", 5, &["claude", "codex", "deepseek"])).await;
    lab.enable(&again).await.unwrap();
    let second = lab.draft(usage("Claude only", 5, &["claude"])).await;
    lab.enable(&second).await.unwrap();
    assert_eq!(lab.pass(true).await, everything, "a page and two widgets: each account read once in a pass");
    assert!(!lab.kept().iter().any(|(source, _, _)| source == "balance:ds-op"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_usage_widget_shows_its_accounts_as_read_at_their_time_and_stale_when_the_reader_says() {
    let Some(lab) = Usage::new().await else { return };
    let id = lab.draft(usage("Usage", 30, &["deepseek", "codex", "claude"])).await;
    schedule::trial(&lab.ws, &id, 1, None).await.unwrap();
    lab.pass(false).await;
    lab.enable(&id).await.unwrap();
    let oldest = lab.kept().into_iter().map(|(_, _, at)| at).min_by_key(|at| DateTime::parse_from_rfc3339(at).unwrap()).unwrap();

    let before = lab.counts();
    let start = Utc::now();
    let ran = lab.tick(start).await;
    assert_eq!(ran.iter().map(|run| run.status).collect::<Vec<_>>(), [RunStatus::Ok]);
    assert_eq!(lab.since(&before), Counts::default(), "a run sends nothing and starts no pass of the reader");
    let snapshot = lab.snapshot(&id).await.unwrap();
    assert_eq!(snapshot.observed_at, oldest, "the time of the oldest reading shown, not the run's");
    assert_eq!(labels(&snapshot), ["Claude #1", "Claude #2", "Codex", "Home work", "DeepSeek ds-a", "DeepSeek ds-b"],
        "Claude by number, Codex as listed, then the keys: {:?}", snapshot.body);
    assert_eq!((value(&snapshot, "Claude #1"), value(&snapshot, "Codex"), value(&snapshot, "Home work")), (json!(84.0), json!(70.0), json!(50.0)));
    let first = &items(&snapshot)[0];
    assert_eq!((first["unit"].clone(), first["detail"].clone()), (json!("%"), json!("Resets 2026-11-12 18:00 UTC")));
    let expired = &items(&snapshot)[1];
    assert_eq!((expired["value"].clone(), expired["detail"].clone()),
        (json!("—"), json!("claude-swap has no usage for this account (token_expired)")));
    let key = items(&snapshot).into_iter().find(|item| item["label"] == "DeepSeek ds-a").unwrap();
    assert_eq!((key["value"].clone(), key["unit"].clone()), (json!(110.0), json!("CNY")));
    let history = lab.ws.stored({
        let id = id.clone();
        move |store| store::history(&*store.db.read()?, &id)
    }).await.unwrap();
    assert!(history.is_empty(), "a usage widget keeps no history");

    let app = server::router(lab.ws.clone(), lab.ws.data_dir.join("assets"));
    let stale = |listed: &str| -> Value {
        let listed: Value = serde_json::from_str(listed).unwrap();
        listed["widgets"].as_array().unwrap().iter().find(|w| w["id"] == id.as_str()).unwrap()["snapshot"]["stale"].clone()
    };
    let (status, listed) = call(&app, "GET", "/api/widgets", None, &[]).await;
    assert_eq!((status, stale(&listed)), (StatusCode::OK, json!(false)), "{listed}");

    // Readings eleven minutes old: shown at that time, and stale as the reader
    // says (600 s), though two intervals of this widget are an hour.
    let old = (Utc::now() - Span::minutes(11)).to_rfc3339();
    lab.sql("UPDATE routing_quotas SET observed_at=?1", vec![old.clone()]).await;
    let ran = lab.tick(start + Span::minutes(30)).await;
    assert_eq!(ran.iter().map(|run| run.status).collect::<Vec<_>>(), [RunStatus::Ok]);
    assert_eq!(lab.snapshot(&id).await.unwrap().observed_at, old);
    let (_, listed) = call(&app, "GET", "/api/widgets", None, &[]).await;
    assert_eq!(stale(&listed), json!(true), "{listed}");

    // The user's refresh reads what is kept again; it wakes no reader.
    let before = lab.counts();
    let refreshed = schedule::refresh_now(&lab.ws, &id).await.unwrap();
    assert_eq!(refreshed.how, "started");
    lab.settle(&id).await;
    assert_eq!(lab.since(&before), Counts::default());
    assert_eq!(lab.snapshot(&id).await.unwrap().run_id, refreshed.run_id);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_account_granted_that_is_gone_or_another_now_pauses_the_widget_and_none_of_another_accounts_values_show() {
    let Some(lab) = Usage::new().await else { return };
    let id = lab.draft(usage("Usage", 5, &["claude", "codex", "deepseek"])).await;
    schedule::trial(&lab.ws, &id, 1, None).await.unwrap();
    lab.pass(false).await;
    lab.enable(&id).await.unwrap();
    let start = Utc::now();
    let mut step = 0;
    let mut next = || {
        step += 5;
        start + Span::minutes(step)
    };
    let changed = |lab: &Usage, id: String| {
        let ws = lab.ws.clone();
        async move {
            let widget = ws.stored(move |store| Ok(store::widget(&*store.db.read()?, &id)?.unwrap())).await.unwrap();
            (widget.state, widget.paused, widget.last_error)
        }
    };
    assert_eq!(lab.tick(next()).await[0].status, RunStatus::Ok);
    let shown = lab.snapshot(&id).await.unwrap();

    // A claude-swap account removed: the widget pauses, and shows what it last read.
    lab.accounts(&two_accounts()[..1]);
    assert_eq!(lab.pass(true).await.cswap, 1);
    let ran = lab.tick(next()).await;
    assert_eq!((ran[0].status, ran[0].reason.as_deref()), (RunStatus::Failed, Some("account_changed")));
    assert_eq!(changed(&lab, id.clone()).await, (State::Paused, Some(Paused::Auth), Some("account_changed".into())));
    assert_eq!(lab.snapshot(&id).await.unwrap(), shown, "the last good read stays as it was");
    assert_eq!(code(&schedule::resume(&lab.ws, &id).await.unwrap_err()), "account_changed", "only enabling it again");
    assert_eq!(lab.pass(true).await, Counts::default(), "paused, nothing is read for it");
    lab.enable(&id).await.unwrap();
    assert_eq!(lab.tick(next()).await[0].status, RunStatus::Ok);
    let snapshot = lab.snapshot(&id).await.unwrap();
    assert!(!labels(&snapshot).contains(&"Claude #2".to_owned()), "{:?}", snapshot.body);

    // A key set again is another account: the balance read with the earlier
    // key is never shown under the new grant, only one read with this key.
    lab.pass(true).await;
    KeyStore::of(&lab.ws.data_dir).put_local("ds-a", Provider::Deepseek, Secret::new(KEY_A2.into())).unwrap();
    let ran = lab.tick(next()).await;
    assert_eq!(ran[0].reason.as_deref(), Some("account_changed"));
    let offer = lab.offer(&id).await.unwrap();
    assert!(!offer.account.contains(&claude("second@example.com", Some("org-1"))),
        "an account a read for widgets found gone is not offered again from the older whole list: {}", offer.account);
    lab.enable(&id).await.unwrap();
    *lab.balance.lock().unwrap() = BALANCE.replace("110.00", "220.00");
    assert_eq!(lab.tick(next()).await[0].status, RunStatus::Ok);
    let snapshot = lab.snapshot(&id).await.unwrap();
    assert_eq!((value(&snapshot, "DeepSeek ds-a"), value(&snapshot, "DeepSeek ds-b")), (json!("—"), json!(110.0)),
        "the 110 read with the earlier key is not this key's: {:?}", snapshot.body);
    let before = lab.counts();
    lab.pass(true).await;
    assert_eq!(lab.since(&before).keys, [1, 1, 0]);
    assert_eq!(lab.deepseek.requests().iter().filter(|head| head.contains(KEY_A2)).count(), 1, "with the key set now");
    assert_eq!(lab.tick(next()).await[0].status, RunStatus::Ok);
    assert_eq!(value(&lab.snapshot(&id).await.unwrap(), "DeepSeek ds-a"), json!(220.0));

    // A Codex home signed in to another account.
    lab.sign_in("work", OTHER_EMAIL);
    lab.pass(true).await;
    assert_eq!(lab.tick(next()).await[0].reason.as_deref(), Some("account_changed"));
    assert_eq!(code(&schedule::resume(&lab.ws, &id).await.unwrap_err()), "account_changed");
    let offer = lab.offer(&id).await.unwrap();
    assert!(offer.account.contains(&codex("work", OTHER_EMAIL)) && !offer.account.contains(&codex("work", WORK_EMAIL)));
    lab.enable(&id).await.unwrap();
    assert_eq!(lab.tick(next()).await[0].status, RunStatus::Ok);

    // A key moved to 1Password is never read for a widget: another account too.
    KeyStore::of(&lab.ws.data_dir).put_reference("ds-b", Provider::Deepseek, OP_REFERENCE).unwrap();
    assert_eq!(lab.tick(next()).await[0].reason.as_deref(), Some("account_changed"));
    let offer = lab.offer(&id).await.unwrap();
    assert!(!offer.account.contains("ds-b"), "{}", offer.account);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restored_backup_reads_nothing_for_its_usage_widgets_until_the_user_resumes_one_whose_accounts_are_there() {
    let Some(lab) = Usage::new().await else { return };
    let all = lab.draft(usage("Usage", 5, &["claude", "codex", "deepseek"])).await;
    schedule::trial(&lab.ws, &all, 1, None).await.unwrap();
    lab.pass(false).await;
    lab.enable(&all).await.unwrap();
    let subscriptions = lab.draft(usage("Subscriptions", 5, &["claude", "codex"])).await;
    lab.enable(&subscriptions).await.unwrap();
    assert_eq!(lab.tick(Utc::now()).await.len(), 2);
    let kept = lab.snapshot(&all).await.unwrap();

    let out = lab.root().join("backup");
    workspace_backup::running(&lab.ws.data_dir, &lab.ws.store, &out, &workspace_backup::Control::default()).unwrap();
    let target = lab.root().join("restored");
    workspace_backup::restore(&out, &target).unwrap();
    let copy = open(&target, lab.root(), &lab.deepseek);
    let before = lab.counts();
    copy.quota_pass(true).await;
    assert_eq!(lab.since(&before), Counts::default(), "the copy's widgets are paused: it reads nothing for them");
    let widget = |id: String| {
        let copy = copy.clone();
        async move { copy.stored(move |store| Ok(store::widget(&*store.db.read()?, &id)?.unwrap())).await.unwrap() }
    };
    for id in [&all, &subscriptions] {
        assert_eq!((widget(id.clone()).await.state, widget(id.clone()).await.paused), (State::Paused, Some(Paused::Restored)));
    }
    let restored = copy.stored({
        let id = all.clone();
        move |store| store::snapshot(&*store.db.read()?, &id)
    }).await.unwrap().unwrap();
    assert_eq!((restored.observed_at, restored.body), (kept.observed_at, kept.body), "kept at the time it was read");

    // The copy has no routing keys (a backup never holds the secrets folder):
    // the widget granted a key is not resumed; the other is, and read again.
    assert_eq!(code(&schedule::resume(&copy, &all).await.unwrap_err()), "account_changed");
    assert!(schedule::resume(&copy, &subscriptions).await.unwrap());
    let before = lab.counts();
    copy.quota_pass(true).await;
    assert_eq!(lab.since(&before), counts(1, &[("login", 1), ("work", 1)], [0, 0, 0]));
    // The Workspace backed up reads on for both.
    assert_eq!(lab.pass(true).await, counts(1, &[("login", 1), ("work", 1)], [1, 1, 0]));
}

#[tokio::test(flavor = "multi_thread")]
async fn usage_widgets_are_the_users_alone_and_no_answer_names_an_email_a_folder_or_a_key() {
    let Some(lab) = Usage::new().await else { return };
    let id = lab.draft(usage("Usage", 5, &["claude", "codex", "deepseek"])).await;
    let app = server::router(lab.ws.clone(), lab.ws.data_dir.join("assets"));
    let agent = [("authorization", "Bearer agent-token-synthetic")];
    for (method, path) in [("GET", "/api/widgets".to_owned()), ("GET", format!("/api/widgets/{id}/versions/1")),
        ("POST", format!("/api/widgets/{id}/versions/1/trial")), ("POST", format!("/api/widgets/{id}/enable")),
        ("POST", format!("/api/widgets/{id}/refresh"))] {
        let (status, answer) = call(&app, method, &path, Some(json!({})), &agent).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}: {answer}");
    }
    let before = lab.counts();
    let (status, offered) = call(&app, "GET", &format!("/api/widgets/{id}/versions/1"), None, &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(serde_json::from_str::<Value>(&offered).unwrap()["offerError"]["error"], "quota_unread", "{offered}");
    let (status, tried) = call(&app, "POST", &format!("/api/widgets/{id}/versions/1/trial"), None, &[]).await;
    assert_eq!((status, serde_json::from_str::<Value>(&tried).unwrap()["reading"].clone()), (StatusCode::OK, json!(true)), "{tried}");
    lab.pass(false).await;
    assert_eq!(lab.since(&before), counts(1, &[("login", 1), ("work", 1)], [1, 1, 0]), "only the user's trial woke the reader");
    let mut answers = vec![offered, tried];
    let (_, offered) = call(&app, "GET", &format!("/api/widgets/{id}/versions/1"), None, &[]).await;
    let offer = serde_json::from_str::<Value>(&offered).unwrap()["offer"].clone();
    assert_eq!(offer["accounts"].as_array().map(Vec::len), Some(6), "{offered}");
    let approval = json!({"version": offer["version"], "hash": offer["hash"], "targets": offer["targets"], "account": offer["account"]});
    let (status, enabled) = call(&app, "POST", &format!("/api/widgets/{id}/enable"), Some(approval), &[]).await;
    assert_eq!(status, StatusCode::OK, "{enabled}");
    lab.tick(Utc::now()).await;
    let (_, tried) = call(&app, "POST", &format!("/api/widgets/{id}/versions/1/trial"), None, &[]).await;
    let (_, listed) = call(&app, "GET", "/api/widgets", None, &[]).await;
    answers.extend([offered, enabled, tried, listed]);
    for answer in &answers {
        for absent in ["example.com", KEY_A, KEY_B, OP_REFERENCE, "homes/work", "login-email"] {
            assert!(!answer.contains(absent), "{absent} is not in {answer}");
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_usage_widget_is_never_planned_as_a_request_and_a_grant_names_only_accounts() {
    let Some(lab) = Usage::new().await else { return };
    let source = spec::parse(&usage("Usage", 5, &["claude"])).unwrap().source;
    assert_eq!(fetch::plan(&source, &Default::default()).unwrap_err(), Failure::SourceRefused);
    let id = lab.draft(usage("Usage", 5, &["claude"])).await;
    let (keys, wid) = (Keys::of(&lab.ws.data_dir), id.clone());
    let refused = lab.ws.stored(move |store| authorize::trial(&*store.db.read()?, &keys, &wid, 1, None).map(|_| ())).await.unwrap_err();
    assert_eq!(code(&refused), "source_refused");
    let routing = KeyStore::of(&lab.ws.data_dir);
    for account in ["", "claude:", "codex:login", "deepseek:ds-a", "weather.example.test", "claude:aa,"] {
        let routing = KeyStore::of(&lab.ws.data_dir);
        let shown = lab.ws.stored(move |store| quota_source::show(&*store.db.read()?, &routing, account)).await.unwrap();
        assert_eq!(shown, Err(Failure::AccountChanged), "{account:?}");
    }
    // Granted, but nothing read yet: unread, and the run backs off.
    let account = claude("person@example.com", None);
    let shown = lab.ws.stored(move |store| quota_source::show(&*store.db.read()?, &routing, &account)).await.unwrap();
    assert_eq!(shown, Err(Failure::QuotaUnread));
    assert_eq!(Failure::QuotaUnread.class(), fetch::Class::Temporary);
    assert_eq!(Failure::AccountChanged.class(), fetch::Class::Auth);
    // The same email names a Codex account apart from a Claude one, whatever its case.
    assert_eq!(quota::codex_fingerprint(" Person@Example.com"), quota::codex_fingerprint("person@example.com"));
    assert_ne!(quota::codex_fingerprint("person@example.com"), routing_accounts::fingerprint("person@example.com", None));
    assert_eq!(spec::QUOTA_MINUTES, 5);
}

/// What `now` counts beyond `before`, by home.
fn more(now: &BTreeMap<String, usize>, before: &BTreeMap<String, usize>) -> BTreeMap<String, usize> {
    now.iter().filter_map(|(home, n)| {
        let more = n - before.get(home).copied().unwrap_or(0);
        (more > 0).then(|| (home.clone(), more))
    }).collect()
}

fn homes(counts: &[(&str, usize)]) -> BTreeMap<String, usize> {
    counts.iter().map(|(home, n)| (home.to_string(), *n)).collect()
}

/// Task comment 15742 ①: a key set again within the second it was granted
/// in, or removed and set again, is another key, though the time it was set
/// is the same to the second. The grant does not hold for it, and the reader
/// never reads the new key for the widget.
#[tokio::test(flavor = "multi_thread")]
async fn a_key_set_again_within_the_second_it_was_granted_is_another_key() {
    let Some(lab) = Usage::new().await else { return };
    let id = lab.draft(usage("Balances", 5, &["deepseek"])).await;
    let keys = KeyStore::of(&lab.ws.data_dir);
    let mut at = Utc::now();
    for removed in [false, true] {
        let mut tries = 0;
        loop {
            keys.put_local("ds-a", Provider::Deepseek, Secret::new(KEY_A.into())).unwrap();
            let granted = set_at(&lab, "ds-a").await;
            lab.enable(&id).await.unwrap();
            if removed {
                assert!(keys.remove("ds-a").unwrap());
            }
            keys.put_local("ds-a", Provider::Deepseek, Secret::new(KEY_A2.into())).unwrap();
            if set_at(&lab, "ds-a").await == granted {
                break;
            }
            tries += 1;
            assert!(tries < 10, "the key was never granted and set again within one second");
        }
        *lab.balance.lock().unwrap() = BALANCE.replace("110.00", "220.00");
        tokio::time::sleep(Duration::from_millis(1100)).await;
        let before = lab.reads_with(KEY_A2);
        lab.pass(true).await;
        assert_eq!(lab.reads_with(KEY_A2), before, "removed: {removed}: the key set since the grant is never read for the widget");
        at += Span::minutes(5);
        let ran = lab.tick(at).await;
        assert_eq!((ran[0].status, ran[0].reason.as_deref()), (RunStatus::Failed, Some("account_changed")), "removed: {removed}");
        if let Some(snapshot) = lab.snapshot(&id).await {
            assert_ne!(value(&snapshot, "DeepSeek ds-a"), json!(220.0), "the new key's balance never shows under the earlier grant");
        }
        *lab.balance.lock().unwrap() = BALANCE.to_owned();
    }
}

/// Task comment 15742 ①: the reader lists the keys, then reads one. A key
/// switched in between, to 1Password, to another provider or set again, is
/// not the key granted: nothing is read with it for the widget, and
/// 1Password is never asked. A page keeps its own leave: local keys when it
/// shows them, 1Password ones only when it is opened to read them.
#[tokio::test(flavor = "multi_thread")]
async fn a_key_switched_after_the_reader_listed_it_is_never_read_for_a_widget() {
    let Some(lab) = Usage::new().await else { return };
    let id = lab.draft(usage("Balances", 5, &["deepseek"])).await;
    let dir = lab.ws.data_dir.clone();
    let switch = |how: &'static str| {
        let (dir, done) = (dir.clone(), AtomicBool::new(false));
        *lab.ws.routing_quotas.after_listing.lock().unwrap() = Some(Box::new(move || {
            if done.swap(true, Ordering::SeqCst) {
                return;
            }
            let keys = KeyStore::of(&dir);
            match how {
                "1Password" => keys.put_reference("ds-b", Provider::Deepseek, OP_REFERENCE).map(drop).unwrap(),
                "another provider" => keys.put_local("ds-b", Provider::Openai, Secret::new(KEY_C.into())).map(drop).unwrap(),
                _ => keys.put_local("ds-b", Provider::Deepseek, Secret::new(KEY_C.into())).map(drop).unwrap(),
            }
        }));
    };
    let mut at = Utc::now();
    for how in ["1Password", "another provider", "set again"] {
        KeyStore::of(&dir).put_local("ds-b", Provider::Deepseek, Secret::new(KEY_B.into())).unwrap();
        lab.enable(&id).await.unwrap();
        switch(how);
        let (asked, with_c, with_a) = (crate::routing_keys::op::READS.load(Ordering::SeqCst), lab.reads_with(KEY_C), lab.reads_with(KEY_A));
        lab.pass(true).await;
        assert_eq!(crate::routing_keys::op::READS.load(Ordering::SeqCst), asked, "{how}: 1Password is never asked for a widget");
        assert_eq!(lab.reads_with(KEY_C), with_c, "{how}: nothing is read with the key it is now");
        assert_eq!(lab.reads_with(KEY_A), with_a + 1, "{how}: the other key granted is read");
        at += Span::minutes(5);
        assert_eq!(lab.tick(at).await[0].reason.as_deref(), Some("account_changed"), "{how}");
    }

    // A page that shows the allowances reads local keys; one switched to
    // 1Password since it was listed is not read while the page is not opened
    // to read 1Password keys, and is when it is.
    KeyStore::of(&dir).put_local("ds-b", Provider::Deepseek, Secret::new(KEY_B.into())).unwrap();
    switch("1Password");
    let asked = crate::routing_keys::op::READS.load(Ordering::SeqCst);
    lab.ws.routing_quotas.asked(Wanted { balances: true, ..Wanted::default() });
    lab.pass(false).await;
    assert_eq!(crate::routing_keys::op::READS.load(Ordering::SeqCst), asked, "a page not opened to read 1Password keys");
    *lab.ws.routing_quotas.after_listing.lock().unwrap() = None;
    lab.ws.routing_quotas.asked(Wanted { op_balances: true, ..Wanted::default() });
    lab.pass(false).await;
    assert!(crate::routing_keys::op::READS.load(Ordering::SeqCst) > asked, "a page opened to read them still does");
}

/// Task comment 15742 ①: a balance read with a key that is set again while
/// the read is under way answers after: it is never shown as the new key's.
#[tokio::test(flavor = "multi_thread")]
async fn a_balance_read_with_an_earlier_key_that_answers_late_never_shows_as_the_new_keys() {
    let Some(lab) = Usage::new().await else { return };
    let id = lab.draft(usage("Balances", 5, &["deepseek"])).await;
    lab.enable(&id).await.unwrap();
    lab.slow.store(1500, Ordering::SeqCst);
    let ws = lab.ws.clone();
    let pass = tokio::spawn(async move { ws.quota_pass(true).await });
    for _ in 0..100 {
        if lab.reads_with(KEY_A) > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(lab.reads_with(KEY_A), 1, "the read with the earlier key is under way");
    KeyStore::of(&lab.ws.data_dir).put_local("ds-a", Provider::Deepseek, Secret::new(KEY_A2.into())).unwrap();
    lab.enable(&id).await.unwrap();
    lab.slow.store(0, Ordering::SeqCst);
    pass.await.unwrap();
    let at = Utc::now();
    assert_eq!(lab.tick(at).await[0].status, RunStatus::Ok);
    assert_eq!(value(&lab.snapshot(&id).await.unwrap(), "DeepSeek ds-a"), json!("—"), "the earlier key's balance, answered late");
    *lab.balance.lock().unwrap() = BALANCE.replace("110.00", "220.00");
    tokio::time::sleep(Duration::from_millis(1100)).await;
    lab.pass(true).await;
    assert_eq!(lab.reads_with(KEY_A2), 1);
    assert_eq!(lab.tick(at + Span::minutes(5)).await[0].status, RunStatus::Ok);
    assert_eq!(value(&lab.snapshot(&id).await.unwrap(), "DeepSeek ds-a"), json!(220.0));
}

/// Task comment 15742 ②: a Codex home signed in to another account is never
/// asked for that account's quota for a widget granted the earlier one,
/// however many passes go by before the widget runs again, and no reading
/// gives the new account a week. The widget still pauses as account_changed.
/// A page that reads every login reads it once a pass, for itself and the
/// widget.
#[tokio::test(flavor = "multi_thread")]
async fn a_widget_never_asks_for_the_quota_of_another_account_signed_in_to_a_home_it_was_granted() {
    let Some(lab) = Usage::new().await else { return };
    let id = lab.draft(usage("Codex", 60, &["codex"])).await;
    schedule::trial(&lab.ws, &id, 1, None).await.unwrap();
    lab.pass(false).await;
    lab.enable(&id).await.unwrap();
    let start = Utc::now();
    assert_eq!(lab.tick(start).await[0].status, RunStatus::Ok);

    lab.sign_in("work", OTHER_EMAIL);
    let (before, limits) = (lab.counts(), lab.limit_reads());
    for _ in 0..3 {
        lab.pass(true).await;
    }
    assert_eq!(lab.since(&before).codex, homes(&[("login", 3), ("work", 3)]), "each pass asks each granted home whose login it is");
    assert_eq!(more(&lab.limit_reads(), &limits), homes(&[("login", 3)]), "and the quota of the account granted only");
    let other = quota::codex_fingerprint(OTHER_EMAIL);
    for (source, reading, _) in lab.kept() {
        assert!(!(reading["fingerprint"] == other.as_str() && reading["week"].is_object()), "{source} gives the new account a week: {reading}");
    }
    let ran = lab.tick(start + Span::minutes(60)).await;
    assert_eq!((ran[0].status, ran[0].reason.as_deref()), (RunStatus::Failed, Some("account_changed")));
    assert_eq!(lab.pass(true).await, Counts::default(), "paused: nothing is read for it");

    // Enabled again for the account there now; a page shows the allowances:
    // each login is read once a pass, its quota with it, for both.
    lab.enable(&id).await.unwrap();
    lab.ws.routing_quotas.asked(Wanted::default());
    let (before, limits) = (lab.counts(), lab.limit_reads());
    lab.pass(true).await;
    assert_eq!(lab.since(&before).codex, homes(&[("login", 1), ("work", 1)]));
    assert_eq!(more(&lab.limit_reads(), &limits), homes(&[("login", 1), ("work", 1)]));
    assert_eq!(lab.tick(start + Span::minutes(120)).await[0].status, RunStatus::Ok);
    assert_eq!(value(&lab.snapshot(&id).await.unwrap(), "Home work"), json!(50.0));
}

/// Task comment 15742 ②: what the routing policy reads of every login it
/// needs is the widget's read too: once a pass, the quota of an account
/// signed in since included, as the policy needs it.
#[tokio::test(flavor = "multi_thread")]
async fn a_widget_shares_what_the_policy_reads_of_every_login() {
    let Some(lab) = Usage::new().await else { return };
    let id = lab.draft(usage("Usage", 60, &["claude", "codex"])).await;
    schedule::trial(&lab.ws, &id, 1, None).await.unwrap();
    lab.pass(false).await;
    lab.enable(&id).await.unwrap();
    let policy = json!({"enabled": true, "candidates": [
        {"enabled": true, "harness": "claude", "credential": {"kind": "pool"}, "conditions": []},
        {"enabled": true, "harness": "codex", "credential": {"kind": "codexHome"}, "conditions": [{"kind": "quota"}]}]});
    lab.ws.store.save_routing_policy(0, policy).unwrap().unwrap();
    lab.sign_in("work", OTHER_EMAIL);
    let (before, limits) = (lab.counts(), lab.limit_reads());
    lab.pass(true).await;
    assert_eq!(lab.since(&before), counts(1, &[("login", 1), ("work", 1)], [0, 0, 0]), "once, for the policy and the widget");
    assert_eq!(more(&lab.limit_reads(), &limits), homes(&[("login", 1), ("work", 1)]), "the policy reads every login's quota");
    assert_eq!(lab.tick(Utc::now()).await[0].reason.as_deref(), Some("account_changed"));
}

/// Task comment 15742 ②: claude-swap lists every account in one command. Read
/// for a usage widget alone, the usage of only the accounts granted is kept,
/// and the list pages and the policy read stays as they read it, never a
/// part of it standing for the whole. A page, or the policy, still reads the
/// whole list, and a widget then reads nothing more.
#[tokio::test(flavor = "multi_thread")]
async fn a_widget_alone_keeps_only_the_claude_accounts_it_was_granted() {
    let Some(lab) = Usage::new().await else { return };
    let id = lab.draft(usage("Claude", 5, &["claude"])).await;
    schedule::trial(&lab.ws, &id, 1, None).await.unwrap();
    lab.pass(false).await;
    lab.enable(&id).await.unwrap();
    let listed = |lab: &Usage| lab.kept().into_iter().find(|(source, _, _)| source == "cswap").map(|(_, reading, at)| (reading, at));
    let whole = listed(&lab).unwrap();

    let mut three = two_accounts();
    three.push(account(3, "third@example.com", None, Some(50.0)));
    lab.accounts(&three);
    let third = routing_accounts::fingerprint("third@example.com", None);
    assert_eq!(lab.pass(true).await.cswap, 1);
    for (source, reading, _) in lab.kept() {
        assert!(!reading.to_string().contains(&third), "{source} keeps an account not granted: {reading}");
    }
    assert_eq!(listed(&lab), Some(whole), "the list pages and the policy read is as they read it");
    assert_eq!(lab.tick(Utc::now()).await[0].status, RunStatus::Ok);
    let snapshot = lab.snapshot(&id).await.unwrap();
    assert_eq!(labels(&snapshot), ["Claude #1", "Claude #2"]);

    // A page reads the whole list, a widget nothing more; the third account is there for the page.
    lab.ws.routing_quotas.asked(Wanted { cswap: true, ..Wanted::default() });
    assert_eq!(lab.pass(true).await.cswap, 1);
    assert!(listed(&lab).unwrap().0.to_string().contains(&third));
}

/// Task comment 15742 ②: how the user sees an account added to a scope. The
/// widget shows only what it was granted; the user's trial reads its scopes
/// whole, as a page does, and lists every account there now, and enabling
/// it again grants them.
#[tokio::test(flavor = "multi_thread")]
async fn an_account_added_shows_in_the_trial_and_is_granted_by_enabling_again() {
    let Some(lab) = Usage::new().await else { return };
    let id = lab.draft(usage("Usage", 5, &["claude", "codex"])).await;
    schedule::trial(&lab.ws, &id, 1, None).await.unwrap();
    lab.pass(false).await;
    lab.enable(&id).await.unwrap();
    let mut three = two_accounts();
    three.push(account(3, "third@example.com", None, Some(50.0)));
    lab.accounts(&three);
    lab.home("other", OTHER_EMAIL);
    lab.save_homes(&["work", "other"]);
    lab.pass(true).await;
    // Readings older than the reader keeps them fresh: what a trial finds a while later.
    let old = (Utc::now() - Span::minutes(11)).to_rfc3339();
    lab.sql("UPDATE routing_quotas SET observed_at=?1", vec![old]).await;
    let tried = schedule::trial(&lab.ws, &id, 1, None).await.unwrap();
    assert!(tried.reading, "the trial reads its scopes whole: {tried:?}");
    lab.pass(false).await;
    let tried = schedule::trial(&lab.ws, &id, 1, None).await.unwrap();
    let offered: Vec<String> = tried.answer.unwrap()["accounts"].as_array().unwrap().iter().map(|a| a["label"].as_str().unwrap().to_owned()).collect();
    assert_eq!(offered, ["Claude #1", "Claude #2", "Claude #3", "Codex", "Home work", "Home other"]);
    lab.enable(&id).await.unwrap();
    assert_eq!(lab.tick(Utc::now()).await[0].status, RunStatus::Ok);
    assert_eq!(labels(&lab.snapshot(&id).await.unwrap()), ["Claude #1", "Claude #2", "Claude #3", "Codex", "Home work", "Home other"]);
}

/// YN-296 PR3 (lead comment 15759): an Agent's usage draft asks the reader
/// for nothing and runs nothing, and what widget_get answers of the user's
/// usage widget names none of its accounts, folders, keys or readings.
#[tokio::test(flavor = "multi_thread")]
async fn an_agents_usage_draft_reads_nothing_and_widget_get_names_no_account() {
    let Some(lab) = Usage::new().await else { return };
    let (agent, show) = (Some("agent-usage-a"), ["claude", "codex", "deepseek"]);
    let drafted = lab.ws.collaboration_call(agent, "widget_draft", json!({"requestId":"u1","spec":usage("Usage", 5, &show)}))
        .await.unwrap();
    assert_eq!(drafted["needs"], json!({"hosts":[],"secretSlots":[],"requestsPerDay":288,"shows":show}));
    assert_eq!(lab.pass(true).await, Counts::default(), "a draft asks the reader for nothing");
    assert!(lab.tick(Utc::now()).await.is_empty(), "and runs nothing");
    let standing = lab.ws.stored(|store| super::standing(&*store.db.read()?)).await.unwrap();
    assert!(standing.cswap.is_empty() && standing.codex.is_empty() && standing.balances.is_empty(), "{standing:?}");
    // The user's own usage widget, tried, enabled and read.
    let id = lab.draft(usage("Mine", 5, &show)).await;
    schedule::trial(&lab.ws, &id, 1, None).await.unwrap();
    lab.pass(false).await;
    let grant = lab.enable(&id).await.unwrap();
    assert_eq!(lab.tick(Utc::now()).await[0].status, RunStatus::Ok);
    let mut answers = vec![drafted.clone()];
    for input in [json!({}), json!({"widgetId": id}), json!({"widgetId": id, "version": 1}),
        json!({"widgetId": drafted["widgetId"], "version": 1})] {
        answers.push(lab.ws.collaboration_call(agent, "widget_get", input).await.unwrap());
    }
    assert_eq!((answers[2]["widget"]["state"].clone(), answers[2]["widget"]["kind"].clone()), (json!("active"), json!("quota")));
    assert!(answers[3]["version"]["specHidden"].is_string() && answers[4]["version"]["spec"].is_object(), "{answers:?}");
    let root = lab.root().display().to_string();
    let accounts: Vec<&str> = grant.account.split(',').filter_map(|part| part.split_once(':').map(|(_, account)| account)).collect();
    assert_eq!(accounts.len(), 6, "{}", grant.account);
    for answer in answers.iter().map(Value::to_string) {
        for absent in ["example.com", KEY_A, KEY_B, OP_REFERENCE, "ds-a", "ds-b", "ds-op", root.as_str(), "Home work", "Claude #"]
            .into_iter().chain(accounts.iter().copied()) {
            assert!(!answer.contains(absent), "{absent} is not in {answer}");
        }
    }
}
