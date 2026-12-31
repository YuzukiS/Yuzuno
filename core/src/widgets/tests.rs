//! YN-296 slice 1a: the widget tables, their writes, and the backup copy.
//! Every value here is synthetic; nothing reads the network.
use super::store::{self, Authorization, Outcome, Paused, RunStatus, State, Trigger};
use crate::{store::Store, workspace_backup};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

const DATABASE: &str = "workspace.sqlite";
const TABLES: [&str; 9] = ["widget_choices", "widget_draft_requests", "widget_grants", "widget_history", "widget_progress",
    "widget_runs", "widget_snapshots", "widget_versions", "widgets"];
/// A synthetic key, as slice 1b keeps one in the Workspace's secrets folder.
const CANARY: &str = "sk-test-CANARY-5f1c0d9e7b2a4c8e";

fn weather(title: &str) -> Value {
    json!({"spec":1,"title":title,"intervalMinutes":30,"size":"small",
        "source":{"type":"http","url":"https://weather.example.test/v1/now?lat=1.5&lon=2.5",
            "headers":{"accept":"application/json"},"secretHeaders":{}},
        "display":{"metrics":[{"label":"Now","path":"/current/temp","unit":"°C","decimals":1}]}})
}

fn price() -> Value {
    json!({"spec":1,"title":"Synthetic price","intervalMinutes":15,"size":"wide",
        "source":{"type":"http","url":"https://prices.example.test/v3/simple?ids=coin",
            "headers":{"accept":"application/json"},"secretHeaders":{"x-api-key":"prices-demo"}},
        "display":{"metrics":[{"label":"Coin","path":"/coin/usd","unit":"USD"}],"history":{"path":"/coin/usd","label":"Coin"}}})
}

fn hosts(host: &str) -> Vec<String> {
    vec![host.into()]
}

/// The user enables `version` of a widget as Home would, with its digest.
fn enable(db: &Connection, id: &str, version: i64, account: &str) -> store::Grant {
    let hash = store::version(db, id, version).unwrap().unwrap().hash;
    store::enable(db, id, &Authorization { version, hash: &hash, targets: &hosts("weather.example.test"), account }).unwrap()
}

/// Resumes as the user does when nothing changed since the widget was
/// enabled: the authorization is its grant as it stands.
fn resume(db: &Connection, id: &str) -> anyhow::Result<bool> {
    match store::widget(db, id).unwrap().unwrap().grant {
        Some(g) => store::resume(db, id, &Authorization { version: g.version, hash: &g.hash, targets: &g.targets, account: &g.account }),
        None => store::resume(db, id, &Authorization { version: 1, hash: "", targets: &[], account: "" }),
    }
}

fn good(value: f64) -> Outcome {
    Outcome::Ok { observed_at: crate::model::now(), body: json!({"root":"m","elements":{"m":{"type":"Metrics",
        "props":{"items":[{"label":"Now","value":value}]}}}}), point: Some(value) }
}

fn open(data: &Path) -> Store {
    fs::create_dir_all(data).unwrap();
    Store::open(&data.join(DATABASE)).unwrap()
}

/// Every table and index, as its schema and its rows; the widget tables
/// apart when `widgets` is false.
pub(super) fn dump(db: &Connection, widgets: bool) -> BTreeMap<String, (Option<String>, Vec<String>)> {
    let mut query = db.prepare("SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").unwrap();
    let objects: Vec<(String, String, Option<String>)> =
        query.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap().map(Result::unwrap).collect();
    let mut out = BTreeMap::new();
    for (kind, name, sql) in objects {
        if !widgets && name.starts_with("widget") {
            continue;
        }
        let mut rows = Vec::new();
        if kind == "table" {
            let mut query = db.prepare(&format!("SELECT * FROM \"{name}\"")).unwrap();
            let columns = query.column_count();
            let mut found = query.query([]).unwrap();
            while let Some(row) = found.next().unwrap() {
                rows.push((0..columns).map(|i| format!("{:?}", row.get_ref(i).unwrap())).collect::<Vec<_>>().join("|"));
            }
            rows.sort();
        }
        out.insert(name, (sql, rows));
    }
    out
}

fn columns(db: &Connection, table: &str) -> Vec<String> {
    let mut query = db.prepare(&format!("SELECT name FROM pragma_table_info('{table}') ORDER BY cid")).unwrap();
    query.query_map([], |row| row.get(0)).unwrap().map(Result::unwrap).collect()
}

fn count(db: &Connection, table: &str) -> i64 {
    db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row.get(0)).unwrap()
}

/// A Workspace no Core uses, with something in the tables other modules
/// keep, a Brief card refresh among them.
fn workspace_with_other_data(data: &Path) {
    let store = open(data);
    store.db.write().unwrap().execute_batch(
        "INSERT INTO collaboration_tasks(id,version,data) VALUES('task',1,'{}');
         INSERT INTO workspace_meta(key,value) VALUES('synthetic.setting','kept');
         INSERT INTO project_brief_refreshes(project_id,identity,key,cadence,zone,instruction,enabled,version,failures,created_at,created_by,updated_at)
         VALUES('p',1,'digest/news','{\"every\":\"day\",\"at\":\"08:00\"}','UTC','Synthetic.',1,1,0,'2026-12-22T09:00:00Z','a','2026-12-22T09:00:00Z');",
    ).unwrap();
}

#[test]
fn a_new_workspace_has_the_widget_tables_and_another_start_changes_nothing() {
    let root = tempfile::tempdir().unwrap();
    let data = root.path().join("ws");
    let (schema, widget) = {
        let store = open(&data);
        let db = store.db.write().unwrap();
        for table in TABLES {
            assert_eq!(count(&db, table), 0, "{table} starts empty");
        }
        let (id, _) = store::create(&db, "agent-a", &weather("Weather")).unwrap();
        enable(&db, &id, 1, "");
        let run = store::start_run(&db, &id, "2026-12-22T10:00:00Z", Trigger::Schedule, 0).unwrap().unwrap();
        assert_eq!(store::finish_run(&db, &run.id, good(6.4), 288).unwrap(), RunStatus::Ok);
        (dump(&db, true), store::widget(&db, &id).unwrap().unwrap())
    };
    // Started again twice: the same tables, indexes and rows, nothing added.
    for _ in 0..2 {
        let store = open(&data);
        let db = store.db.read().unwrap();
        let again = dump(&db, true);
        for table in TABLES {
            assert_eq!(again[table], schema[table], "{table}");
        }
        assert_eq!(store::widget(&db, &widget.id).unwrap().unwrap(), widget);
        assert_eq!(store::snapshot(&db, &widget.id).unwrap().unwrap().body["elements"]["m"]["props"]["items"][0]["value"], 6.4);
    }
}

#[test]
fn a_workspace_made_before_widgets_gains_them_and_nothing_else_changes() {
    let root = tempfile::tempdir().unwrap();
    let data = root.path().join("ws");
    workspace_with_other_data(&data);
    // As an earlier Core left it: no widget table.
    let db = Connection::open(data.join(DATABASE)).unwrap();
    for table in TABLES {
        db.execute_batch(&format!("DROP TABLE {table}")).unwrap();
    }
    let before = dump(&db, false);
    assert!(before.keys().all(|name| !name.starts_with("widget")));
    super::migrate(&db).unwrap();
    assert_eq!(super::interrupt_unfinished(&db).unwrap(), 0);
    assert_eq!(dump(&db, false), before, "every other table, index and row is as it was");
    for table in TABLES {
        assert_eq!(count(&db, table), 0, "{table} made");
    }
    // Twice is the same as once.
    let made = dump(&db, true);
    super::migrate(&db).unwrap();
    assert_eq!(dump(&db, true), made);
    drop(db);
    // Core starts on it as on any Workspace.
    let store = open(&data);
    let db = store.db.read().unwrap();
    assert_eq!(db.query_row("SELECT value FROM workspace_meta WHERE key='synthetic.setting'", [], |r| r.get::<_, String>(0)).unwrap(), "kept");
    assert_eq!(count(&db, "project_brief_refreshes"), 1);
}

#[test]
fn reading_and_writing_widgets_touches_no_other_table() {
    let root = tempfile::tempdir().unwrap();
    let data = root.path().join("ws");
    workspace_with_other_data(&data);
    let store = open(&data);
    let db = store.db.write().unwrap();
    let before = dump(&db, false);
    let (id, _) = store::create(&db, "agent-a", &weather("Weather")).unwrap();
    store::add_version(&db, &id, "agent-a", &weather("Weather, renamed")).unwrap();
    enable(&db, &id, 2, "");
    let run = store::start_run(&db, &id, "2026-12-22T10:00:00Z", Trigger::Schedule, 0).unwrap().unwrap();
    store::finish_run(&db, &run.id, good(1.0), 288).unwrap();
    let run = store::start_run(&db, &id, "2026-12-22T10:30:00Z", Trigger::Schedule, 0).unwrap().unwrap();
    store::finish_run(&db, &run.id, Outcome::Failed { reason: "http_500".into() }, 288).unwrap();
    store::pause(&db, &id, Paused::Agent, Some("agent-a")).unwrap();
    resume(&db, &id).unwrap();
    store::list(&db).unwrap();
    store::delete(&db, &id).unwrap();
    // No journal, message, Agent, Brief version or unread: the same rows everywhere else.
    assert_eq!(dump(&db, false), before);
}

#[test]
fn a_definition_has_one_digest_whatever_its_key_order_and_any_change_is_a_new_draft() {
    let a: Value = serde_json::from_str(r#"{"spec":1,"title":"T","display":{"metrics":[{"path":"/a","label":"A"}]},"size":"small"}"#).unwrap();
    let b: Value = serde_json::from_str(r#"{"size":"small","display":{"metrics":[{"label":"A","path":"/a"}]},"title":"T","spec":1}"#).unwrap();
    assert_eq!(store::canonical(&a), r#"{"display":{"metrics":[{"label":"A","path":"/a"}]},"size":"small","spec":1,"title":"T"}"#);
    assert_eq!(store::digest(&a), store::digest(&b));
    let mut c = a.clone();
    c["display"]["metrics"][0]["label"] = json!("B");
    assert_ne!(store::digest(&a), store::digest(&c));

    let root = tempfile::tempdir().unwrap();
    let store_ = open(&root.path().join("ws"));
    let db = store_.db.write().unwrap();
    let (id, first) = store::create(&db, "agent-a", &a).unwrap();
    assert_eq!((first.version, first.hash.len()), (1, 64));
    assert_eq!(store::add_version(&db, &id, "agent-a", &b).unwrap(), first, "the same definition is the same version");
    let second = store::add_version(&db, &id, "agent-a", &c).unwrap();
    assert_eq!(second.version, 2);
    let w = store::widget(&db, &id).unwrap().unwrap();
    assert_eq!((w.state, w.grant.as_ref(), w.latest_version), (State::Draft, None, 2), "versions stay drafts until the user enables one");
    // Enabling with a digest other than the version's is refused and changes nothing.
    let refused = store::enable(&db, &id, &Authorization { version: 2, hash: &first.hash, targets: &[], account: "" }).unwrap_err();
    assert!(refused.to_string().starts_with("hash_mismatch:"), "{refused}");
    assert_eq!(store::widget(&db, &id).unwrap().unwrap(), w);
    assert!(store::create(&db, "agent-a", &json!([1])).unwrap_err().to_string().starts_with("invalid_input:"));
}

#[test]
fn a_draft_is_never_active_and_resuming_keeps_the_version_the_user_enabled() {
    let root = tempfile::tempdir().unwrap();
    let store_ = open(&root.path().join("ws"));
    let db = store_.db.write().unwrap();
    let (id, _) = store::create(&db, "agent-a", &weather("Weather")).unwrap();
    for refused in [resume(&db, &id).unwrap_err(), store::pause(&db, &id, Paused::User, None).unwrap_err()] {
        assert!(refused.to_string().starts_with("not_enabled:"), "{refused}");
    }
    assert!(store::start_run(&db, &id, "2026-12-22T10:00:00Z", Trigger::Manual, 0).unwrap().is_none(), "a draft never runs");
    // Not even by writing the row: a draft has no grant, and an enabled widget always has one.
    for sql in ["UPDATE widgets SET state='active'", "UPDATE widgets SET state='paused',paused_reason='restored'"] {
        let error = db.execute(sql, []).unwrap_err().to_string();
        assert!(error.contains("CHECK constraint failed"), "{sql}: {error}");
    }
    let grant = enable(&db, &id, 1, "");
    store::add_version(&db, &id, "agent-a", &weather("Weather, changed by an Agent")).unwrap();
    assert!(store::pause(&db, &id, Paused::Agent, Some("agent-a")).unwrap());
    assert!(!store::pause(&db, &id, Paused::Auth, None).unwrap(), "paused already: the first reason stays");
    let w = store::widget(&db, &id).unwrap().unwrap();
    assert_eq!((w.state, w.paused, w.paused_by.as_deref(), w.next_due), (State::Paused, Some(Paused::Agent), Some("agent-a"), None));
    assert!(resume(&db, &id).unwrap());
    let w = store::widget(&db, &id).unwrap().unwrap();
    assert_eq!((w.state, w.grant.as_ref(), w.latest_version), (State::Active, Some(&grant), 2), "version 1 runs; version 2 is a draft");
    assert!(w.next_due.is_some());
    assert!(!resume(&db, &id).unwrap());
}

#[test]
fn reads_under_one_version_or_account_never_show_under_another() {
    let root = tempfile::tempdir().unwrap();
    let store_ = open(&root.path().join("ws"));
    let db = store_.db.write().unwrap();
    let (id, _) = store::create(&db, "agent-a", &price()).unwrap();
    let first = enable(&db, &id, 1, "prices-demo@1");
    let run = store::start_run(&db, &id, "2026-12-22T10:00:00Z", Trigger::Schedule, 0).unwrap().unwrap();
    assert_eq!(run.grant_id, first.id);
    assert_eq!(store::finish_run(&db, &run.id, good(100.0), 288).unwrap(), RunStatus::Ok);
    assert_eq!(store::history(&db, &id).unwrap().len(), 1);

    // A new draft changes nothing that runs.
    let mut changed = price();
    changed["source"]["url"] = json!("https://prices.example.test/v3/simple?ids=other");
    store::add_version(&db, &id, "agent-a", &changed).unwrap();
    assert_eq!(store::snapshot(&db, &id).unwrap().unwrap().run_id, run.id);

    // Enabling version 2 cancels the run going under version 1; its late result is not written.
    let late = store::start_run(&db, &id, "2026-12-22T10:15:00Z", Trigger::Schedule, 0).unwrap().unwrap();
    let second = enable(&db, &id, 2, "prices-demo@1");
    assert_ne!(second.id, first.id);
    assert_eq!(store::finish_run(&db, &late.id, good(999.0), 288).unwrap(), RunStatus::Cancelled);
    assert_eq!(store::run(&db, &late.id).unwrap().unwrap().reason.as_deref(), Some(store::SUPERSEDED));
    assert!(store::snapshot(&db, &id).unwrap().is_none(), "version 1's read is not shown under version 2");
    assert!(store::history(&db, &id).unwrap().is_empty());
    let run = store::start_run(&db, &id, "2026-12-22T10:15:00Z", Trigger::Schedule, 0).unwrap().unwrap();
    assert_eq!(store::finish_run(&db, &run.id, good(200.0), 288).unwrap(), RunStatus::Ok, "the new grant's slot is its own");

    // The same version under another key version is another grant too.
    let third = enable(&db, &id, 2, "prices-demo@2");
    assert_eq!(third.version, second.version);
    assert!(store::snapshot(&db, &id).unwrap().is_none() && store::history(&db, &id).unwrap().is_empty());

    // A run from before a pause and resume is not written after them.
    let before = store::start_run(&db, &id, "2026-12-22T10:30:00Z", Trigger::Schedule, 0).unwrap().unwrap();
    store::pause(&db, &id, Paused::User, None).unwrap();
    resume(&db, &id).unwrap();
    assert_eq!(store::finish_run(&db, &before.id, good(1.0), 288).unwrap(), RunStatus::Cancelled);
    // Nor one whose epoch has passed though its row was still running.
    let stale = store::start_run(&db, &id, "2026-12-22T10:45:00Z", Trigger::Schedule, 0).unwrap().unwrap();
    db.execute("UPDATE widgets SET epoch=epoch+1 WHERE id=?1", [&id]).unwrap();
    assert_eq!(store::finish_run(&db, &stale.id, good(1.0), 288).unwrap(), RunStatus::Discarded);
    assert!(store::snapshot(&db, &id).unwrap().is_none());
    let w = store::widget(&db, &id).unwrap().unwrap();
    assert_eq!(w.grant.unwrap(), third);
}

#[test]
fn a_slot_succeeds_once_and_a_run_cut_off_by_a_restart_is_interrupted() {
    let root = tempfile::tempdir().unwrap();
    let data = root.path().join("ws");
    let (id, cut) = {
        let store_ = open(&data);
        let db = store_.db.write().unwrap();
        let (id, _) = store::create(&db, "user", &weather("Weather")).unwrap();
        let grant = enable(&db, &id, 1, "");
        let slot = "2026-12-22T10:00:00Z";
        let run = store::start_run(&db, &id, slot, Trigger::Schedule, 0).unwrap().unwrap();
        assert!(store::start_run(&db, &id, slot, Trigger::Manual, 0).unwrap().is_none(), "one run at a time");
        assert_eq!(store::finish_run(&db, &run.id, good(1.0), 288).unwrap(), RunStatus::Ok);
        assert_eq!(store::finish_run(&db, &run.id, good(2.0), 288).unwrap(), RunStatus::Ok, "an ended run stays as it ended");
        let again = store::start_run(&db, &id, slot, Trigger::Catchup, 3).unwrap().unwrap();
        assert_eq!(store::finish_run(&db, &again.id, good(2.0), 288).unwrap(), RunStatus::Discarded);
        assert_eq!(store::run(&db, &again.id).unwrap().unwrap().reason.as_deref(), Some(store::SLOT_DONE));
        assert_eq!(store::history(&db, &id).unwrap().iter().map(|p| p.value).collect::<Vec<_>>(), [1.0]);
        // The table refuses a second success for the slot whoever writes it.
        let error = db.execute(
            "INSERT INTO widget_runs(id,widget_id,grant_id,epoch,slot,trigger,status,started_at,finished_at)
             VALUES('r-x',?1,?2,1,?3,'schedule','ok','t','t')", rusqlite::params![id, grant.id, slot]).unwrap_err();
        assert!(error.to_string().contains("UNIQUE constraint failed"), "{error}");
        // A failure counts, a success clears it.
        let failed = store::start_run(&db, &id, "2026-12-22T10:30:00Z", Trigger::Schedule, 0).unwrap().unwrap();
        assert_eq!(store::finish_run(&db, &failed.id, Outcome::Failed { reason: "timeout".into() }, 288).unwrap(), RunStatus::Failed);
        let w = store::widget(&db, &id).unwrap().unwrap();
        assert_eq!((w.failures, w.last_error.as_deref()), (1, Some("timeout")));
        assert_eq!(store::snapshot(&db, &id).unwrap().unwrap().run_id, run.id, "a failure keeps the last good read");
        // One the scheduler cancels itself keeps the last good read and counts no failure.
        let cancelled = store::start_run(&db, &id, "2026-12-22T10:45:00Z", Trigger::Schedule, 0).unwrap().unwrap();
        let outcome = Outcome::Cancelled { reason: "core_stopping".into() };
        assert_eq!(store::finish_run(&db, &cancelled.id, outcome, 288).unwrap(), RunStatus::Cancelled);
        assert_eq!(store::widget(&db, &id).unwrap().unwrap().failures, 1);
        assert_eq!(store::snapshot(&db, &id).unwrap().unwrap().run_id, run.id);
        // Core stops while this one runs.
        let cut = store::start_run(&db, &id, "2026-12-22T11:00:00Z", Trigger::Schedule, 0).unwrap().unwrap();
        (id, cut)
    };
    let store_ = open(&data);
    let db = store_.db.write().unwrap();
    let r = store::run(&db, &cut.id).unwrap().unwrap();
    assert_eq!((r.status, r.reason.as_deref()), (RunStatus::Interrupted, Some(store::CORE_STOPPED)));
    assert!(r.finished_at.is_some());
    assert_eq!(store::finish_run(&db, &cut.id, good(3.0), 288).unwrap(), RunStatus::Interrupted, "its result can no longer come");
    let next = store::start_run(&db, &id, "2026-12-22T11:00:00Z", Trigger::Catchup, 1).unwrap().unwrap();
    assert_eq!(store::finish_run(&db, &next.id, good(3.0), 288).unwrap(), RunStatus::Ok, "the slot is made up once");
    assert_eq!(store::widget(&db, &id).unwrap().unwrap().failures, 0);
}

#[test]
fn runs_and_history_keep_only_the_newest() {
    let root = tempfile::tempdir().unwrap();
    let store_ = open(&root.path().join("ws"));
    let db = store_.db.write().unwrap();
    let (id, _) = store::create(&db, "user", &price()).unwrap();
    enable(&db, &id, 1, "prices-demo@1");
    for i in 0..(store::RUNS_KEPT + 5) {
        let run = store::start_run(&db, &id, &format!("slot-{i:04}"), Trigger::Schedule, 0).unwrap().unwrap();
        let outcome = Outcome::Ok { observed_at: format!("2026-12-22T10:{:02}:{:02}Z", i / 60, i % 60), body: json!({}), point: Some(i as f64) };
        store::finish_run(&db, &run.id, outcome, 3).unwrap();
    }
    assert_eq!(store::runs(&db, &id).unwrap().len() as i64, store::RUNS_KEPT);
    let kept: Vec<f64> = store::history(&db, &id).unwrap().iter().map(|p| p.value).collect();
    let n = (store::RUNS_KEPT + 5) as f64;
    assert_eq!(kept, [n - 3.0, n - 2.0, n - 1.0]);
}

#[test]
fn deleting_a_widget_removes_everything_kept_of_it_and_nothing_of_another() {
    let root = tempfile::tempdir().unwrap();
    let store_ = open(&root.path().join("ws"));
    let db = store_.db.write().unwrap();
    let (gone, _) = store::create(&db, "user", &price()).unwrap();
    let (kept, _) = store::create(&db, "user", &weather("Weather")).unwrap();
    for id in [&gone, &kept] {
        enable(&db, id, 1, "");
        let run = store::start_run(&db, id, "2026-12-22T10:00:00Z", Trigger::Schedule, 0).unwrap().unwrap();
        store::finish_run(&db, &run.id, good(1.0), 288).unwrap();
        enable(&db, id, 1, "");
        store::start_run(&db, id, "2026-12-22T10:30:00Z", Trigger::Schedule, 0).unwrap().unwrap();
    }
    let version_alone = db.execute("DELETE FROM widget_versions WHERE widget_id=?1", [&kept]).unwrap_err();
    assert!(version_alone.to_string().contains("FOREIGN KEY constraint failed"), "the version a grant names stays: {version_alone}");
    assert!(store::delete(&db, &gone).unwrap());
    assert!(!store::delete(&db, &gone).unwrap());
    for (table, column) in [("widgets", "id"), ("widget_versions", "widget_id"), ("widget_grants", "widget_id"), ("widget_runs", "widget_id")] {
        let left: i64 = db.query_row(&format!("SELECT COUNT(*) FROM {table} WHERE {column}=?1"), [&gone], |r| r.get(0)).unwrap();
        assert_eq!(left, 0, "{table}");
    }
    assert_eq!(count(&db, "widget_grants"), 2, "the other widget's two grants");
    assert_eq!(count(&db, "widget_snapshots") + count(&db, "widget_history"), 0, "a new grant has read nothing yet");
    assert_eq!(store::runs(&db, &kept).unwrap().len(), 2);
    let problems: i64 = db.query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| r.get(0)).unwrap();
    assert_eq!(problems, 0);
}

/// A Workspace with a draft, an enabled widget running with a newer draft,
/// and one the user paused.
fn widgets_of_each_kind(db: &Connection) -> (String, String, String, String) {
    let (draft, _) = store::create(db, "agent-a", &weather("Draft")).unwrap();
    let (on, _) = store::create(db, "agent-a", &price()).unwrap();
    enable(db, &on, 1, "prices-demo@1");
    let run = store::start_run(db, &on, "2026-12-22T10:00:00Z", Trigger::Schedule, 0).unwrap().unwrap();
    store::finish_run(db, &run.id, good(100.0), 288).unwrap();
    store::add_version(db, &on, "agent-a", &weather("Changed by an Agent")).unwrap();
    let going = store::start_run(db, &on, "2026-12-22T10:15:00Z", Trigger::Schedule, 0).unwrap().unwrap();
    let (paused, _) = store::create(db, "user", &weather("Paused")).unwrap();
    enable(db, &paused, 1, "");
    store::pause(db, &paused, Paused::User, None).unwrap();
    (draft, on, paused, going.id)
}

fn files_under(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            files_under(&path, out);
        } else {
            out.push(path);
        }
    }
}

#[test]
fn a_backup_holds_every_enabled_widget_paused_drafts_as_drafts_and_no_key() {
    let root = tempfile::tempdir().unwrap();
    let data = root.path().join("source");
    workspace_with_other_data(&data);
    let store_ = std::sync::Arc::new(open(&data));
    let (draft, on, paused, going) = widgets_of_each_kind(&store_.db.write().unwrap());
    // The widget key file, in the secrets folder no backup copies.
    super::secrets::Keys::of(&data).put("prices-demo", "prices.example.test", crate::routing_keys::Secret::new(CANARY.into())).unwrap();
    assert!(data.join(crate::routing_keys::DIR).join(super::secrets::FILE).is_file());

    // A running Core backs up: only the copy changes.
    let out = root.path().join("backup");
    let widget_rows = |db: &Connection| -> Vec<_> { dump(db, true).into_iter().filter(|(name, _)| name.starts_with("widget")).collect() };
    let before = widget_rows(&store_.db.read().unwrap());
    workspace_backup::running(&data, &store_, &out, &workspace_backup::Control::default()).unwrap();
    assert_eq!(widget_rows(&store_.db.read().unwrap()), before, "the Workspace backed up is not touched");
    let source = store_.db.read().unwrap();
    assert_eq!(store::widget(&source, &on).unwrap().unwrap().state, State::Active);
    assert_eq!(store::run(&source, &going).unwrap().unwrap().status, RunStatus::Running);
    drop(source);

    let manifest = workspace_backup::verify(&out).unwrap();
    assert!(manifest.excluded.iter().any(|e| e.path == crate::routing_keys::DIR && e.reason.contains("Home widget keys")),
        "{:?}", manifest.excluded);
    let mut files = Vec::new();
    files_under(&out, &mut files);
    for file in &files {
        let bytes = fs::read(file).unwrap();
        assert!(!bytes.windows(CANARY.len()).any(|w| w == CANARY.as_bytes()), "{} holds the key", file.display());
    }

    let target = root.path().join("restored");
    let restored = workspace_backup::restore(&out, &target).unwrap();
    assert!(restored.notes.iter().any(|n| n.contains("Home widgets that were on are paused")), "{:?}", restored.notes);
    assert!(restored.notes.iter().any(|n| n.contains("refresh themselves are paused")), "the Brief's note stays");
    assert!(!target.join(crate::routing_keys::DIR).exists());
    let copy = open(&target);
    let db = copy.db.write().unwrap();
    let d = store::widget(&db, &draft).unwrap().unwrap();
    assert_eq!((d.state, d.grant, d.paused), (State::Draft, None, None), "a draft stays a draft");
    for id in [&on, &paused] {
        let w = store::widget(&db, id).unwrap().unwrap();
        assert_eq!((w.state, w.paused, w.next_due), (State::Paused, Some(Paused::Restored), None), "{id}");
        assert!(store::start_run(&db, id, "2026-12-22T11:00:00Z", Trigger::Schedule, 0).unwrap().is_none());
    }
    let r = store::run(&db, &going).unwrap().unwrap();
    assert_eq!((r.status, r.reason.as_deref()), (RunStatus::Interrupted, Some(store::BACKUP)));
    assert_eq!(store::finish_run(&db, &going, good(1.0), 288).unwrap(), RunStatus::Interrupted);
    assert_eq!(store::snapshot(&db, &on).unwrap().unwrap().body["elements"]["m"]["props"]["items"][0]["value"], 100.0,
        "the last good read is kept");
    // The restored Workspace has no key: a widget that sends one is not
    // resumed (slice 1b checks its read first); one that sends none is.
    let keys = super::secrets::Keys::of(&target);
    let refused = super::authorize::resume(&db, &keys, &on).unwrap_err();
    assert!(refused.to_string().starts_with("secret_missing:"), "{refused}");
    assert_eq!(store::widget(&db, &on).unwrap().unwrap().state, State::Paused);
    assert!(super::authorize::resume(&db, &keys, &paused).unwrap());
    // Nothing in the restored Workspace turns a draft on.
    assert!(resume(&db, &draft).unwrap_err().to_string().starts_with("not_enabled:"));
    assert!(resume(&db, &on).unwrap());
    let w = store::widget(&db, &on).unwrap().unwrap();
    assert_eq!((w.state, w.grant.unwrap().version, w.latest_version), (State::Active, 1, 2), "the enabled version, not the draft");
    // The Brief's own refresh is paused there as before.
    let enabled: i64 = db.query_row("SELECT enabled FROM project_brief_refreshes", [], |r| r.get(0)).unwrap();
    assert_eq!(enabled, 0);
}

/// A Workspace of a Core before the Agent's draft tool (PR3) gains its
/// table, and keeps its widgets as they were.
#[test]
fn a_workspace_from_before_the_draft_tool_gains_its_table_and_keeps_its_widgets() {
    let root = tempfile::tempdir().unwrap();
    let store_ = open(&root.path().join("ws"));
    let db = store_.db.write().unwrap();
    let (id, first) = store::create(&db, "user", &weather("Weather")).unwrap();
    db.execute_batch("DROP TABLE widget_draft_requests").unwrap();
    super::migrate(&db).unwrap();
    assert_eq!(count(&db, "widget_draft_requests"), 0);
    assert_eq!(store::version(&db, &id, 1).unwrap(), Some(first));
    assert_eq!(store::widget(&db, &id).unwrap().unwrap().state, State::Draft);
}

#[test]
fn a_backup_from_before_widgets_restores_and_gains_the_tables() {
    let root = tempfile::tempdir().unwrap();
    let data = root.path().join("source");
    workspace_with_other_data(&data);
    {
        // As an earlier Core kept it.
        let db = Connection::open(data.join(DATABASE)).unwrap();
        for table in TABLES {
            db.execute_batch(&format!("DROP TABLE {table}")).unwrap();
        }
    }
    let out = root.path().join("backup");
    let manifest = workspace_backup::backup(&data, &out).unwrap();
    assert!(manifest.database.tables.keys().all(|name| !name.starts_with("widget")));
    let restored = workspace_backup::restore(&out, &root.path().join("restored")).unwrap();
    assert!(!restored.notes.iter().any(|n| n.contains("Home widgets")), "no widget, no note");
    let copy = open(&root.path().join("restored"));
    let db = copy.db.read().unwrap();
    for table in TABLES {
        assert_eq!(count(&db, table), 0, "{table}");
    }
    assert_eq!(count(&db, "collaboration_tasks"), 1);
    // A database made before widgets has none to pause.
    assert_eq!(super::pause_for_backup(&Connection::open_in_memory().unwrap()).unwrap(), 0);
}

#[test]
fn a_backup_of_drafts_only_says_nothing_of_paused_widgets() {
    let root = tempfile::tempdir().unwrap();
    let data = root.path().join("source");
    workspace_with_other_data(&data);
    {
        let store_ = open(&data);
        let db = store_.db.write().unwrap();
        store::create(&db, "agent-a", &weather("Draft")).unwrap();
        store::create(&db, "agent-a", &price()).unwrap();
    }
    let out = root.path().join("backup");
    workspace_backup::backup(&data, &out).unwrap();
    let target = root.path().join("restored");
    let restored = workspace_backup::restore(&out, &target).unwrap();
    assert!(!restored.notes.iter().any(|n| n.contains("Home widgets")), "nothing was paused: {:?}", restored.notes);
    assert!(restored.notes.iter().any(|n| n.contains("refresh themselves are paused")), "the Brief's note stays");
    let copy = open(&target);
    let db = copy.db.read().unwrap();
    let widgets = store::list(&db).unwrap();
    assert_eq!(widgets.len(), 2);
    assert!(widgets.iter().all(|w| (w.state, w.paused) == (State::Draft, None)), "{widgets:?}");
    assert_eq!(super::restored(&db).unwrap(), 0);
}

#[test]
fn the_tables_have_no_column_for_a_key_or_a_private_address_switch() {
    let root = tempfile::tempdir().unwrap();
    let store_ = open(&root.path().join("ws"));
    let db = store_.db.read().unwrap();
    let expected: [(&str, &[&str]); 9] = [
        ("widgets", &["id", "state", "paused_reason", "paused_by", "grant_id", "epoch", "next_due", "retry_at", "failures",
            "last_error", "last_error_at", "created_by", "created_at", "updated_at"]),
        ("widget_versions", &["widget_id", "version", "spec", "hash", "author", "created_at"]),
        ("widget_grants", &["id", "widget_id", "version", "hash", "targets", "account", "granted_at"]),
        ("widget_runs", &["id", "widget_id", "grant_id", "epoch", "slot", "trigger", "missed", "status", "reason", "started_at",
            "finished_at"]),
        ("widget_snapshots", &["grant_id", "run_id", "observed_at", "body"]),
        ("widget_history", &["grant_id", "slot", "observed_at", "value"]),
        ("widget_progress", &["grant_id", "done_through"]),
        ("widget_draft_requests", &["agent_id", "request_id", "target", "hash", "widget_id", "version", "created_at"]),
        // YN-310: a list's places, each with the numbers it sends and the texts it shows; no key or address switch.
        ("widget_choices", &["widget_id", "choice", "revision", "used_for", "items", "default_item", "updated_at"]),
    ];
    for (table, names) in expected {
        assert_eq!(columns(&db, table), names, "{table}: no column for a key, its value or an allowPrivate switch");
    }
}
