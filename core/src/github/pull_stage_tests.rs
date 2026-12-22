//! YN-274 (R-88): a request card's delivery facts of an open PR belong to the head Core last read: another commit's
//! checks and an earlier head's review are not carried to a new head. Repositories, commits and checks are synthetic.
use super::*;
use crate::store::Store;

const OLD: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NEW: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

struct Lab {
    _dir: tempfile::TempDir,
    store: Store,
    task: String,
}

fn lab() -> Lab {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("test.sqlite")).unwrap();
    let created = store.collaboration_call(None, "task_create", json!({"requestId":"create","title":"请求卡交付行"})).unwrap();
    let public = created["task"]["id"].as_str().unwrap().to_owned();
    let task = crate::collaboration_store::task_key(&store.db.read().unwrap(), &public).unwrap().0;
    store.db.write().unwrap().execute("INSERT INTO github_repositories(id,data) VALUES(123,?1)", [json!({"fullName":"lab/app"}).to_string()])
        .unwrap();
    Lab { _dir: dir, store, task }
}

impl Lab {
    /// PR #7 of repository 123 as Core last read it, `syncedAt` minutes ago, linked to the task.
    fn pull(&self, snapshot: Value, synced_minutes_ago: i64, error: Option<&str>) {
        let synced = (chrono::Utc::now() - chrono::Duration::minutes(synced_minutes_ago)).to_rfc3339();
        let db = self.store.db.write().unwrap();
        db.execute("INSERT INTO github_objects(id,repo_id,kind,number,data) VALUES('123:pull:7',123,'pull',7,?1)
            ON CONFLICT(id) DO UPDATE SET data=excluded.data",
            [json!({"snapshot":snapshot,"syncedAt":synced,"error":error,"lastAttemptAt":error.map(|_| "2026-12-08T05:30:00Z")}).to_string()])
            .unwrap();
        db.execute("INSERT OR IGNORE INTO github_task_links(task_id,object_id) VALUES(?1,'123:pull:7')", [&self.task]).unwrap();
    }

    fn review(&self, id: &str, head: &str, status: &str, conclusion: Option<&str>, findings: Value) {
        self.store.db.write().unwrap().execute("INSERT INTO pr_reviews(id,task_id,link_id,status,data) VALUES(?1,?2,'123:pull:7',?3,?4)",
            params![id, self.task, status, json!({"id":id,"round":1,"status":status,"conclusion":conclusion,"headSha":head,
                "findings":findings}).to_string()]).unwrap();
    }

    fn delivery(&self) -> Value {
        let db = self.store.db.read().unwrap();
        let link = crate::github::store::task_links(&db, &self.task).unwrap().remove(0);
        delivery(&db, &self.task, &link).unwrap()
    }
}

fn checks(head: &str, items: Value, state: &str) -> Value {
    json!({"state":state,"headSha":head,"observedAt":"2026-12-08T05:26:47Z","complete":true,"checks":items})
}

#[test]
fn an_open_prs_delivery_is_its_current_heads_checks_review_and_merge_entry() {
    let lab = lab();
    // R-88 picture 3: the web checks passed, Core's failed, on the head Core read.
    let failed = checks(OLD, json!([{"name":"Core build and test","state":"failure"},{"name":"Web tests","state":"success"},
        {"name":"Lint","state":"neutral"}]), "failure");
    lab.pull(json!({"title":"#7","state":"open","headSha":OLD,"observedAt":"2026-12-08T05:26:47Z","ci":failed}), 1, None);
    let d = lab.delivery();
    assert_eq!(d["headSha"], OLD);
    assert_eq!(d["observedAt"], "2026-12-08T05:26:47Z");
    assert_eq!((d["stale"].clone(), d["readFailed"].clone()), (json!(false), json!(false)));
    assert_eq!(d["checks"], json!({"state":"failure","complete":true,"observedAt":"2026-12-08T05:26:47Z",
        "failed":["Core build and test"],"cancelled":[],"pending":[],"passed":2}));
    assert_eq!((d["review"].clone(), d["earlierReview"].clone(), d["mergeQueue"].clone()), (Value::Null, json!(false), Value::Null));

    // A review of that head asked for changes: its findings still standing, by priority.
    lab.review("r1", OLD, "completed", Some("changes_requested"), json!([{"priority":2},{"priority":3},{"priority":3}]));
    assert_eq!(lab.delivery()["review"], json!({"reviewId":"r1","round":1,"status":"completed","conclusion":"changes_requested",
        "findings":{"P2":1,"P3":2}}));

    // A new head: the old head's checks and review say nothing of it, though Core read the PR just now.
    lab.pull(json!({"title":"#7","state":"open","headSha":NEW,"observedAt":"2026-12-08T05:31:10Z","ci":failed}), 0, None);
    let moved = lab.delivery();
    assert_eq!((moved["headSha"].clone(), moved["checks"].clone(), moved["review"].clone(), moved["earlierReview"].clone()),
        (json!(NEW), Value::Null, Value::Null, json!(true)), "{moved}");
    // Its own checks once read: still running.
    let running = checks(NEW, json!([{"name":"Core build and test","state":"pending"},{"name":"Web tests","state":"success"}]), "pending");
    lab.pull(json!({"title":"#7","state":"open","headSha":NEW,"observedAt":"2026-12-08T05:32:31Z","ci":running}), 0, None);
    assert_eq!(lab.delivery()["checks"]["pending"], json!(["Core build and test"]));
    // A review asked for the new head, still fetching its fixed revision (only the head it was asked for), then running
    // on it; then the merge queue holding it.
    lab.store.db.write().unwrap().execute("INSERT INTO pr_reviews(id,task_id,link_id,status,data) VALUES('r2',?1,'123:pull:7','preparing',?2)",
        params![lab.task, json!({"id":"r2","round":2,"status":"preparing","conclusion":"unknown","headSha":null,"requestedHeadSha":NEW,
            "findings":[]}).to_string()]).unwrap();
    let preparing = lab.delivery();
    assert_eq!((preparing["review"]["status"].clone(), preparing["earlierReview"].clone()), (json!("preparing"), json!(false)), "{preparing}");
    lab.store.db.write().unwrap().execute("UPDATE pr_reviews SET status='running',data=json_set(data,'$.status','running','$.headSha',?1) WHERE id='r2'",
        [NEW]).unwrap();
    assert_eq!(lab.delivery()["review"]["status"], "running");
    lab.store.db.write().unwrap().execute("INSERT INTO merge_entries(id,task_id,repository_id,number,state,data) VALUES('m1',?1,123,7,'waiting',?2)",
        params![lab.task, json!({"id":"m1","repositoryId":123,"number":7,"state":"waiting","reason":null,"detail":"main CI running",
            "waitingSince":1765171800}).to_string()]).unwrap();
    let queued = lab.delivery()["mergeQueue"].clone();
    assert_eq!((queued["state"].clone(), queued["blocker"]["code"].clone()), (json!("waiting"), json!("waiting")), "{queued}");

    // An old read, and a failed refresh, are said as the links say them.
    lab.pull(json!({"title":"#7","state":"open","headSha":NEW,"observedAt":"2026-12-08T05:32:31Z","ci":running}), 10, None);
    assert_eq!((lab.delivery()["stale"].clone(), lab.delivery()["readFailed"].clone()), (json!(true), json!(false)));
    lab.pull(json!({"title":"#7","state":"open","headSha":NEW,"observedAt":"2026-12-08T05:32:31Z","ci":running}), 0, Some("timeout"));
    let failed_read = lab.delivery();
    assert_eq!((failed_read["stale"].clone(), failed_read["readFailed"].clone(), failed_read["lastAttemptAt"].clone()),
        (json!(true), json!(true), json!("2026-12-08T05:30:00Z")));

    // A PR read before Core kept heads (no headSha): no checks or review are claimed for it.
    lab.pull(json!({"title":"#7","state":"open","observedAt":"2026-12-08T05:00:00Z"}), 0, None);
    let headless = lab.delivery();
    assert_eq!((headless["headSha"].clone(), headless["checks"].clone(), headless["review"].clone()), (Value::Null, Value::Null, Value::Null));
}

#[test]
fn a_ci_watch_reads_again_only_a_linked_pr_that_has_not_merged() {
    let lab = lab();
    let db = || lab.store.db.read().unwrap();
    assert!(!reread(&db(), 123, 7).unwrap(), "no task links it: nothing is read");
    lab.pull(json!({"title":"#7","state":"open","headSha":OLD}), 0, None);
    assert!(reread(&db(), 123, 7).unwrap());
    assert!(!reread(&db(), 123, 8).unwrap(), "another PR");
    assert!(!reread(&db(), 124, 7).unwrap(), "another repository");
    lab.pull(json!({"title":"#7","state":"merged","headSha":OLD}), 0, None);
    assert!(!reread(&db(), 123, 7).unwrap(), "a merged PR never changes");
}

// Review 9b623af4: a CI change seen while the PR is read, or while that read cools down, is owed one read once that
// ends, however many such changes come; the owed read starts after them, and a change seen during it is owed anew.
#[test]
fn a_change_seen_while_its_pr_is_read_or_cools_down_is_read_once_that_ends() {
    use std::time::{Duration, Instant};
    let s = crate::github::SyncState::default();
    let key = "123:pull:7";
    assert!(s.claim(key), "a read starts");
    assert!(!s.claim(key), "a second waits");
    assert!(s.owe(key), "a change seen meanwhile is owed a read");
    assert!(!s.owe(key), "however many come, one read is owed");
    assert_eq!(s.owed_wait(key), Duration::from_secs(1), "while the read runs");
    s.release(key.into(), false);
    let wait = s.owed_wait(key);
    assert!(wait > Duration::from_secs(29) && wait <= Duration::from_secs(30), "the rest of its cooldown: {wait:?}");
    assert!(!s.claim_owed(key), "not while it cools down");
    assert!(s.owed.lock().unwrap().contains(key));
    // Its cooldown over.
    s.jobs.lock().unwrap().insert(key.into(), (false, Instant::now() - Duration::from_secs(1)));
    assert_eq!(s.owed_wait(key), Duration::ZERO);
    assert!(s.claim_owed(key), "the owed read starts");
    assert!(!s.owed.lock().unwrap().contains(key), "and is owed no longer");
    assert!(s.owe(key), "a change seen during it is owed anew");
    assert!(!s.claim(key), "while that read runs");
}

/// YN-291: a round a review order chose that stopped without a report says
/// its last attempt's failure class and code, for what to do next; a fixed
/// reviewer's round, and one that finished, say nothing new.
#[test]
fn a_review_order_round_that_stopped_says_why_and_others_are_unchanged() {
    let lab = lab();
    lab.pull(json!({"title":"#7","state":"open","headSha":OLD,"observedAt":"2026-12-08T05:26:47Z"}), 1, None);
    lab.review("r1", OLD, "failed", Some("unknown"), json!([]));
    assert!(lab.delivery()["review"].get("stopped").is_none(), "a fixed reviewer's round");
    let attempts = json!([{"n":1,"failure":{"class":"auth_rejected","code":"oauth_not_allowed_for_organization"}}]);
    lab.store.db.write().unwrap().execute("UPDATE pr_reviews SET data=json_set(data,'$.attempts',json(?1)) WHERE id='r1'",
        [attempts.to_string()]).unwrap();
    assert_eq!(lab.delivery()["review"]["stopped"], json!({"class":"auth_rejected","code":"oauth_not_allowed_for_organization"}));
    lab.store.db.write().unwrap().execute("UPDATE pr_reviews SET status='completed',data=json_set(data,'$.status','completed') WHERE id='r1'", [])
        .unwrap();
    assert!(lab.delivery()["review"].get("stopped").is_none(), "a finished round");
}
