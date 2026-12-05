use super::*;
use crate::{model::AgentDetail, store::Store};
#[cfg(unix)]
#[path = "stopped_refresh_tests.rs"]
mod stopped_refresh;
#[cfg(unix)]
#[path = "commit_watch_tests.rs"]
mod commit_watch;
#[path = "limits_tests.rs"]
mod limits;
#[path = "archive_tests.rs"]
mod rolling;
#[path = "head_tests.rs"]
mod head;
fn setup() -> (tempfile::TempDir, Store) {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    for id in ["a", "b"] {
        s.insert(&serde_json::from_value::<AgentDetail>(json!({"agent":{"id":id,"name":id,"cwd":"/workspace","model":"test","color":"sage","status":"idle","createdAt":"now","updatedAt":"now","unreadCount":0,"pendingCount":0,"lastSeq":0,"reviewedSeq":0},"turns":[],"pending":[],"artifacts":[]})).unwrap()).unwrap();
    }
    for title in ["One outcome", "Second outcome"] {
        s.collaboration_call(
            None,
            "task_create",
            json!({"requestId":title,"title":title,"status":"doing"}),
        )
        .unwrap();
    }
    (dir, s)
}
fn input(id: &str) -> Subscribe {
    Subscribe {
        request_id: id.into(),
        task_id: "T-1".into(),
        agent_id: None,
        url: "https://github.com/o/r/pull/7".into(),
        expected_sha: "a".repeat(40),
        branch: None,
        event: None,
        notify: None,
        sent_sha: None,
    }
}
fn subscribe(s: &Store, agent: &str, id: &str) -> Value {
    s.ci_subscribe(
        Some(agent),
        input(id),
        crate::github::client::Repository {
            id: 123,
            full_name: "o/r".into(),
        },
        "pull",
        7,
    )
    .unwrap()
}
fn raw(attempt: u64, status: &str, conclusion: Value) -> Value {
    json!({"id":42,"run_attempt":attempt,"head_sha":"a".repeat(40),"name":"CI","status":status,"conclusion":conclusion,"repository":{"id":123},"created_at":"2026-10-15T00:00:00Z"})
}
fn run(attempt: u64, status: &str, conclusion: Value) -> Value {
    client::run(&raw(attempt, status, conclusion), 123, "o/r").unwrap()
}
fn seen(runs: Vec<Value>, head: Option<String>) -> Observed {
    Observed {
        pr: None,
        runs,
        head,
        truncated: false,
        checked: chrono::Utc::now().timestamp(),
        wait: 0,
        excluded: 0,
    }
}
fn observe(s: &Store, w: &str, runs: Vec<Value>) {
    s.ci_observe(w, Ok(seen(runs, Some("a".repeat(40)))))
        .unwrap();
}
fn mail(s: &Store, agent: &str) -> Vec<Value> {
    s.collaboration_call(
        Some(agent),
        "peer_read",
        json!({"priority":"normal","afterSeq":0,"limit":50}),
    )
    .unwrap()["messages"]
        .as_array()
        .unwrap()
        .clone()
}

/// An observation says whether it changed what a reader sees, and only then
/// is it announced (YN-198): when it was tried, answered and is due again
/// change every time and do not count.
#[test]
fn an_observation_that_sees_nothing_new_changes_nothing_a_reader_sees() {
    let (_dir, s) = setup();
    let w = subscribe(&s, "a", "watch")["watchId"].as_str().unwrap().to_owned();
    let observed = |runs: Vec<Value>| s.ci_observe(&w, Ok(seen(runs, Some("a".repeat(40))))).unwrap();
    let failed = || s.ci_observe(&w, Err("HTTP 503".into())).unwrap();
    assert!(observed(vec![run(1, "in_progress", Value::Null)]), "a new run");
    assert!(!observed(vec![run(1, "in_progress", Value::Null)]), "the same run again");
    assert!(observed(vec![run(1, "completed", json!("success"))]), "it finished");
    assert_eq!(mail(&s, "a").len(), 1);
    assert!(!observed(vec![run(1, "completed", json!("success"))]), "finished, and mailed once");
    assert!(failed(), "a failed read");
    assert!(!failed(), "the same failure again");
    assert!(observed(vec![run(1, "completed", json!("success"))]), "read again");
    // GitHub says nothing new, but the interest expired: its close is news.
    s.db.write().unwrap().execute("UPDATE ci_interests SET expires=0", []).unwrap();
    assert!(observed(vec![run(1, "completed", json!("success"))]), "its interest closed");
    assert!(!observed(vec![run(1, "completed", json!("success"))]), "closed already");
}

#[test]
fn subscription_retry_shared_facts_and_per_subscriber_restart_notifications() {
    let (dir, s) = setup();
    let a = subscribe(&s, "a", "watch");
    let b = subscribe(&s, "b", "watch");
    let w = a["watchId"].as_str().unwrap().to_owned();
    assert_eq!(a["watchId"], b["watchId"]);
    assert_eq!(subscribe(&s, "a", "watch")["id"], a["id"]);
    let mut other = input("watch");
    other.expected_sha = "b".repeat(40);
    assert!(
        s.ci_previous(Some("a"), &other)
            .unwrap_err()
            .to_string()
            .contains("idempotency_conflict")
    );
    observe(&s, &w, vec![run(1, "in_progress", Value::Null)]);
    assert!(mail(&s, "a").is_empty());
    observe(&s, &w, vec![run(1, "completed", json!("success"))]);
    assert_eq!(mail(&s, "a").len(), 1);
    assert_eq!(mail(&s, "b").len(), 1);
    let m = mail(&s, "a").remove(0);
    assert_eq!(m["sender"]["kind"], "system");
    assert_eq!(m["metadata"]["kind"], "ci");
    assert_eq!(m["notice"]["status"], "passed");
    assert_eq!(m["priority"], "normal");
    assert_eq!(
        s.ci_list(None, None, None).unwrap()["runs"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        s.db.read()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM local_jobs", [], |r| r
                .get::<_, i64>(0))
            .unwrap(),
        0
    );
    drop(s);
    let s = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    observe(&s, &w, vec![run(1, "completed", json!("success"))]);
    assert_eq!(mail(&s, "a").len(), 1);
    observe(&s, &w, vec![run(2, "completed", json!("failure"))]);
    assert_eq!(mail(&s, "a").len(), 2);
    assert_eq!(
        s.ci_list(None, None, None).unwrap()["runs"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        s.collaboration_call(None, "task_get", json!({"taskId":"T-1"}))
            .unwrap()["task"]["status"],
        "doing"
    );
}
#[test]
fn pinned_sha_failure_retains_fact_and_stop_respects_owner() {
    let (_dir, s) = setup();
    let sub = subscribe(&s, "a", "first");
    let w = sub["watchId"].as_str().unwrap();
    observe(&s, w, vec![run(1, "in_progress", Value::Null)]);
    let before = s.ci_run("github:123:42:1").unwrap();
    for _ in 0..8 {
        s.ci_observe(w, Err("unavailable: API offline".into()))
            .unwrap();
    }
    let page = s.ci_list(None, None, None).unwrap();
    assert_eq!(page["runs"][0]["observedAt"], before["observedAt"]);
    // Counted in scope whether or not it is on the listed page.
    assert_eq!(page["activeSubscriptionCount"], 1);
    assert_eq!(
        s.ci_list(Some("b"), None, None).unwrap()["activeSubscriptionCount"],
        0
    );
    // The internal task id a subscription carries scopes the list too.
    let scoped = s.ci_list(Some("a"), sub["taskId"].as_str(), None).unwrap();
    assert_eq!(scoped["runs"].as_array().unwrap().len(), 1);
    assert_eq!(scoped["activeSubscriptionCount"], 1);
    assert_eq!(
        page["subscriptions"][0]["watch"]["state"],
        "needs_attention"
    );
    assert!(s.ci_due().unwrap().is_none());
    assert!(mail(&s, "a").is_empty());
    let mut wrong = run(1, "completed", json!("success"));
    wrong["headSha"] = json!("b".repeat(40));
    assert!(s.ci_observe(w, Ok(seen(vec![wrong], None))).is_err());
    s.ci_observe(
        w,
        Ok(seen(
            vec![run(1, "completed", json!("success"))],
            Some("b".repeat(40)),
        )),
    )
    .unwrap();
    let p = s.ci_list(None, None, None).unwrap();
    assert_eq!(p["subscriptions"][0]["watch"]["state"], "older_commit");
    assert_eq!(p["runs"][0]["headSha"], "a".repeat(40));
    assert!(
        s.ci_unsubscribe(Some("b"), sub["id"].as_str().unwrap())
            .is_err()
    );
    assert_eq!(
        s.ci_unsubscribe(Some("a"), sub["id"].as_str().unwrap())
            .unwrap()["active"],
        false
    );
    assert_eq!(
        s.ci_list(None, None, None).unwrap()["activeSubscriptionCount"],
        0
    );
    observe(&s, w, vec![run(2, "completed", json!("failure"))]);
    assert_eq!(mail(&s, "a").len(), 1);
    assert!(
        s.ci_list(Some("b"), None, None).unwrap()["runs"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(
        s.ci_list(None, Some("T-2"), None).unwrap()["runs"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}
#[test]
fn typed_run_outcomes_pagination_and_mixed_jobs() {
    for (conclusion, expected) in [
        ("success", "passed"),
        ("failure", "failed"),
        ("timed_out", "failed"),
        ("cancelled", "cancelled"),
        ("neutral", "skipped"),
        ("skipped", "skipped"),
        ("mystery", "unknown"),
    ] {
        assert_eq!(run(1, "completed", json!(conclusion))["status"], expected);
    }
    assert_eq!(run(1, "waiting", Value::Null)["status"], "pending");
    assert!(client::run(&raw(1, "completed", json!("success")), 999, "o/r").is_err());
    assert!(client::target("https://evil.test/o/r/actions/runs/42").is_err());
    assert!(client::target("https://github.com/o/r/actions/runs/42?token=bad").is_err());
    let endpoint = "repos/o/r/actions/runs/42/attempts/1/jobs?per_page=100&page=1";
    assert_eq!(client::next_page("<https://api.github.com/repos/o/r/actions/runs/42/attempts/1/jobs?per_page=100&page=2>; rel=\"next\"",endpoint,1).unwrap().unwrap(),"repos/o/r/actions/runs/42/attempts/1/jobs?per_page=100&page=2");
    assert!(client::next_page("<https://evil.test/repos/o/r/actions/runs/42/attempts/1/jobs?per_page=100&page=2>; rel=\"next\"",endpoint,1).is_err());
    let jobs = json!({"total_count":103,"jobs":[{"id":1,"run_id":42,"head_sha":"a".repeat(40),"name":"pass","status":"completed","conclusion":"success","steps":[{"name":"one","number":1,"status":"completed","conclusion":"success"}]},{"id":2,"run_id":42,"head_sha":"a".repeat(40),"name":"pending","status":"queued"},{"id":3,"run_id":42,"head_sha":"a".repeat(40),"name":"skip","status":"completed","conclusion":"skipped"}]});
    let detail = client::jobs(&jobs, &run(1, "in_progress", Value::Null), 1, true).unwrap();
    assert_eq!(detail["nextPage"], 2);
    assert_eq!(detail["jobs"][0]["status"], "passed");
    assert_eq!(detail["jobs"][1]["status"], "pending");
    assert_eq!(detail["jobs"][2]["status"], "skipped");
    assert_eq!(detail["jobs"][0]["steps"].as_array().unwrap().len(), 1);
}

#[cfg(unix)]
#[tokio::test]
async fn conditional_client_bounds_and_304_cache_preservation() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("gh-fixture");
    std::fs::write(&path,"#!/bin/sh\nprintf 'HTTP/2.0 304 Not Modified\\r\\nEtag: \"one\"\\r\\nX-Poll-Interval: 90\\r\\n\\r\\n'\n").unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
    let c = crate::github::client::Client {
        program: path.to_string_lossy().into(),
        deadline: Duration::from_secs(1),
        ..Default::default()
    };
    let v = c
        .conditional("repos/o/r/actions/runs", Some("\"one\""))
        .await
        .unwrap();
    assert_eq!(v["code"], 304);
    assert_eq!(v["headers"]["x-poll-interval"], "90");
    assert!(v["error"].is_null());
    let (_dir, s) = setup();
    s.ci_save_cache(
        "endpoint",
        json!({"etag":"one","value":{"fact":true},"fetchedAt":1}),
    )
    .unwrap();
    s.ci_cooldown(9999999999).unwrap();
    let (cache, until) = s.ci_cache("endpoint").unwrap();
    assert_eq!(cache.unwrap()["value"]["fact"], true);
    assert_eq!(until, 9999999999);
}

#[cfg(unix)]
#[tokio::test]
async fn scheduler_pages_conditionals_rate_limit_and_incomplete_attempt_restart_recovery() {
    use std::os::unix::fs::PermissionsExt;
    let (dir, s) = setup();
    let a = subscribe(&s, "a", "one");
    subscribe(&s, "b", "two");
    let id = a["watchId"].as_str().unwrap().to_owned();
    drop(s);
    let phase = dir.path().join("phase");
    std::fs::write(&phase, "pending").unwrap();
    let program = dir.path().join("gh-fixture");
    let fixture = r##"#!/usr/bin/python3
import json,sys,pathlib
root=pathlib.Path(__file__).parent
phase=(root/'phase').read_text()
ep=next(v for v in sys.argv if v.startswith(('repos/','repositories/')))
with (root/'requests').open('a') as f:f.write(ep+'\n')
if phase=='rate':
 print('HTTP/2.0 429 Too Many Requests\r\nRetry-After: 600\r\n\r\n')
 print('HTTP 429 rate limit',file=sys.stderr)
 sys.exit(1)
etag='"'+phase+'-'+ep+'"'
if 'If-None-Match: '+etag in sys.argv:
 print('HTTP/2.0 304 Not Modified\r\nEtag: '+etag+'\r\n\r\n')
 sys.exit(0)
def run(n=42,attempt=1):
 return {'id':n,'run_attempt':attempt,'head_sha':'a'*40,'name':'CI','repository':{'id':123},'status':'in_progress' if phase=='pending' else 'completed','conclusion':None if phase in ('pending','incomplete') else ('failure' if attempt==1 else 'success')}
link=''
if ep=='repositories/123':data={'id':123,'full_name':'o/r'}
elif '/pulls/7' in ep:data={'number':7,'base':{'repo':{'id':123}},'head':{'sha':('b' if phase=='done' else 'a')*40}}
elif '/attempts/1' in ep:data=run()
elif 'page=2' in ep:data={'total_count':2,'workflow_runs':[run(43)]}
else:
 data={'total_count':2,'workflow_runs':[run(42,2 if phase=='done' else 1)]}
 link='Link: <https://api.github.com/'+ep.replace('&page=1','&page=2')+'>; rel="next"\r\n'
print('HTTP/2.0 200 OK\r\nEtag: '+etag+'\r\n'+link+'\r\n'+json.dumps(data))
"##;
    std::fs::write(&program, fixture).unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
    let mut ws = Workspace::new(dir.path().into(), "/workspace".into(), "unused".into()).unwrap();
    Arc::get_mut(&mut ws).unwrap().github.client.program = program.to_string_lossy().into();
    tick(&ws).await.unwrap();
    assert_eq!(
        ws.store.ci_list(None, None, None).unwrap()["runs"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert!(mail(&ws.store, "a").is_empty());
    fn force(ws: &Workspace) {
        let db = ws.store.db.write().unwrap();
        db.execute("UPDATE ci_watches SET next_poll=0", []).unwrap();
        db.execute(
            "UPDATE ci_cache SET data=json_set(data,'$.fetchedAt',0)",
            [],
        )
        .unwrap();
    }
    force(&ws);
    tick(&ws).await.unwrap(); // same etags: 304 bodies from durable cache
    assert_eq!(
        ws.store.ci_list(None, None, None).unwrap()["runs"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    std::fs::write(&phase, "rate").unwrap();
    force(&ws);
    tick(&ws).await.unwrap();
    let failed = ws.store.ci_list(None, None, None).unwrap();
    assert!(
        failed["subscriptions"][0]["watch"]["error"]
            .as_str()
            .unwrap()
            .contains("rate_limited")
    );
    assert_eq!(failed["runs"][0]["rawStatus"], "in_progress");
    assert!(mail(&ws.store, "a").is_empty());
    let calls = std::fs::read_to_string(dir.path().join("requests")).unwrap();
    force(&ws);
    tick(&ws).await.unwrap();
    assert_eq!(
        calls,
        std::fs::read_to_string(dir.path().join("requests")).unwrap()
    ); // global cooldown: no API call
    ws.store
        .db
        .write()
        .unwrap()
        .execute("UPDATE ci_control SET cooldown=0", [])
        .unwrap();
    std::fs::write(&phase, "incomplete").unwrap();
    force(&ws);
    tick(&ws).await.unwrap();
    let incomplete = ws.store.ci_unfinished(&id).unwrap();
    assert_eq!(incomplete.len(), 2);
    assert!(
        incomplete
            .iter()
            .all(|r| r["rawStatus"] == "completed" && r["conclusion"].is_null())
    );
    assert!(mail(&ws.store, "a").is_empty());
    // The new attempt becomes current while Core is down. Its predecessor
    // still needs an attempt-specific read despite already being completed.
    drop(ws);
    ws = Workspace::new(dir.path().into(), "/workspace".into(), "unused".into()).unwrap();
    Arc::get_mut(&mut ws).unwrap().github.client.program = program.to_string_lossy().into();
    std::fs::write(&phase, "done").unwrap();
    force(&ws);
    tick(&ws).await.unwrap();
    let done = ws.store.ci_list(None, None, None).unwrap();
    assert_eq!(done["runs"].as_array().unwrap().len(), 3);
    assert_eq!(done["subscriptions"][0]["watch"]["state"], "older_commit");
    assert_eq!(mail(&ws.store, "a").len(), 3);
    assert_eq!(mail(&ws.store, "b").len(), 3);
    assert!(ws.store.ci_unfinished(&id).unwrap().is_empty());
    assert!(
        std::fs::read_to_string(dir.path().join("requests"))
            .unwrap()
            .lines()
            .any(|ep| ep == "repos/o/r/actions/runs/42/attempts/1")
    );
    let old = mail(&ws.store, "a")
        .into_iter()
        .filter(|m| m["metadata"]["runId"] == "42" && m["metadata"]["attempt"] == "1")
        .collect::<Vec<_>>();
    assert_eq!(old.len(), 1);
    assert_eq!(old[0]["metadata"]["conclusion"], "failure");
    force(&ws);
    tick(&ws).await.unwrap();
    assert_eq!(mail(&ws.store, "a").len(), 3);
    // Each failed attempt's jobs were read (YN-196). This fixture answers them
    // with a run, not jobs: the read fails, so nothing is recorded and a later
    // observation may read them again; the mails above went out regardless.
    let requests = std::fs::read_to_string(dir.path().join("requests")).unwrap();
    for failed in ["42", "43"] {
        let jobs = format!("repos/o/r/actions/runs/{failed}/attempts/1/jobs?per_page=100&page=1");
        assert!(requests.lines().any(|ep| ep == jobs), "{jobs}");
        assert!(!ws.store.ci_failures_known(&format!("github:123:{failed}:1")).unwrap());
    }
    assert!(!requests.lines().any(|ep| ep == "repos/o/r/actions/runs/42/attempts/2/jobs?per_page=100&page=1"), "a passed attempt is not read");
    ws.store
        .db
        .write()
        .unwrap()
        .execute("UPDATE ci_subscriptions SET expires=0", [])
        .unwrap();
    force(&ws);
    assert!(ws.store.ci_due().unwrap().is_none());
}

#[test]
fn failed_steps_name_each_failed_job_and_its_first_step_that_did_not_succeed() {
    let jobs = json!({"jobs":[
        {"name":"Web UI (typecheck, build, test 1/2)","conclusion":"failure","steps":[
            {"name":"Checkout","conclusion":"success"},{"name":"Test files","conclusion":"failure"},{"name":"Post","conclusion":"skipped"}]},
        {"name":"Lint (report-only)","conclusion":"success","steps":[{"name":"Clippy","conclusion":"success"}]},
        {"name":"Core (build and test)","conclusion":"failure","steps":[
            {"name":"Build","conclusion":"success"},{"name":"Test (one test at a time per process)","conclusion":"cancelled"}]},
        {"name":"Docs","conclusion":"cancelled","steps":[{"name":"Links","conclusion":"failure"}]},
        {"name":"Runner lost","conclusion":"timed_out","steps":[]}
    ]});
    assert_eq!(
        failed_steps(&jobs),
        vec![
            json!({"job":"Web UI (typecheck, build, test 1/2)","key":"Web UI","step":"Test files"}),
            json!({"job":"Core (build and test)","key":"Core","step":"Test (one test at a time per process)"}),
            json!({"job":"Runner lost","key":"Runner lost","step":""}),
        ]
    );
    assert!(failed_steps(&json!({"jobs":[]})).is_empty());
}

#[test]
fn only_a_page_whose_jobs_all_finished_says_where_an_attempt_failed() {
    let job = |status: &str, conclusion: Value| json!({"name":"Web UI (typecheck, build, test 1/2)","rawStatus":status,"conclusion":conclusion,"steps":[{"name":"Test files","conclusion":conclusion}]});
    assert_eq!(terminal_failures(&json!({"jobs":[job("in_progress", Value::Null)]})), None);
    assert_eq!(terminal_failures(&json!({"jobs":[job("completed", json!("failure")), job("queued", Value::Null)]})), None);
    assert_eq!(
        terminal_failures(&json!({"jobs":[job("completed", json!("failure"))]})),
        Some(vec![json!({"job":"Web UI (typecheck, build, test 1/2)","key":"Web UI","step":"Test files"})])
    );
    assert_eq!(terminal_failures(&json!({"jobs":[]})), Some(vec![]), "a failed attempt without jobs");
    assert_eq!(terminal_failures(&json!({})), None);
}

#[cfg(unix)]
#[tokio::test]
async fn a_jobs_page_cached_while_the_attempt_ran_is_not_taken_as_where_it_failed() {
    use std::os::unix::fs::PermissionsExt;
    let (dir, s) = setup();
    subscribe(&s, "a", "one");
    drop(s);
    let phase = dir.path().join("phase");
    std::fs::write(&phase, "running").unwrap();
    let program = dir.path().join("gh-fixture");
    let fixture = r##"#!/usr/bin/python3
import json,sys,pathlib
root=pathlib.Path(__file__).parent
phase=(root/'phase').read_text()
ep=next(v for v in sys.argv if v.startswith(('repos/','repositories/')))
etag='"'+phase+'-'+ep+'"'
if 'If-None-Match: '+etag in sys.argv:
 print('HTTP/2.0 304 Not Modified\r\nEtag: '+etag+'\r\n\r\n')
 sys.exit(0)
done=phase=='failed'
run={'id':42,'run_attempt':1,'head_sha':'a'*40,'name':'CI','workflow_id':9,'repository':{'id':123},'status':'completed' if done else 'in_progress','conclusion':'failure' if done else None}
step={'number':2,'name':'Test files','status':'completed' if done else 'in_progress','conclusion':'failure' if done else None}
job={'id':7,'run_id':42,'run_attempt':1,'head_sha':'a'*40,'name':'Web UI (typecheck, build, test 1/2)','status':run['status'],'conclusion':run['conclusion'],'steps':[step]}
if ep=='repositories/123':data={'id':123,'full_name':'o/r'}
elif '/pulls/7' in ep:data={'number':7,'base':{'repo':{'id':123}},'head':{'sha':'a'*40}}
elif '/jobs' in ep:data={'total_count':1,'jobs':[job]}
elif '/attempts/1' in ep:data=run
else:data={'total_count':1,'workflow_runs':[run]}
print('HTTP/2.0 200 OK\r\nEtag: '+etag+'\r\n\r\n'+json.dumps(data))
"##;
    std::fs::write(&program, fixture).unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
    let mut ws = Workspace::new(dir.path().into(), "/workspace".into(), "unused".into()).unwrap();
    Arc::get_mut(&mut ws).unwrap().github.client.program = program.to_string_lossy().into();
    tick(&ws).await.unwrap();
    // While it runs, its jobs are read, as ci_get does: a page with no failure
    // yet, which the shared cache keeps for a while.
    let running = client::run(&json!({"id":42,"run_attempt":1,"head_sha":"a".repeat(40),"name":"CI","workflow_id":9,"repository":{"id":123},"status":"in_progress","conclusion":null}), 123, "o/r").unwrap();
    let (cached, _) = details(&ws, &running, 1, 60).await.unwrap();
    assert_eq!(cached["jobs"][0]["rawStatus"], "in_progress");
    // It fails. The watch is due and its run list read again (that read is
    // older), while the jobs page, read later, is still valid in the cache.
    std::fs::write(&phase, "failed").unwrap();
    {
        let db = ws.store.db.write().unwrap();
        db.execute("UPDATE ci_watches SET next_poll=0", []).unwrap();
        db.execute("UPDATE ci_cache SET data=json_set(data,'$.fetchedAt',0) WHERE endpoint NOT LIKE '%/jobs?%'", []).unwrap();
    }
    tick(&ws).await.unwrap();
    let kept: String = ws.store.db.read().unwrap()
        .query_row("SELECT data FROM ci_run_failures WHERE run_id='github:123:42:1'", [], |r| r.get(0))
        .unwrap();
    assert!(kept.contains("\"step\":\"Test files\""), "where it failed, as GitHub has it now: {kept}");
    assert_eq!(mail(&ws.store, "a").len(), 1, "one mail, sent once");
}

#[test]
fn a_failure_mail_names_other_runs_of_its_workflow_that_failed_at_the_same_job_and_step() {
    let (_dir, s) = setup();
    let sub = subscribe(&s, "a", "one");
    let w = sub["watchId"].as_str().unwrap();
    let attempt = |id: u64, workflow: u64, conclusion: &str| {
        let mut raw = raw(1, "completed", json!(conclusion));
        raw["id"] = json!(id);
        raw["workflow_id"] = json!(workflow);
        raw["updated_at"] = json!(format!("2026-11-16T10:{id}:00Z"));
        client::run(&raw, 123, "o/r").unwrap()
    };
    let at = |job: &str, step: &str| json!({"job":job,"key":"Web UI","step":step});
    let mut runs = Vec::new();
    let mut record = |s: &Store, run: Value, failed: Vec<Value>| {
        s.ci_record_failures(&run, &failed).unwrap();
        runs.push(run);
        observe(s, w, runs.clone());
    };
    record(&s, attempt(40, 9, "failure"), vec![at("Web UI (typecheck, build, test 1/2)", "Test files")]);
    record(&s, attempt(41, 9, "failure"), vec![at("Web UI (typecheck, build, test 1/2)", "Typecheck")]);
    record(&s, attempt(44, 10, "failure"), vec![at("Web UI (typecheck, build, test 2/2)", "Test files")]);
    record(&s, attempt(42, 9, "failure"), vec![at("Web UI (typecheck, build, test 2/2)", "Test files")]);
    record(&s, attempt(43, 9, "success"), vec![at("Web UI (typecheck, build, test 2/2)", "Test files")]);
    let mails = mail(&s, "a");
    let by_run = |id: &str| mails.iter().find(|m| m["metadata"]["runId"] == id).unwrap().clone();
    for id in ["40", "41", "44", "43"] {
        let m = by_run(id);
        assert!(!m["body"].as_str().unwrap().contains("also failed"), "{id}: {}", m["body"]);
        assert_eq!(m["metadata"]["sameFailure"], json!([]), "{id}");
    }
    // Run 42 lists run 40 only: run 41 failed at another step, run 44 is another workflow.
    let m = by_run("42");
    let body = m["body"].as_str().unwrap();
    assert!(body.contains("The same job and step also failed in 1 other recent run(s) Core observed: run 40 attempt 1"), "{body}");
    assert!(body.contains("Web UI (typecheck, build, test 1/2) > Test files"), "{body}");
    assert!(body.ends_with("This result does not mean PR merge, review approval, or task completion."), "{body}");
    assert_eq!(m["metadata"]["sameFailure"].as_array().unwrap().len(), 1);
    assert_eq!(m["metadata"]["sameFailure"][0]["runKey"], "github:123:40:1");
    assert_eq!(m["metadata"]["sameFailure"][0]["at"], "2026-11-16T10:40:00Z");
    // Recorded once: the same attempt is known and a second record changes nothing.
    assert!(s.ci_failures_known("github:123:42:1").unwrap());
    assert!(!s.ci_failures_known("github:123:45:1").unwrap());
    s.ci_record_failures(&attempt(42, 9, "failure"), &[]).unwrap();
    let kept: String = s.db.read().unwrap().query_row("SELECT data FROM ci_run_failures WHERE run_id='github:123:42:1'", [], |r| r.get(0)).unwrap();
    assert!(kept.contains("Test files"));
}

#[test]
fn incomplete_conclusion_waits_and_large_terminal_mail_batches_drain_boundedly() {
    let (_dir, s) = setup();
    let sub = subscribe(&s, "a", "batch");
    let id = sub["watchId"].as_str().unwrap();
    observe(&s, id, vec![run(1, "completed", Value::Null)]);
    assert!(mail(&s, "a").is_empty());
    let mut runs = Vec::new();
    for n in 1..=105 {
        let mut r = run(n, "completed", json!("success"));
        r["id"] = json!(format!("github:123:42:{n}"));
        runs.push(r);
    }
    observe(&s, id, runs);
    let count = || {
        s.db.read()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM ci_notifications", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap()
    };
    assert_eq!(count(), 100);
    assert!(s.ci_flush_notifications().unwrap());
    assert_eq!(count(), 105);
    assert!(!s.ci_flush_notifications().unwrap());
}

#[test]
fn run_state_change_revalidates_only_its_jobs_cache_and_keeps_conditional_evidence() {
    let (_dir, s) = setup();
    let sub = subscribe(&s, "a", "jobs-cache");
    let id = sub["watchId"].as_str().unwrap();
    observe(&s, id, vec![run(1, "in_progress", Value::Null)]);
    let endpoint = "repos/o/r/actions/runs/42/attempts/1/jobs?per_page=100&page=1";
    let other = "repos/o/r/actions/runs/42/attempts/2/jobs?per_page=100&page=1";
    let cache = json!({"fetchedAt":1234,"etag":"jobs-running","value":{"jobs":[]}});
    s.ci_save_cache(endpoint, cache.clone()).unwrap();
    s.ci_save_cache(other, cache.clone()).unwrap();
    observe(&s, id, vec![run(1, "in_progress", Value::Null)]);
    assert_eq!(s.ci_cache(endpoint).unwrap().0.unwrap(), cache);
    observe(&s, id, vec![run(1, "completed", json!("success"))]);
    let revalidate = s.ci_cache(endpoint).unwrap().0.unwrap();
    assert_eq!(revalidate["fetchedAt"], 0);
    assert_eq!(revalidate["etag"], cache["etag"]);
    assert_eq!(revalidate["value"], cache["value"]);
    assert_eq!(s.ci_cache(other).unwrap().0.unwrap(), cache);
}

/// A controlled `gh`: `phase` picks GitHub's answer, every call is logged.
#[cfg(unix)]
fn lab(dir: &std::path::Path) -> Arc<Workspace> {
    use std::os::unix::fs::PermissionsExt;
    let fixture = r##"#!/usr/bin/python3
import json,sys,pathlib,re
root=pathlib.Path(__file__).parent
phase=(root/'phase').read_text()
ep=next(v for v in sys.argv if v.startswith(('repos/','repositories/')))
with (root/'requests').open('a') as f:f.write(ep+'\n')
if phase=='rate':
 print('HTTP/2.0 429 Too Many Requests\r\nRetry-After: 600\r\n\r\n')
 print('HTTP 429 rate limit',file=sys.stderr)
 sys.exit(1)
etag='"'+phase+'-'+ep+'"'
if 'If-None-Match: '+etag in sys.argv:
 print('HTTP/2.0 304 Not Modified\r\nEtag: '+etag+'\r\n\r\n')
 sys.exit(0)
sha=(re.search('head_sha=([0-9a-f]{40})',ep) or [None,'a'*40])[1]
done=phase in ('done','interval')
run={'id':42 if sha[0]=='a' else 43,'run_attempt':1,'head_sha':sha,'name':'CI','repository':{'id':123},'status':'completed' if done else 'in_progress','conclusion':'success' if done else None}
step='in_progress' if phase=='running' else 'completed'
if ep=='repositories/123':data={'id':123,'full_name':'o/r'}
elif '/pulls/7' in ep:data={'number':7,'base':{'repo':{'id':123}},'head':{'sha':'a'*40}}
elif re.search(r'/actions/runs/42/attempts/1$',ep):data=run
elif '/jobs' in ep:data={'total_count':1,'jobs':[{'id':1,'run_id':42,'run_attempt':1,'head_sha':'a'*40,'name':'Build','status':run['status'],'conclusion':run['conclusion'],'steps':[{'number':1,'name':'Compile','status':step,'conclusion':'success' if step=='completed' else None}]}]}
else:data={'total_count':1,'workflow_runs':[run]}
extra='X-Poll-Interval: 120\r\n' if phase=='interval' else ''
print('HTTP/2.0 200 OK\r\nEtag: '+etag+'\r\n'+extra+'\r\n'+json.dumps(data))
"##;
    let program = dir.join("gh-fixture");
    std::fs::write(&program, fixture).unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
    std::fs::write(dir.join("phase"), "running").unwrap();
    let mut ws = Workspace::new(dir.into(), "/workspace".into(), "unused".into()).unwrap();
    Arc::get_mut(&mut ws).unwrap().github.client.program = program.to_string_lossy().into();
    // No background monitor: each check below is the test's own.
    ws.ci.started.set(()).unwrap();
    ws
}
#[cfg(unix)]
fn requests(dir: &std::path::Path) -> Vec<String> {
    std::fs::read_to_string(dir.join("requests"))
        .unwrap_or_default()
        .lines()
        .map(str::to_owned)
        .collect()
}
/// Makes every cached GitHub answer `seconds` old.
fn age(ws: &Workspace, seconds: i64) {
    ws.store
        .db
        .write()
        .unwrap()
        .execute(
            "UPDATE ci_cache SET data=json_set(data,'$.fetchedAt',?1)",
            [chrono::Utc::now().timestamp() - seconds],
        )
        .unwrap();
}
fn next_poll(ws: &Workspace, watch: &str) -> i64 {
    ws.store
        .db
        .read()
        .unwrap()
        .query_row(
            "SELECT next_poll FROM ci_watches WHERE id=?1",
            [watch],
            |r| r.get::<_, i64>(0),
        )
        .unwrap()
        - chrono::Utc::now().timestamp()
}
fn failures(ws: &Workspace) -> i64 {
    ws.store
        .db
        .read()
        .unwrap()
        .query_row("SELECT failures FROM ci_watches", [], |r| r.get(0))
        .unwrap()
}
async fn ask(ws: &Arc<Workspace>, operation: &str, input: Value) -> Result<Value> {
    call(ws.clone(), None, operation.into(), input).await
}
fn until(answer: &Value) -> i64 {
    chrono::DateTime::parse_from_rfc3339(answer["retryAt"].as_str().unwrap())
        .unwrap()
        .timestamp()
        - chrono::Utc::now().timestamp()
}

#[cfg(unix)]
#[tokio::test]
async fn manual_refresh_asks_github_now_shares_answers_and_respects_github_limits() {
    let (dir, s) = setup();
    let sub = subscribe(&s, "a", "watch");
    let watch = sub["watchId"].as_str().unwrap().to_owned();
    drop(s);
    let ws = lab(dir.path());
    let phase = |p: &str| std::fs::write(dir.path().join("phase"), p).unwrap();
    let key = "github:123:42:1";
    let input = json!({"agentId":"a","runKey":key,"pages":1});
    assert!(tick(&ws).await.unwrap());
    assert!(
        (29..=31).contains(&next_poll(&ws, &watch)),
        "running runs are checked every 30 s"
    );
    let shown = ask(&ws, "ci_get", json!({"runKey":key})).await.unwrap();
    assert_eq!(
        shown["details"]["jobs"][0]["steps"][0]["status"],
        "in_progress"
    );

    // GitHub moves on within Yuzuno's cache period: a step finishes while
    // the run still runs. Listing and reading stay local; a refresh asks.
    phase("step");
    age(&ws, 20);
    let before = requests(dir.path()).len();
    let listed = ask(&ws, "ci_list", json!({})).await.unwrap();
    assert_eq!(listed["runs"][0]["rawStatus"], "in_progress");
    let cached = ask(&ws, "ci_get", json!({"runKey":key})).await.unwrap();
    assert_eq!(
        cached["details"]["jobs"][0]["steps"][0]["status"],
        "in_progress"
    );
    assert_eq!(
        requests(dir.path()).len(),
        before,
        "list and get never ask GitHub on their own here"
    );
    let fresh = ask(&ws, "ci_refresh", input.clone()).await.unwrap();
    assert_eq!(fresh["status"], "checked", "{fresh}");
    assert_eq!(fresh["run"]["rawStatus"], "in_progress");
    assert_eq!(
        fresh["details"][0]["jobs"][0]["steps"][0]["status"],
        "completed"
    );
    assert!(fresh["error"].is_null() && fresh["retryAt"].is_null());
    let asked = requests(dir.path())[before..].to_vec();
    assert_eq!(
        asked.len(),
        3,
        "pull, runs and jobs; the repository identity stays cached: {asked:?}"
    );
    assert!(asked.iter().any(|e| e.contains("/jobs?")));

    // Asked again within ten seconds: that answer, no new request.
    age(&ws, 3);
    let before = requests(dir.path()).len();
    let again = ask(&ws, "ci_refresh", input.clone()).await.unwrap();
    assert_eq!(again["status"], "recent", "{again}");
    assert_eq!(requests(dir.path()).len(), before);

    // Two windows at once: one set of reads answers both.
    age(&ws, 20);
    let before = requests(dir.path()).len();
    let (one, two) = tokio::join!(
        ask(&ws, "ci_refresh", input.clone()),
        ask(&ws, "ci_refresh", input.clone())
    );
    for answer in [one.unwrap(), two.unwrap()] {
        assert!(
            matches!(answer["status"].as_str(), Some("checked" | "recent")),
            "{answer}"
        );
        assert_eq!(
            answer["details"][0]["jobs"][0]["steps"][0]["status"],
            "completed"
        );
    }
    assert_eq!(
        requests(dir.path()).len() - before,
        3,
        "concurrent refreshes share one check"
    );

    // The run finishes: one mail however often it is refreshed.
    phase("done");
    age(&ws, 20);
    let done = ask(&ws, "ci_refresh", input.clone()).await.unwrap();
    assert_eq!(
        (done["status"].as_str(), done["run"]["status"].as_str()),
        (Some("checked"), Some("passed"))
    );
    assert!(
        (299..=301).contains(&next_poll(&ws, &watch)),
        "finished runs every five minutes"
    );
    age(&ws, 20);
    ask(&ws, "ci_refresh", input.clone()).await.unwrap();
    assert_eq!(mail(&ws.store, "a").len(), 1);

    // GitHub's poll interval wins over a manual refresh.
    phase("interval");
    age(&ws, 20);
    ask(&ws, "ci_refresh", input.clone()).await.unwrap();
    age(&ws, 30);
    let before = requests(dir.path()).len();
    let interval = ask(&ws, "ci_refresh", input.clone()).await.unwrap();
    assert_eq!(interval["status"], "github_interval", "{interval}");
    assert!((88..=91).contains(&until(&interval)), "{interval}");
    assert_eq!(requests(dir.path()).len(), before);
    // The run is checked anew, but its steps are still within GitHub's poll
    // interval: the answer says so rather than "checked" (R1).
    let now = chrono::Utc::now().timestamp();
    {
        let db = ws.store.db.write().unwrap();
        db.execute("UPDATE ci_cache SET data=json_set(data,'$.fetchedAt',?1,'$.pollSeconds',0) WHERE endpoint NOT LIKE '%/jobs?%'", [now - 60]).unwrap();
        db.execute("UPDATE ci_cache SET data=json_set(data,'$.fetchedAt',?1) WHERE endpoint LIKE '%/jobs?%'", [now - 30]).unwrap();
    }
    let before = requests(dir.path()).len();
    let steps = ask(&ws, "ci_refresh", input.clone()).await.unwrap();
    assert_eq!(steps["watches"][0]["status"], "checked", "{steps}");
    assert_eq!(steps["status"], "github_interval", "{steps}");
    assert!((88..=91).contains(&until(&steps)), "{steps}");
    let asked = requests(dir.path())[before..].to_vec();
    assert!(
        !asked.is_empty() && asked.iter().all(|e| !e.contains("/jobs?")),
        "{asked:?}"
    );

    // Rate limited: the shared cooldown holds, the last observation stays,
    // and the watch's own schedule and failure count are untouched.
    phase("rate");
    ws.store
        .db
        .write()
        .unwrap()
        .execute(
            "UPDATE ci_cache SET data=json_set(data,'$.fetchedAt',?1,'$.pollSeconds',0)",
            [chrono::Utc::now().timestamp() - 60],
        )
        .unwrap();
    let scheduled = next_poll(&ws, &watch);
    let before = requests(dir.path()).len();
    let limited = ask(&ws, "ci_refresh", input.clone()).await.unwrap();
    assert_eq!(limited["status"], "cooldown", "{limited}");
    assert!(
        limited["error"].as_str().unwrap().contains("rate_limited"),
        "{limited}"
    );
    assert!(until(&limited) >= 590, "Retry-After: 600");
    assert_eq!(requests(dir.path()).len() - before, 1);
    let listed = ask(&ws, "ci_list", json!({})).await.unwrap();
    assert_eq!(listed["runs"][0]["status"], "passed");
    assert!(listed["cooldownUntil"].is_string());
    assert!((scheduled - 1..=scheduled).contains(&next_poll(&ws, &watch)));
    assert_eq!(failures(&ws), 0);
    let still = ask(&ws, "ci_refresh", input.clone()).await.unwrap();
    assert_eq!(still["status"], "cooldown");
    assert_eq!(
        requests(dir.path()).len() - before,
        1,
        "no call while cooling down"
    );
    ws.store
        .db
        .write()
        .unwrap()
        .execute("UPDATE ci_control SET cooldown=0", [])
        .unwrap();
    phase("done");

    // A paused watch is not resumed, a stopped one not renewed, and an
    // unknown run is refused. A known historical run still gets one exact read.
    let before = requests(dir.path()).len();
    let set_failures = |n: i64| {
        ws.store
            .db
            .write()
            .unwrap()
            .execute("UPDATE ci_watches SET failures=?1", [n])
            .unwrap()
    };
    set_failures(8);
    let paused = ask(&ws, "ci_refresh", input.clone()).await.unwrap();
    assert_eq!(
        (
            paused["status"].as_str(),
            paused["paused"].as_u64(),
            paused["runWatched"].as_bool()
        ),
        (Some("checked"), Some(1), Some(false))
    );
    assert_eq!(failures(&ws), 8);
    set_failures(0);
    let subscription = |ws: &Workspace| {
        ws.store
            .db
            .read()
            .unwrap()
            .query_row("SELECT active,expires FROM ci_subscriptions", [], |r| {
                Ok((r.get::<_, bool>(0)?, r.get::<_, i64>(1)?))
            })
            .unwrap()
    };
    ws.store
        .ci_unsubscribe(Some("a"), sub["id"].as_str().unwrap())
        .unwrap();
    let stopped = subscription(&ws);
    let gone = ask(&ws, "ci_refresh", input.clone()).await.unwrap();
    assert!(
        matches!(gone["status"].as_str(), Some("checked" | "recent")),
        "{gone}"
    );
    assert_eq!(gone["runWatched"], false);
    assert_eq!(subscription(&ws), stopped);
    assert!(!stopped.0);
    let unknown = ask(&ws, "ci_refresh", json!({"runKey":"github:123:999:1"}))
        .await
        .unwrap_err();
    assert!(unknown.to_string().contains("not found"), "{unknown}");
    assert_eq!(
        requests(dir.path()).len(),
        before + 2,
        "one exact attempt and its jobs, shared after stopping"
    );
    assert_eq!(mail(&ws.store, "a").len(), 1);
}

#[cfg(unix)]
#[tokio::test]
async fn scheduler_takes_due_watches_in_turn_at_the_running_cadence() {
    let (dir, s) = setup();
    let first = subscribe(&s, "a", "first");
    let mut other = input("second");
    other.expected_sha = "b".repeat(40);
    let repository = crate::github::client::Repository {
        id: 123,
        full_name: "o/r".into(),
    };
    let second = s
        .ci_subscribe(Some("a"), other, repository, "pull", 7)
        .unwrap();
    drop(s);
    let ws = lab(dir.path());
    // Both are due: one per tick, in order, with no idle beat between them.
    assert!(tick(&ws).await.unwrap());
    assert!(tick(&ws).await.unwrap());
    assert!(!tick(&ws).await.unwrap());
    for w in [&first, &second] {
        assert!((29..=31).contains(&next_poll(&ws, w["watchId"].as_str().unwrap())));
    }
    let asked = requests(dir.path());
    assert_eq!(
        asked.iter().filter(|e| e.contains("/pulls/7")).count(),
        1,
        "the PR read is shared: {asked:?}"
    );
    assert_eq!(asked.iter().filter(|e| e.contains("head_sha=")).count(), 2);
    let now = chrono::Utc::now().timestamp();
    let due = ws.store.ci_next_due().unwrap().unwrap();
    assert!((29..=31).contains(&(due - now)));
    assert_eq!(idle(Some(due), now), Duration::from_secs(10));
    assert_eq!(idle(Some(now + 3), now), Duration::from_secs(3));
    assert_eq!(idle(Some(now - 5), now), Duration::from_secs(1));
    assert_eq!(idle(None, now), Duration::from_secs(10));
    // A run's refresh checks only that run's watches, with or without a
    // view; without a run, the view's (R1).
    age(&ws, 20);
    let before = requests(dir.path()).len();
    for input in [
        json!({"runKey":"github:123:42:1"}),
        json!({"agentId":"a","runKey":"github:123:42:1"}),
    ] {
        let answer = ask(&ws, "ci_refresh", input).await.unwrap();
        let checked: Vec<_> = answer["watches"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|o| o["watchId"].as_str())
            .collect();
        assert_eq!(checked, [first["watchId"].as_str().unwrap()], "{answer}");
    }
    let asked = requests(dir.path())[before..].to_vec();
    assert!(
        !asked.is_empty() && asked.iter().all(|e| !e.contains(&"b".repeat(40))),
        "{asked:?}"
    );
    let view = ask(&ws, "ci_refresh", json!({"agentId":"a"}))
        .await
        .unwrap();
    assert_eq!(view["watches"].as_array().unwrap().len(), 2, "{view}");
    // A cooldown holds the next check back.
    ws.store.ci_cooldown(now + 120).unwrap();
    assert_eq!(ws.store.ci_next_due().unwrap(), Some(now + 120));
}

fn task_patch(s: &Store, task: &str, patch: Value, request: &str) {
    let current = s
        .collaboration_call(None, "task_get", json!({"taskId":task}))
        .unwrap();
    s.collaboration_call(None, "task_update", json!({"taskId":task,"expectedVersion":current["task"]["version"],"requestId":request,"patch":patch})).unwrap();
}
#[test]
fn terminal_task_reclaims_watch_slots_without_stopping_other_tasks_or_agents() {
    let (_d, s) = setup();
    for number in 1..=50 {
        let mut q = input(&format!("target-{number}"));
        q.url = format!("https://github.com/o/r/pull/{number}");
        s.ci_subscribe(
            Some("a"),
            q,
            crate::github::client::Repository {
                id: 123,
                full_name: "o/r".into(),
            },
            "pull",
            number,
        )
        .unwrap();
    }
    let mut shared = input("shared");
    shared.task_id = "T-2".into();
    let other = s
        .ci_subscribe(
            Some("b"),
            shared.clone(),
            crate::github::client::Repository {
                id: 123,
                full_name: "o/r".into(),
            },
            "pull",
            7,
        )
        .unwrap();
    let mut extra = input("extra");
    extra.task_id = "T-2".into();
    assert!(
        s.ci_subscribe(
            Some("b"),
            extra.clone(),
            crate::github::client::Repository {
                id: 123,
                full_name: "o/r".into()
            },
            "pull",
            51
        )
        .unwrap_err()
        .to_string()
        .contains("50 distinct")
    );
    task_patch(&s, "T-1", json!({"status":"done"}), "close");
    let mine = s.ci_list(Some("a"), None, None).unwrap();
    assert_eq!(mine["subscriptions"].as_array().unwrap().len(), 50);
    assert!(
        mine["subscriptions"]
            .as_array()
            .unwrap()
            .iter()
            .all(|sub| sub["active"] == false && sub["closure"]["reason"] == "task_completed")
    );
    assert_eq!(
        s.ci_previous(Some("b"), &shared).unwrap().unwrap()["active"],
        true
    );
    s.ci_subscribe(
        Some("b"),
        extra,
        crate::github::client::Repository {
            id: 123,
            full_name: "o/r".into(),
        },
        "pull",
        51,
    )
    .unwrap();
    observe(
        &s,
        other["watchId"].as_str().unwrap(),
        vec![run(1, "completed", json!("success"))],
    );
    assert!(mail(&s, "a").is_empty());
    assert_eq!(mail(&s, "b").len(), 1);
}
#[test]
fn post_merge_run_survives_task_close_and_resubscribe_needs_fresh_evidence() {
    let (dir, s) = setup();
    let mut q = input("main-run");
    q.url = "https://github.com/o/r/actions/runs/42".into();
    let sub = s
        .ci_subscribe(
            Some("a"),
            q.clone(),
            crate::github::client::Repository {
                id: 123,
                full_name: "o/r".into(),
            },
            "run",
            42,
        )
        .unwrap();
    let wid = sub["watchId"].as_str().unwrap();
    observe(&s, wid, vec![run(1, "in_progress", Value::Null)]);
    task_patch(&s, "T-1", json!({"status":"done"}), "close");
    assert_eq!(
        s.ci_previous(Some("a"), &q).unwrap().unwrap()["active"],
        true
    );
    observe_after_request(&s, wid, vec![run(1, "completed", json!("success"))]);
    assert_eq!(mail(&s, "a").len(), 1);
    let closed = s.ci_previous(Some("a"), &q).unwrap().unwrap();
    assert_eq!(closed["active"], false);
    assert_eq!(closed["closure"]["reason"], "verification_completed");
    drop(s);
    let s = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    s.ci_flush_notifications().unwrap();
    assert_eq!(
        s.ci_previous(Some("a"), &q).unwrap().unwrap()["closure"],
        closed["closure"]
    );
    // Replaying the old request has no renewal side effect, even on a done task.
    let replay = s
        .ci_subscribe(
            Some("a"),
            q.clone(),
            crate::github::client::Repository {
                id: 123,
                full_name: "o/r".into(),
            },
            "run",
            42,
        )
        .unwrap();
    assert_eq!(replay["active"], false);
    assert_eq!(replay["expiresAt"], closed["expiresAt"]);
    // A fresh request keeps the same subscription and notification receipts.
    // Make the cached observation unambiguously older than this new request.
    s.db.write()
        .unwrap()
        .execute(
            "UPDATE ci_watches SET data=json_set(data,'$.observedAt','2000-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
    q.request_id = "rerun".into();
    let renewed = s
        .ci_subscribe(
            Some("a"),
            q.clone(),
            crate::github::client::Repository {
                id: 123,
                full_name: "o/r".into(),
            },
            "run",
            42,
        )
        .unwrap();
    assert_eq!(renewed["id"], closed["id"]);
    s.ci_flush_notifications().unwrap();
    assert_eq!(
        s.ci_previous(Some("a"), &q).unwrap().unwrap()["active"],
        true
    );
    observe(&s, wid, vec![run(2, "in_progress", Value::Null)]);
    observe_after_request(&s, wid, vec![run(2, "completed", json!("failure"))]);
    observe_after_request(&s, wid, vec![run(2, "completed", json!("failure"))]);
    assert_eq!(mail(&s, "a").len(), 2);
    assert_eq!(
        s.ci_previous(Some("a"), &q).unwrap().unwrap()["active"],
        false
    );
    assert_eq!(
        s.ci_list(None, None, None).unwrap()["runs"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}
#[test]
fn legacy_cleanup_preserves_closed_reasons_and_explicit_request_replay() {
    for patch in [json!({"status":"cancelled"}), json!({"archived":true})] {
        let (dir, s) = setup();
        let sub = subscribe(&s, "a", "legacy");
        // Simulate old-version rows and task closure without a lifecycle hook.
        s.db.write()
            .unwrap()
            .execute("DELETE FROM ci_interests", [])
            .unwrap();
        let (path, value) = if patch["archived"] == true {
            ("$.archivedAt", crate::model::now())
        } else {
            ("$.status", "cancelled".into())
        };
        s.db.write()
            .unwrap()
            .execute(
                "UPDATE collaboration_tasks SET data=json_set(data,?1,?2) WHERE seq=1",
                rusqlite::params![path, value],
            )
            .unwrap();
        drop(s);
        let s = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
        s.ci_flush_notifications().unwrap();
        let closed = s.ci_previous(Some("a"), &input("legacy")).unwrap().unwrap();
        assert_eq!(closed["active"], false);
        assert_eq!(closed["id"], sub["id"]);
        assert_eq!(
            closed["closure"]["reason"],
            if patch["archived"] == true {
                "task_archived"
            } else {
                "task_cancelled"
            }
        );
        s.ci_unsubscribe(Some("a"), closed["id"].as_str().unwrap())
            .unwrap();
        s.ci_flush_notifications().unwrap();
        assert_eq!(
            s.ci_previous(Some("a"), &input("legacy")).unwrap().unwrap()["closure"],
            closed["closure"]
        );
    }
}

// Model a later remote answer without sleeping or relying on wall-clock races.
fn observe_after_request(s: &Store, watch: &str, runs: Vec<Value>) {
    let mut observation = seen(runs, Some("a".repeat(40)));
    observation.checked = chrono::Utc::now().timestamp() + 1;
    s.ci_observe(watch, Ok(observation)).unwrap();
}
#[test]
fn renewal_in_same_second_cannot_close_on_cached_terminal_evidence() {
    let (_dir, s) = setup();
    let mut q = input("specific-run");
    q.url = "https://github.com/o/r/actions/runs/42".into();
    let sub = s
        .ci_subscribe(
            Some("a"),
            q.clone(),
            crate::github::client::Repository {
                id: 123,
                full_name: "o/r".into(),
            },
            "run",
            42,
        )
        .unwrap();
    let wid = sub["watchId"].as_str().unwrap();
    task_patch(&s, "T-1", json!({"status":"done"}), "done");
    observe_after_request(&s, wid, vec![run(1, "completed", json!("success"))]);
    assert_eq!(
        s.ci_previous(Some("a"), &q).unwrap().unwrap()["active"],
        false
    );
    q.request_id = "renew-in-same-second".into();
    let renewed = s
        .ci_subscribe(
            Some("a"),
            q.clone(),
            crate::github::client::Repository {
                id: 123,
                full_name: "o/r".into(),
            },
            "run",
            42,
        )
        .unwrap();
    let epoch = chrono::Utc::now().timestamp();
    let opened = chrono::DateTime::from_timestamp(epoch, 900_000_000)
        .unwrap()
        .to_rfc3339();
    s.db.write().unwrap().execute("UPDATE ci_interests SET data=json_set(data,'$.openedAt',?1) WHERE active=1 AND subscription_id=?2",rusqlite::params![opened,renewed["id"].as_str()]).unwrap();
    s.db.write()
        .unwrap()
        .execute(
            "UPDATE ci_watches SET data=json_set(data,'$.observedAt',?1) WHERE id=?2",
            rusqlite::params![super::stamp(epoch), wid],
        )
        .unwrap();
    s.ci_flush_notifications().unwrap();
    assert_eq!(
        s.ci_previous(Some("a"), &q).unwrap().unwrap()["active"],
        true
    );
    assert_eq!(mail(&s, "a").len(), 1);
    let mut newer = seen(
        vec![run(2, "completed", json!("success"))],
        Some("a".repeat(40)),
    );
    newer.checked = epoch + 1;
    s.ci_observe(wid, Ok(newer)).unwrap();
    assert_eq!(
        s.ci_previous(Some("a"), &q).unwrap().unwrap()["active"],
        false
    );
    assert_eq!(mail(&s, "a").len(), 2);
}

/// T-131, YN-69 S5: the watched commit is a full SHA, or for a PR or run at
/// least its first 7 hexadecimal characters; a shorter one is refused with
/// how to get it, before anything is watched. A commit URL names its own.
#[tokio::test]
async fn an_abbreviated_expected_sha_is_refused_with_how_to_get_the_full_one() {
    let dir = tempfile::tempdir().unwrap();
    let ws = Workspace::new(dir.path().into(), "/workspace".into(), "unused".into()).unwrap();
    let error = ask(&ws, "ci_subscribe", json!({"requestId":"watch","taskId":"T-1",
        "url":"https://github.com/o/r/pull/1","expectedSha":"e635e5"})).await.unwrap_err().to_string();
    assert!(error.starts_with("expectedSha must be a full commit SHA, or for a PR or run its first 7 or more hexadecimal characters; got 6 characters."), "{error}");
    assert!(error.contains("git rev-parse"), "{error}");
    let missing = ask(&ws, "ci_subscribe", json!({"requestId":"watch2","taskId":"T-1",
        "url":"https://github.com/o/r/pull/1"})).await.unwrap_err().to_string();
    assert!(missing.contains("expectedSha") && missing.contains("PR"), "{missing}");
    let tool = tool_definitions().into_iter().find(|tool| tool["name"] == "ci_subscribe").unwrap();
    assert_eq!(tool["inputSchema"]["properties"]["expectedSha"]["pattern"], "^[0-9a-fA-F]{7,40}$");
    assert!(!tool["inputSchema"]["required"].as_array().unwrap().contains(&json!("expectedSha")), "a commit URL names its commit");
}

/// YN-69 S5: a PR watch takes the first 7 or more hexadecimal characters of
/// the PR's head, matched against the head Core reads now and watched in
/// full; another prefix names the head in full. A commit watch needs no
/// expectedSha: its URL names the commit.
#[cfg(unix)]
#[tokio::test]
async fn a_pr_watch_takes_a_prefix_of_its_head_and_a_commit_watch_needs_no_sha() {
    use std::os::unix::fs::PermissionsExt;
    let (dir, s) = setup();
    drop(s);
    let program = dir.path().join("gh-fixture");
    std::fs::write(&program, r##"#!/usr/bin/python3
import json,sys
ep=next(v for v in sys.argv if v.startswith(('repos/','repositories/')))
head='ab12cd34'+'e'*32
if ep=='repos/o/r':data={'id':123,'full_name':'o/r'}
elif ep.endswith('/pulls/7'):data={'number':7,'base':{'repo':{'id':123}},'head':{'sha':head}}
elif '/git/commits/' in ep:data={'sha':ep.rsplit('/',1)[1]}
else:
 print('HTTP/2.0 404 Not Found\r\n\r\n{}')
 print('HTTP 404',file=sys.stderr)
 sys.exit(1)
print('HTTP/2.0 200 OK\r\nEtag: "x"\r\n\r\n'+json.dumps(data))
"##).unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
    let mut ws = Workspace::new(dir.path().into(), "/workspace".into(), "unused".into()).unwrap();
    Arc::get_mut(&mut ws).unwrap().github.client.program = program.to_string_lossy().into();
    let head = format!("ab12cd34{}", "e".repeat(32));
    let watched = ask(&ws, "ci_subscribe", json!({"requestId":"p","taskId":"T-1","agentId":"a",
        "url":"https://github.com/o/r/pull/7","expectedSha":"AB12CD3"})).await.unwrap();
    assert_eq!(watched["watch"]["expectedSha"], json!(head), "the full head Core read: {watched}");
    // A lost-reply retry of the same request, its prefix and all, is the same subscription.
    let again = ask(&ws, "ci_subscribe", json!({"requestId":"p","taskId":"T-1","agentId":"a",
        "url":"https://github.com/o/r/pull/7","expectedSha":"AB12CD3"})).await.unwrap();
    assert_eq!(again["id"], watched["id"], "a retry is the subscription it made: {again}");
    let full = ask(&ws, "ci_subscribe", json!({"requestId":"p","taskId":"T-1","agentId":"a",
        "url":"https://github.com/o/r/pull/7","expectedSha":head})).await.unwrap_err().to_string();
    assert!(full.contains("idempotency_conflict"), "another request under its requestId is refused: {full}");
    let other = ask(&ws, "ci_subscribe", json!({"requestId":"q","taskId":"T-1","agentId":"a",
        "url":"https://github.com/o/r/pull/7","expectedSha":"ab12cd35"})).await.unwrap_err().to_string();
    assert!(other.contains("PR head changed") && other.contains(&head), "names the PR's head in full: {other}");
    let merge = "f".repeat(40);
    let commit = ask(&ws, "ci_subscribe", json!({"requestId":"c","taskId":"T-1","agentId":"a",
        "url":format!("https://github.com/o/r/commit/{merge}"),"branch":"main","event":"push"})).await.unwrap();
    assert_eq!(commit["watch"]["expectedSha"], json!(merge), "{commit}");
    let replay = ask(&ws, "ci_subscribe", json!({"requestId":"c","taskId":"T-1","agentId":"a",
        "url":format!("https://github.com/o/r/commit/{merge}"),"branch":"main","event":"push"})).await.unwrap();
    assert_eq!(replay["id"], commit["id"], "{replay}");
}
/// T-36: an executor's release stops its own CI watches, closed as
/// `executor_released`, what they observed kept; another Agent's stay. A
/// delivery round of its flow on the same subscription keeps its interest,
/// so the flow, which the release waits for, still sees CI (#635 R1 8c63e739).
#[test]
fn a_release_stops_the_executors_own_subscriptions_and_no_one_elses() {
    let (_dir, s) = setup();
    let mine = subscribe(&s, "a", "mine");
    let theirs = subscribe(&s, "b", "theirs");
    let expires = chrono::Utc::now().timestamp() + 3600;
    lifecycle::register(&s.db.write().unwrap(), mine["id"].as_str().unwrap(), "delivery:flow-1:1", "agent:a", "flow-ci", expires).unwrap();
    assert!(crate::executor_archiving::begin(&s, "a", "user").unwrap(), "the release begins");
    let read = |id: &Value| {
        s.ci_list(None, None, None).unwrap()["subscriptions"].as_array().unwrap().iter()
            .find(|sub| sub["id"] == *id).cloned().unwrap()
    };
    let after = read(&mine["id"]);
    let interests = after["interests"].as_array().unwrap();
    let manual = interests.iter().find(|i| i["owner"] == "manual").unwrap();
    assert_eq!((manual["active"].clone(), manual["closure"]["reason"].clone()), (json!(false), json!("executor_released")),
        "the executor's own watch stops: {after}");
    let flow = interests.iter().find(|i| i["owner"] == "delivery:flow-1:1").unwrap();
    assert_eq!(flow["active"], true, "its delivery flow's interest stays with the flow: {after}");
    assert_eq!(after["active"], true, "so the subscription goes on for the flow");
    assert_eq!(read(&theirs["id"])["active"], true, "another Agent's watch goes on");
}
/// YN-193: GitHub starts no pull_request workflow for a PR with merge
/// conflicts. A watched PR head GitHub reports as conflicting, with no run on
/// it, says so once to each subscription and is read less often; GitHub
/// still computing, a head with a run, an older head or a merged PR says
/// nothing of the kind.
#[test]
fn a_conflicting_pr_head_without_runs_says_so_once_to_each_subscription() {
    let pr = |mergeable: Value, state: &str| {
        json!({"baseSha":"c".repeat(40),"baseBranch":"main","state":"open","merged":false,"mergeable":mergeable,"mergeableState":state})
    };
    let observed = |pr: Value, runs: Vec<Value>, head: &str| Observed { pr: Some(pr), ..seen(runs, Some(head.repeat(40))) };
    let state = |s: &Store, sub: &Value| {
        s.ci_list(None, None, None).unwrap()["subscriptions"].as_array().unwrap().iter()
            .find(|row| row["id"] == sub["id"]).unwrap()["watch"]["state"].clone()
    };
    let conflicts = |s: &Store, agent: &str| mail(s, agent).into_iter().filter(|m| m["metadata"]["status"] == "conflicting").collect::<Vec<_>>();

    let (_dir, s) = setup();
    let a = subscribe(&s, "a", "watch");
    subscribe(&s, "b", "watch");
    let w = a["watchId"].as_str().unwrap().to_owned();
    // GitHub is still computing whether it can merge: nothing is decided.
    s.ci_observe(&w, Ok(observed(pr(Value::Null, "unknown"), vec![], "a"))).unwrap();
    assert_eq!(state(&s, &a), "watching");
    assert!(conflicts(&s, "a").is_empty());
    // Conflicting, no run: one mail to each subscription, however often seen.
    s.ci_observe(&w, Ok(observed(pr(json!(false), "dirty"), vec![], "a"))).unwrap();
    s.ci_observe(&w, Ok(observed(pr(json!(false), "dirty"), vec![], "a"))).unwrap();
    assert_eq!(state(&s, &a), "conflicting");
    let told = conflicts(&s, "a");
    assert_eq!(told.len(), 1, "{told:?}");
    assert_eq!(conflicts(&s, "b").len(), 1);
    let m = &told[0];
    assert_eq!((m["sender"]["kind"].clone(), m["metadata"]["kind"].clone(), m["metadata"]["prNumber"].clone()), (json!("system"), json!("ci"), json!(7)));
    let body = m["body"].as_str().unwrap();
    assert!(body.contains("conflicts with its base main at the watched head aaaa"), "{body}");
    assert!(body.contains("no pull_request CI run of this head is expected"), "{body}");
    // It is read as a commit waiting for its first run is: after an hour of
    // waiting, every ten minutes, not every 30 seconds for seven days.
    let earlier = super::stamp(chrono::Utc::now().timestamp() - 7200);
    {
        let db = s.db.write().unwrap();
        db.execute("UPDATE ci_watches SET data=json_set(data,'$.createdAt',?2) WHERE id=?1", rusqlite::params![w, earlier]).unwrap();
        db.execute("UPDATE ci_interests SET data=json_set(data,'$.openedAt',?1)", [&earlier]).unwrap();
    }
    s.ci_observe(&w, Ok(observed(pr(json!(false), "dirty"), vec![], "a"))).unwrap();
    let due: i64 = s.db.read().unwrap().query_row("SELECT next_poll FROM ci_watches WHERE id=?1", [&w], |r| r.get(0)).unwrap();
    assert!(due - chrono::Utc::now().timestamp() > 500, "conflicting is read every ten minutes after an hour: {due}");
    // A run on the head (a push workflow, say): watching again, no new notice.
    s.ci_observe(&w, Ok(observed(pr(json!(false), "dirty"), vec![run(1, "in_progress", Value::Null)], "a"))).unwrap();
    assert_eq!(state(&s, &a), "watching");
    assert_eq!(conflicts(&s, "a").len(), 1);

    // An older head, or a PR GitHub already merged, is never told so.
    let (_dir, s) = setup();
    let a = subscribe(&s, "a", "watch");
    let w = a["watchId"].as_str().unwrap().to_owned();
    s.ci_observe(&w, Ok(observed(pr(json!(false), "dirty"), vec![], "b"))).unwrap();
    assert_eq!(state(&s, &a), "older_commit");
    let merged = json!({"baseSha":"c".repeat(40),"baseBranch":"main","state":"closed","merged":true,"mergeable":false,"mergeableState":"dirty"});
    assert!(!lifecycle::conflicting(&merged));
    assert!(lifecycle::conflicting(&pr(json!(false), "unknown")) && lifecycle::conflicting(&pr(json!(true), "dirty")));
    assert!(!lifecycle::conflicting(&pr(json!(true), "blocked")));
    assert!(conflicts(&s, "a").is_empty());
}
