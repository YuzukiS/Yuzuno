use super::*;
use crate::{github::client::Repository, model::AgentDetail, store::Store};

struct Lab {
    _dir: tempfile::TempDir,
    store: Store,
}

fn lab() -> Lab {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("workspace.db")).unwrap();
    Lab { _dir: dir, store }
}

impl Lab {
    fn task(&self, title: &str) -> String {
        let created = self.store.collaboration_call(None, "task_create", json!({"requestId":format!("create {title}"),"title":title})).unwrap();
        created["task"]["id"].as_str().unwrap().to_owned()
    }

    fn version(&self, task: &str) -> i64 {
        self.store.collaboration_call(None, "task_get", json!({"taskId":task,"view":"current"})).unwrap()["current"]["version"].as_i64().unwrap()
    }

    /// Executor `id` of `task`, made from a template that delivers `mode`
    /// (None: one saved before delivery modes), dispatched no work yet.
    fn executor(&self, id: &str, task: &str, mode: Option<&str>) {
        let detail: AgentDetail = serde_json::from_value(json!({"agent":{"id":id,"name":format!("Agent {id}"),"cwd":"/synthetic/work",
            "model":"","harness":"codex","color":"sage","status":"idle","createdAt":"now","updatedAt":"now",
            "unreadCount":0,"pendingCount":0,"lastSeq":0,"reviewedSeq":0},"turns":[],"pending":[],"artifacts":[]})).unwrap();
        self.store.insert(&detail).unwrap();
        let internal = super::super::task_key(&self.store.db.read().unwrap(), task).unwrap().0;
        let template = match mode {
            Some(mode) => json!({"id":"t","label":"Template","deliveryMode":mode}),
            None => json!({"id":"t","label":"Template"}),
        };
        let db = self.store.db.write().unwrap();
        db.execute("INSERT INTO agent_roles(agent_id,kind,template_id,task_id,state,created_at,updated_at) VALUES(?1,'executor','t',?2,'dispatched','now','now')",
            params![id, internal]).unwrap();
        db.execute("INSERT INTO executor_dispatches(actor,request_id,input_json,task_id,template_id,machine_id,template_json,agent_id,state,created_at,updated_at)
            VALUES('user',?1,'{}',?2,'t','local',?3,?1,'dispatched','now','now')", params![id, internal, template.to_string()]).unwrap();
    }

    /// `task` dispatched to `agent`, with what the runtime read then; its dispatch's ID.
    fn dispatch(&self, task: &str, agent: &str, request: &str, observed: &Value) -> String {
        let input = json!({"requestId":request,"taskId":task,"expectedVersion":self.version(task),"toAgentId":agent});
        let answer = self.store.collaboration_call_observed(None, None, "task_dispatch", input, observed).unwrap();
        let dispatch = answer["task"]["dispatch"]["id"].as_str().unwrap().to_owned();
        let internal = super::super::task_key(&self.store.db.read().unwrap(), task).unwrap().0;
        self.store.db.write().unwrap().execute("UPDATE agent_roles SET dispatch_id=?2,task_id=?3 WHERE agent_id=?1", params![agent, dispatch, internal]).unwrap();
        dispatch
    }

    /// `agent`'s result on `dispatch`; its receipt.
    fn result(&self, task: &str, agent: &str, dispatch: &str, request: &str, extra: Value, observed: &Value) -> Value {
        let mut input = json!({"requestId":request,"taskId":task,"expectedVersion":self.version(task),"dispatchId":dispatch,"summary":"Done."});
        for (key, value) in extra.as_object().unwrap() {
            input[key] = value.clone();
        }
        self.store.collaboration_call_observed(Some(agent), None, "task_submit_result", input, observed).unwrap()
    }

    fn link(&self, task: &str, number: u64, state: &str) {
        self.store.github_link_object(task, &Repository { id: 7, full_name: "o/r".into() }, "pull", number,
            json!({"title":format!("PR {number}"),"state":state,"headSha":"a".repeat(40)})).unwrap();
    }
}

fn read(dispatch: &str, agent: &str, changed: u64) -> Value {
    json!({"result":{"dispatchId":dispatch,"agentId":agent,"worktree":{"state":"read","changedFiles":changed}}})
}

fn baseline_read(agent: &str) -> Value {
    json!({"dispatch":{"agentId":agent,"worktree":{"state":"read","head":"b".repeat(40),"changed":[]}}})
}

/// R-112 M6, the four scenarios: none with a PR linked since the dispatch,
/// none with tracked files changed since it, pr with no PR, and everything
/// as its template says. A difference is said in the receipt and on the
/// result, and nothing is refused: each result is taken as it was given.
#[test]
fn a_result_says_how_its_delivery_differs_from_its_template_and_is_never_refused() {
    let lab = lab();
    // none, with an earlier stage's PR (linked before the dispatch), which is not its own.
    let t = lab.task("Investigate");
    lab.link(&t, 5, "merged");
    lab.executor("e1", &t, Some("none"));
    let d = lab.dispatch(&t, "e1", "d1", &baseline_read("e1"));
    let quiet = lab.result(&t, "e1", &d, "r1", json!({"status":"doing"}), &read(&d, "e1", 0));
    assert_eq!(quiet["deliveryCheck"]["state"], "matches", "{quiet}");
    assert_eq!(quiet["deliveryCheck"]["pullRequests"], json!({"state":"none"}), "PR #5 is an earlier stage's");
    assert!(quiet["deliveryCheck"].get("notice").is_none(), "nothing to say when it matches");
    lab.link(&t, 6, "open");
    let linked = lab.result(&t, "e1", &d, "r2", json!({}), &read(&d, "e1", 0));
    let check = &linked["deliveryCheck"];
    assert_eq!((check["deliveryMode"].as_str(), check["state"].as_str()), (Some("none"), Some("differs")));
    assert_eq!(check["pullRequests"], json!({"state":"linked","numbers":[6],"linkIds":["7:pull:6"]}));
    assert_eq!(check["differences"], json!(["pr_linked"]));
    let notice = check["notice"].as_str().unwrap();
    assert!(notice.contains("PR #6 was linked") && notice.contains("Nothing was refused"), "{notice}");
    assert_eq!(linked["task"]["status"], "review", "the result is taken as given");
    assert_eq!(linked["task"]["result"]["deliveryCheck"], *check, "kept with the result");

    // none, with tracked files changed since the dispatch.
    let t = lab.task("Write up");
    lab.executor("e2", &t, Some("none"));
    let d = lab.dispatch(&t, "e2", "d2", &baseline_read("e2"));
    let changed = lab.result(&t, "e2", &d, "r3", json!({}), &read(&d, "e2", 2));
    assert_eq!(changed["deliveryCheck"]["differences"], json!(["worktree_changed"]));
    assert_eq!(changed["deliveryCheck"]["worktree"], json!({"state":"read","changedFiles":2}));
    let notice = changed["deliveryCheck"]["notice"].as_str().unwrap();
    assert!(notice.contains("2 tracked files") && notice.contains("which others may share") && !notice.contains("/synthetic"), "a count, never a path: {notice}");

    // pr, with no PR.
    let t = lab.task("Build");
    lab.executor("e3", &t, Some("pr"));
    let d = lab.dispatch(&t, "e3", "d3", &Value::Null);
    let interim = lab.result(&t, "e3", &d, "r4", json!({"status":"doing"}), &Value::Null);
    assert_eq!((interim["deliveryCheck"]["state"].as_str(), interim["deliveryCheck"]["pullRequests"]["state"].as_str()),
        (Some("matches"), Some("not_yet")), "an intermediate result's PR may come later");
    let missing = lab.result(&t, "e3", &d, "r5", json!({}), &Value::Null);
    assert_eq!((missing["deliveryCheck"]["state"].as_str(), missing["deliveryCheck"]["differences"].clone()), (Some("differs"), json!(["no_pr"])));
    assert!(missing["deliveryCheck"]["notice"].as_str().unwrap().contains("no PR is linked"));
    assert!(missing["deliveryCheck"].get("worktree").is_none(), "a pr template's folder is not read");

    // Everything as its template says: pr with its PR.
    lab.link(&t, 9, "draft");
    let matched = lab.result(&t, "e3", &d, "r6", json!({}), &Value::Null);
    assert_eq!((matched["deliveryCheck"]["state"].as_str(), matched["deliveryCheck"]["pullRequests"]["numbers"].clone()),
        (Some("matches"), json!([9])));
    assert!(matched["deliveryCheck"].get("notice").is_none());
}

/// Explained differences are no notice: the user deferred the PR, or
/// another reason; the note stays with the result.
#[test]
fn a_difference_the_result_explains_is_explained_not_a_notice() {
    let lab = lab();
    let t = lab.task("UI batch");
    lab.executor("e", &t, Some("pr"));
    let d = lab.dispatch(&t, "e", "d", &Value::Null);
    let note = json!({"kind":"deferred_pr","text":"The user asked for one PR for the whole UI batch at release."});
    let answer = lab.result(&t, "e", &d, "r", json!({"deliveryNote":note}), &Value::Null);
    assert_eq!(answer["deliveryCheck"]["state"], "explained");
    assert_eq!(answer["deliveryCheck"]["note"], note);
    assert!(answer["deliveryCheck"].get("notice").is_none());
    assert_eq!(answer["task"]["result"]["deliveryNote"], note);

    for (n, (bad, says)) in [(json!({"kind":"other","text":"x"}), "deferred_pr"), (json!({"kind":"exception","text":"  "}), "text says why"),
        (json!({"kind":"exception","text":"x".repeat(601)}), "at most 600"), (json!({"kind":"exception","text":"x","more":1}), "only kind and text")]
        .into_iter().enumerate() {
        let input = json!({"requestId":format!("bad {n}"),"taskId":t,"expectedVersion":lab.version(&t),"dispatchId":d,"summary":"x","deliveryNote":bad});
        let error = lab.store.collaboration_call(Some("e"), "task_submit_result", input).unwrap_err().to_string();
        assert!(error.contains(says), "{error}");
    }
}

/// A part Core could not read is unknown, never a match; a read for another
/// dispatch is not this one's; another machine's folder is not read.
#[test]
fn what_core_could_not_read_is_unknown_never_a_match() {
    let lab = lab();
    let t = lab.task("Unread");
    lab.executor("e", &t, Some("none"));
    let d = lab.dispatch(&t, "e", "d", &baseline_read("e"));
    let unread = lab.result(&t, "e", &d, "r1", json!({}), &Value::Null);
    assert_eq!((unread["deliveryCheck"]["state"].as_str(), unread["deliveryCheck"]["worktree"].clone()),
        (Some("unknown"), json!({"state":"unknown","reason":"not_read"})));
    assert!(unread["deliveryCheck"].get("notice").is_none());
    let other = lab.result(&t, "e", &d, "r2", json!({}), &read("another-dispatch", "e", 3));
    assert_eq!(other["deliveryCheck"]["worktree"]["reason"], "not_read", "a read for another dispatch is not this one's");
    let timed_out = json!({"result":{"dispatchId":d,"agentId":"e","worktree":{"state":"unknown","reason":"timeout"}}});
    assert_eq!(lab.result(&t, "e", &d, "r3", json!({}), &timed_out)["deliveryCheck"]["state"], "unknown");
    let remote = json!({"result":{"dispatchId":d,"agentId":"e","worktree":{"state":"not_checked","reason":"another_machine"}}});
    let answer = lab.result(&t, "e", &d, "r4", json!({}), &remote);
    assert_eq!(answer["deliveryCheck"]["state"], "matches", "on another machine only the PRs are compared");
    assert_eq!(answer["deliveryCheck"]["worktree"]["state"], "not_checked");
}

/// A dispatch from before this check kept no baseline: PRs it can't tell
/// from earlier work's leave it unknown; no PR at all is still certain.
#[test]
fn a_dispatch_from_before_the_check_leaves_what_it_cant_tell_unknown() {
    let lab = lab();
    let t = lab.task("Old none");
    lab.executor("e1", &t, Some("none"));
    let d = lab.dispatch(&t, "e1", "d1", &Value::Null);
    lab.store.db.write().unwrap().execute("DELETE FROM dispatch_baselines", []).unwrap();
    let none = lab.result(&t, "e1", &d, "r1", json!({}), &json!({"result":{"dispatchId":d,"agentId":"e1","worktree":{"state":"not_checked","reason":"another_machine"}}}));
    assert_eq!(none["deliveryCheck"]["state"], "matches", "no PR linked at all");
    lab.link(&t, 3, "open");
    let unknown = lab.result(&t, "e1", &d, "r2", json!({}), &Value::Null);
    assert_eq!(unknown["deliveryCheck"]["pullRequests"], json!({"state":"unknown","reason":"no_baseline"}));
    assert_eq!(unknown["deliveryCheck"]["state"], "unknown");

    // A template saved before delivery modes delivers by PR.
    let t = lab.task("Old pr");
    lab.link(&t, 4, "merged");
    lab.executor("e2", &t, None);
    let d = lab.dispatch(&t, "e2", "d2", &Value::Null);
    lab.store.db.write().unwrap().execute("DELETE FROM dispatch_baselines", []).unwrap();
    let answer = lab.result(&t, "e2", &d, "r3", json!({}), &Value::Null);
    assert_eq!((answer["deliveryCheck"]["deliveryMode"].as_str(), answer["deliveryCheck"]["state"].as_str()), (Some("pr"), Some("unknown")),
        "a merged PR could be this dispatch's or an earlier stage's");
}

/// Only a result on a template dispatch is checked; direct-commit is not;
/// a replay answers as the first call did; each result keeps its own check.
#[test]
fn only_template_dispatches_are_checked_and_history_keeps_each_check() {
    let lab = lab();
    let t = lab.task("Unbound");
    let answer = lab.store.collaboration_call(None, "task_submit_result",
        json!({"requestId":"gui","taskId":t,"expectedVersion":lab.version(&t),"summary":"By hand."})).unwrap();
    assert!(answer.get("deliveryCheck").is_none() && answer["task"]["result"].get("deliveryCheck").is_none());

    let t = lab.task("Direct");
    lab.executor("e1", &t, Some("direct-commit"));
    let d = lab.dispatch(&t, "e1", "d1", &Value::Null);
    let direct = lab.result(&t, "e1", &d, "r1", json!({}), &Value::Null);
    assert_eq!(direct["deliveryCheck"]["state"], "not_checked");

    let t = lab.task("History");
    lab.executor("e2", &t, Some("pr"));
    let d = lab.dispatch(&t, "e2", "d2", &Value::Null);
    let first = lab.result(&t, "e2", &d, "r2", json!({}), &Value::Null);
    assert_eq!(first["deliveryCheck"]["state"], "differs");
    // The same request again is the same answer, whatever was linked since.
    lab.link(&t, 11, "open");
    let input = json!({"requestId":"r2","taskId":t,"expectedVersion":first["task"]["version"].as_i64().unwrap() - 1,"dispatchId":d,"summary":"Done."});
    let replay = lab.store.collaboration_call(Some("e2"), "task_submit_result", input).unwrap();
    assert_eq!(replay["deliveryCheck"], first["deliveryCheck"]);
    let second = lab.result(&t, "e2", &d, "r3", json!({}), &Value::Null);
    assert_eq!(second["deliveryCheck"]["state"], "matches");
    let current = lab.store.collaboration_call(None, "task_get", json!({"taskId":t,"view":"current"})).unwrap();
    assert_eq!(current["current"]["result"]["deliveryCheck"], json!({"state":"matches","notice":null}), "a lead's task_get says it in short");
    let history = lab.store.collaboration_call(None, "task_result_get", json!({"taskId":t,"resultId":first["task"]["result"]["id"]})).unwrap();
    assert_eq!(history["result"]["deliveryCheck"]["state"], "differs", "the earlier result keeps its own check");

    // The Agent's short receipt carries it; the executor's Overview shows the newest result's.
    let short = crate::mcp_views::answer("task_submit_result", second.clone(), None);
    assert_eq!(short["deliveryCheck"]["state"], "matches");
    let overview = super::super::executor_overview::overview(&lab.store.db.read().unwrap(), "e2", false).unwrap().unwrap();
    assert_eq!(overview["result"]["deliveryCheck"]["state"], "matches");
    assert_eq!(overview["template"]["deliveryMode"], Value::Null, "a later dispatch to its executor gives no template: its row says pr");
}

/// The baseline names no file: only what was linked and digests.
#[test]
fn a_dispatch_keeps_its_baseline_for_executors_only() {
    let lab = lab();
    let t = lab.task("Baseline");
    lab.link(&t, 2, "open");
    lab.executor("e", &t, Some("none"));
    let d = lab.dispatch(&t, "e", "d", &json!({"dispatch":{"agentId":"e","worktree":{"state":"read","head":"c".repeat(40),"changed":["d".repeat(64)]}}}));
    let kept = baseline(&lab.store.db.read().unwrap(), &d).unwrap().unwrap();
    assert_eq!(kept, json!({"pullRequests":["7:pull:2"],"worktree":{"state":"read","head":"c".repeat(40),"changed":["d".repeat(64)]}}));
    // Another executor's read is not this one's.
    let t = lab.task("Mismatch");
    lab.executor("f", &t, Some("none"));
    let d = lab.dispatch(&t, "f", "d2", &baseline_read("e"));
    assert_eq!(baseline(&lab.store.db.read().unwrap(), &d).unwrap().unwrap()["worktree"], json!({"state":"unknown","reason":"not_read"}));
    // A standing Agent's dispatch keeps none.
    let t = lab.task("Standing");
    let detail: AgentDetail = serde_json::from_value(json!({"agent":{"id":"s","name":"Standing","cwd":"/synthetic/work","model":"","harness":"codex",
        "color":"sage","status":"idle","createdAt":"now","updatedAt":"now","unreadCount":0,"pendingCount":0,"lastSeq":0,"reviewedSeq":0},
        "turns":[],"pending":[],"artifacts":[]})).unwrap();
    lab.store.insert(&detail).unwrap();
    let d = lab.dispatch(&t, "s", "d3", &Value::Null);
    assert!(baseline(&lab.store.db.read().unwrap(), &d).unwrap().is_none());
}
