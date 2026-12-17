//! YN-285: what a submit's answer says of its mail (`whenDone`), new or
//! replayed, and the list a Claude Agent's bridge refuses waits by.
use super::runs::{self, Prepared, RunSubmit};
use super::waits::{when_done_job, when_done_run};
use super::*;
use crate::{model::AgentDetail, store::Store};

fn setup() -> (tempfile::TempDir, Arc<Store>) {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(Store::open(&dir.path().join("workspace.sqlite")).unwrap());
    for id in ["a", "b"] {
        let agent: AgentDetail = serde_json::from_value(json!({"agent":{"id":id,"name":format!("Agent {id}"),"cwd":"/workspace","model":"test",
            "color":"sage","status":"idle","createdAt":"now","updatedAt":"now","unreadCount":0,"pendingCount":0,"lastSeq":0,"reviewedSeq":0},
            "turns":[],"pending":[],"artifacts":[]})).unwrap();
        store.insert(&agent).unwrap();
    }
    store.collaboration_call(None, "task_create", json!({"requestId":"task","title":"Training outcome","status":"doing"})).unwrap();
    (dir, store)
}
fn machine() -> Value {
    json!({"id":"local-test","name":"test","suggestedBudget":{"cpuMillis":4000,"memoryMiB":4096,"swapMiB":0}})
}
fn job(s: &Store, actor: &str, request: &str) -> Value {
    let input: Submit = serde_json::from_value(json!({"requestId":request,"taskId":"T-1","name":"train","cwd":"/workspace",
        "argv":["/usr/bin/true"],"resources":{"cpuMillis":500,"memoryMiB":128,"swapMiB":0},
        "artifacts":[{"path":"checks/out.json","format":"json"}],"outputs":["logs/train.log"]})).unwrap();
    s.create_job(Some(actor), input, json!({"cwd":"/workspace"}), machine(), json!({"bootId":"boot"})).unwrap()
}
fn run_input(request: &str) -> RunSubmit {
    serde_json::from_value(json!({"requestId":request,"taskId":"T-1","name":"G0","stages":[{"key":"g0","cwd":"/workspace",
        "argv":["/usr/bin/true"],"resources":{"cpuMillis":200,"memoryMiB":64,"swapMiB":0},
        "artifacts":[{"path":"checks/test_r52.json","format":"json"}]}]})).unwrap()
}
fn run(s: &Store, request: &str) -> Value {
    let input = run_input(request);
    let prepared = input.stages.iter().map(|stage| {
        let submit = input.submit(stage);
        let snapshot = json!({"cwd":"/workspace","git":{"head":"abc"},"files":[]});
        let identity = runs::spec_identity(&submit, &snapshot, stage.needs());
        Prepared { submit, snapshot, identity, reuse: None, guard_exclude: vec![], remote_capability: None }
    }).collect();
    s.create_run(Some("a"), input, prepared, machine(), json!({"bootId":"boot"})).unwrap()
}
fn mail(s: &Store) -> Vec<Value> {
    s.collaboration_call(Some("a"), "peer_read", json!({"limit":50})).unwrap()["messages"].as_array().unwrap().clone()
}

#[test]
fn a_jobs_answer_says_who_core_mails_when_and_what_to_do_meanwhile_new_or_replayed() {
    let (_dir, s) = setup();
    let new = job(&s, "a", "train");
    let id = new["id"].as_str().unwrap();
    let said = when_done_job(&new, Some("a"));
    for part in ["When this Job ends (succeeded, failed, cancelled or another end), Core mails you its outcome.",
        "does not enter a turn while it runs: it starts your next turn once you are idle", "no Shell, Monitor, sleep or polling",
        "With no other independent work now, end this turn", &format!("job_get(jobId={id})"), "job_run_submit"] {
        assert!(said.contains(part), "{part} in {said}");
    }
    // A lost reply's retry is the same Job, told the same: it sends nothing.
    let replay = job(&s, "a", "train");
    assert_eq!(replay["id"], new["id"]);
    assert_eq!(when_done_job(&replay, Some("a")), said);
    assert!(mail(&s).is_empty(), "an answer is no mail");
    // Read by someone else (the Jobs panel): the Agent it mails, no advice for a turn.
    let other = when_done_job(&new, None);
    assert!(other.contains("Core mails Agent Agent a (a) its outcome") && other.contains("starts Agent Agent a (a)'s next turn"), "{other}");
    assert!(!other.contains("end this turn"), "{other}");
    // Ended before the retry: its mail was written once, and the retry says so.
    s.request_job_cancel(Some("a"), id).unwrap();
    let ended = job(&s, "a", "train");
    assert_eq!(ended["status"], "cancelled");
    assert_eq!(when_done_job(&ended, Some("a")),
        format!("This Job already ended (cancelled) and Core mailed you its outcome. Read job_get(jobId={id}); no other mail comes for this answer."));
    assert_eq!(mail(&s).len(), 1);
}

#[test]
fn a_runs_answer_lists_the_mails_still_to_come_or_the_one_it_sent() {
    let (_dir, s) = setup();
    let new = run(&s, "g0");
    let id = new["id"].as_str().unwrap();
    let said = when_done_run(&new, Some("a"));
    for part in ["Core mails you about this run: once when it succeeds or its cancellation completes",
        "when a stage ends without success and without a declared retry", "when a waitForAnalysis stage waits for job_run_decide",
        "(afterRuns)", "end this turn", &format!("job_run_get(runId={id})"), "a run with afterRuns naming it"] {
        assert!(said.contains(part), "{part} in {said}");
    }
    let replay = s.previous_run(Some("a"), &run_input("g0")).unwrap().expect("the same run");
    assert_eq!(replay["id"], new["id"]);
    assert_eq!(when_done_run(&replay, Some("a")), said);
    s.request_run_cancel(Some("a"), id).unwrap();
    let ended = s.previous_run(Some("a"), &run_input("g0")).unwrap().unwrap();
    assert_eq!(ended["status"], "cancelled");
    assert_eq!(when_done_run(&ended, Some("a")),
        format!("This run already ended (cancelled) and Core mailed you its outcome. Read job_run_get(runId={id}); no other mail comes for this answer."));
    // Stopped and waiting for its Agent, or for its analysis decision.
    let mut stopped = ended.clone();
    stopped["status"] = json!("failed");
    assert!(when_done_run(&stopped, Some("a")).starts_with("This run is stopped (failed): nothing more of it starts on its own, and Core mailed you why."));
    stopped["status"] = json!("waiting_analysis");
    assert!(when_done_run(&stopped, Some("a")).contains("Core mailed you its gate"));
}

#[test]
fn an_agents_list_has_its_own_unfinished_jobs_and_their_files_only() {
    let (_dir, s) = setup();
    let train = job(&s, "a", "train");
    let others = job(&s, "b", "theirs");
    let ended = job(&s, "a", "ended");
    s.request_job_cancel(Some("a"), ended["id"].as_str().unwrap()).unwrap();
    let served = job(&s, "a", "served");
    s.db.write().unwrap().execute("UPDATE local_jobs SET data=json_set(data,'$.service',json('{\"serviceId\":\"s\"}')) WHERE id=?1",
        [served["id"].as_str().unwrap()]).unwrap();
    let g0 = run(&s, "g0");
    let stage = g0["stages"][0]["attempts"][0]["id"].clone();
    assert_eq!(s.job_waits("a").unwrap(), json!([
        {"id":train["id"],"name":"train","status":"queued","cwd":"/workspace","files":["/workspace/checks/out.json","/workspace/logs/train.log"]},
        {"id":stage,"name":s.job(stage.as_str().unwrap()).unwrap()["name"],"status":"queued","cwd":"/workspace",
            "files":["/workspace/checks/test_r52.json"],"runId":g0["id"],"stage":"g0"},
    ]), "not the ended Job, nor the service, nor Agent b's");
    assert_eq!(s.job_waits("b").unwrap().as_array().unwrap().iter().map(|j| j["id"].clone()).collect::<Vec<_>>(), [others["id"].clone()]);
}

#[test]
fn a_jobs_files_count_only_where_the_agents_own_shell_finds_them_by_that_path() {
    use super::waits::files_reachable;
    let host = json!({});
    let this_mac = json!({"executor":{"kind":"mac","machineId":"mac"}});
    let ssh = json!({"executor":{"kind":"ssh","machineId":"m1"}});
    let windows = json!({"executor":{"kind":"windows","machineId":"windows"}});
    assert!(files_reachable(&host, None) && files_reachable(&this_mac, None));
    assert!(!files_reachable(&ssh, None) && !files_reachable(&windows, None));
    assert!(files_reachable(&ssh, Some("m1")));
    for (job, machine) in [(&ssh, "m2"), (&host, "m1"), (&this_mac, "m1"), (&windows, "m1")] {
        assert!(!files_reachable(job, Some(machine)), "{job} for an Agent on {machine}");
    }
}

/// Through job_submit and job_run_submit themselves (Linux host helper): the
/// answer and its replay carry whenDone, and the Agent's Claude bridge has
/// its new list before the answer; nothing is launched (no Jobs loop).
#[tokio::test]
#[ignore = "needs a systemd user manager (XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS) for the host probe; run in a Job"]
async fn submits_and_their_replays_answer_with_when_done() {
    let dir = tempfile::tempdir().unwrap();
    let ws = Workspace::new(dir.path().join("data"), dir.path().to_string_lossy().into(), "unused".into()).unwrap();
    ws.jobs.started.set(()).unwrap();
    let agent: AgentDetail = serde_json::from_value(json!({"agent":{"id":"a","name":"a","cwd":"/tmp","model":"test","color":"sage",
        "status":"idle","createdAt":"now","updatedAt":"now","unreadCount":0,"pendingCount":0,"lastSeq":0,"reviewedSeq":0},
        "turns":[],"pending":[],"artifacts":[]})).unwrap();
    ws.store.insert(&agent).unwrap();
    ws.store.collaboration_call(None, "task_create", json!({"requestId":"task","title":"Jobs","status":"doing"})).unwrap();
    // Agent a's Claude runtime: its bridge takes each list and keeps it.
    let (bridge, mut commands) = crate::claude::Bridge::scripted();
    ws.claudes.lock().unwrap().insert("a".into(), crate::claude::Connection { remote_instance: None, generation: 1, bridge: bridge.clone(), events: None });
    let lists = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    tokio::spawn({
        let lists = lists.clone();
        async move {
            while let Some(command) = commands.recv().await {
                lists.lock().unwrap().push(command.clone());
                bridge.answer(&command, Ok(json!({"accepted":true}))).await;
            }
        }
    });
    let taken = || lists.lock().unwrap().clone();
    let work = dir.path().join("work");
    std::fs::create_dir(&work).unwrap();
    let cwd = work.to_string_lossy().into_owned();
    let resources = json!({"cpuMillis":200,"memoryMiB":64,"swapMiB":0});
    let submit = json!({"requestId":"one","taskId":"T-1","name":"one","cwd":cwd,"argv":["/usr/bin/true"],"resources":resources,"guardGit":false,
        "artifacts":[{"path":"out.json","format":"json"}]});
    let first = call(ws.clone(), Some("a".into()), "job_submit".into(), submit.clone()).await.unwrap();
    assert!(first["whenDone"].as_str().unwrap().contains("Core mails you its outcome"), "{}", first["whenDone"]);
    let sent = taken();
    assert_eq!(sent.len(), 1, "the bridge had the list before the answer");
    assert_eq!(sent[0]["jobs"][0]["id"], first["id"]);
    let again = call(ws.clone(), Some("a".into()), "job_submit".into(), submit).await.unwrap();
    assert_eq!((&again["id"], &again["whenDone"]), (&first["id"], &first["whenDone"]));
    assert_eq!(taken().len(), 1, "a replay changes no list, so none is sent");
    let run = json!({"requestId":"run","taskId":"T-1","name":"run","stages":[{"key":"prep","cwd":cwd,"argv":["/usr/bin/true"],
        "resources":resources,"guardGit":false}]});
    let first = call(ws.clone(), Some("a".into()), "job_run_submit".into(), run.clone()).await.unwrap();
    assert!(first["whenDone"].as_str().unwrap().contains("Core mails you about this run"), "{}", first["whenDone"]);
    let sent = taken();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[1]["jobs"][1]["runId"], first["id"]);
    let again = call(ws.clone(), Some("a".into()), "job_run_submit".into(), run).await.unwrap();
    assert_eq!((&again["id"], &again["whenDone"]), (&first["id"], &first["whenDone"]));
    assert_eq!(taken().len(), 2);
    // The bridge's list holds both, with the Job's file in its cwd.
    let listed = ws.store.job_waits("a").unwrap();
    assert_eq!(listed.as_array().unwrap().len(), 2);
    assert_eq!(listed[0]["files"], json!([format!("{cwd}/out.json")]));
}
