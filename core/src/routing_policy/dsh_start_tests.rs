//! YN-119 S3: an executor routing gives dsh, dispatched, started from the slot queue and
//! running its first Turn, the task's own mail, on the stand-in dsh (tests/fixtures/dsh_acp.py,
//! S1) with a stand-in model address: its DeepSeek key, its level and its effort reach that
//! one dsh, and Core refuses what goes past its sandbox at Auto-approve. Synthetic values only;
//! no model is asked anything.
use crate::{model::AgentDetail, routing_keys::{Provider, Secret, Store as KeyStore}, workspace::Workspace};
use serde_json::{json, Value};
use rusqlite::OptionalExtension;
use std::{collections::BTreeMap, path::PathBuf, sync::Arc, time::Duration};

const FIXTURE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/dsh_acp.py");
const KEY: &str = "sk-yuzuno-test-placeholder-yn158";
/// How long a wait here may go: a bound on the condition, not on a count of
/// 20 ms slices, so a loaded machine cannot expire it early. One that never
/// comes still fails the test.
const WAIT: Duration = Duration::from_secs(120);

struct Lab {
    _dir: tempfile::TempDir,
    root: PathBuf,
    ws: Arc<Workspace>,
}

impl Lab {
    /// A Project ("Lab", its folder on this host) with a lead that is never started, the
    /// template "auto" (follows routing, at Auto-approve), a DeepSeek key, and routing on
    /// with one candidate: dsh on that key, its strong model at effort high.
    fn new() -> Self {
        // Short enough for an executor's own temporary directory (YN-277).
        let dir = crate::executor_temp::short_tempdir();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let folder = root.join("project");
        std::fs::create_dir_all(&folder).unwrap();
        // A link to the stand-in, as dsh_tests.rs links it (no ETXTBSY).
        let program = root.join("dsh");
        std::os::unix::fs::symlink(FIXTURE, &program).unwrap();
        let ws = Workspace::new(root.join("data"), root.to_string_lossy().into(), "unused-codex".into()).unwrap();
        *ws.dsh_test.lock().unwrap() = Some((program, Some("http://127.0.0.1:9/v1".into())));
        // No collaboration URL: mail waits for a confirmed Workspace MCP where there is one,
        // and dsh is given its MCP by S2b (YN-119 §3.7), not yet here.
        KeyStore::of(&ws.data_dir).put_local("deepseek", Provider::Deepseek, Secret::new(KEY.into())).unwrap();
        let project = ws.store.create_project("Lab", BTreeMap::from([("local".into(), folder.to_string_lossy().into_owned())])).unwrap().id;
        let lead: AgentDetail = serde_json::from_value(json!({"agent":{"id":"lead","name":"Lead","cwd":"/synthetic/work","model":"",
            "harness":"claude","color":"sage","status":"offline","createdAt":"now","updatedAt":"now","unreadCount":0,"pendingCount":0,
            "lastSeq":0,"reviewedSeq":0},"turns":[],"pending":[],"artifacts":[]})).unwrap();
        ws.store.insert(&lead).unwrap();
        ws.store.set_agent_project("lead", Some(&project)).unwrap();
        crate::agent_roles::save(&ws.store, &project, 0, vec!["lead".into()]).unwrap();
        ws.store.db.write().unwrap().execute("INSERT INTO workspace_meta(key,value) VALUES('executors.templates',?1)",
            [json!({"version": 1, "templates": [{"id": "auto", "label": "Auto", "permissionLevel": "auto"}]}).to_string()]).unwrap();
        ws.store.save_routing_policy(0, json!({"enabled": true, "whenNone": "wait", "candidates": [
            {"id": "c-dsh", "enabled": true, "harness": "dsh", "model": "deepseek-v4-pro", "reasoningEffort": "high", "tiers": ["strong"],
             "credential": {"kind": "apiKey", "keyId": "deepseek"}, "conditions": []}]})).unwrap().unwrap();
        Lab { _dir: dir, root, ws }
    }

    /// What the stand-in logged for executor `id`.
    fn log(&self, id: &str) -> Vec<Value> {
        let text = std::fs::read_to_string(self.root.join("data/dsh").join(id).join("home/fixture-log.jsonl")).unwrap_or_default();
        text.lines().map(|line| serde_json::from_str(line).unwrap()).collect()
    }

    /// Executor `id`'s record once `check` holds, within `WAIT`.
    async fn until(&self, id: &str, what: &str, check: impl Fn(&AgentDetail) -> bool) -> AgentDetail {
        tokio::time::timeout(WAIT, async {
            loop {
                let d = self.ws.store.detail(id).unwrap();
                if check(&d) {
                    return d;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }).await.unwrap_or_else(|_| {
            panic!("timed out waiting for {what}: {:#}", serde_json::to_value(self.ws.store.detail(id).unwrap()).unwrap())
        })
    }

    /// Executor `id`'s record once `check` holds, delivering `mail` on each
    /// pass until it is in. Core's mail loop offers a batch again on its next
    /// pass; an Agent's start records connected and idle before it lets go of
    /// its gate, so a delivery at that moment finds the gate busy and is left
    /// for the next pass (`deliver_peer_batch`).
    async fn until_delivered(&self, id: &str, mail: &Value, what: &str, check: impl Fn(&AgentDetail) -> bool) -> AgentDetail {
        tokio::time::timeout(WAIT, async {
            loop {
                let d = self.ws.store.detail(id).unwrap();
                if check(&d) {
                    return d;
                }
                self.ws.deliver_peer_batch(mail).await.unwrap();
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        }).await.unwrap_or_else(|_| {
            panic!("timed out waiting for {what}: {:#}", serde_json::to_value(self.ws.store.detail(id).unwrap()).unwrap())
        })
    }

    /// The executor that rebuilt executor `from` once it is done, within `WAIT`.
    async fn rebuilt(&self, from: &str) -> String {
        tokio::time::timeout(WAIT, async {
            loop {
                let found: Option<String> = self.ws.store.db.read().unwrap().query_row(
                    "SELECT to_agent FROM executor_rebuilds WHERE from_agent=?1 AND state='done'", [from], |r| r.get(0))
                    .optional().unwrap().flatten();
                if let Some(found) = found {
                    return found;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }).await.unwrap_or_else(|_| panic!("its failed start was not rebuilt: {:#}", serde_json::to_value(self.ws.store.detail(from).unwrap()).unwrap()))
    }

    /// The candidates of executor `id`'s route, each with its state.
    fn states(&self, id: &str) -> Vec<(String, String)> {
        let route = self.ws.store.routing_route(id).unwrap().unwrap();
        route["candidates"].as_array().unwrap().iter()
            .map(|c| (c["id"].as_str().unwrap().to_owned(), c["state"].as_str().unwrap().to_owned())).collect()
    }
}

fn sha256(text: &str) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

#[tokio::test]
async fn a_routed_dsh_executor_starts_from_the_queue_on_its_key_and_level_and_runs_its_tasks_mail() {
    let lab = Lab::new();
    let project = lab.ws.store.projects().unwrap()[0].id.clone();
    let task = lab.ws.collaboration_call(None, "task_create", json!({"requestId": "create", "title": "Write the parser", "projectId": project}))
        .await.unwrap()["task"]["id"].as_str().unwrap().to_owned();
    let dispatched = lab.ws.collaboration_call(Some("lead"), "task_dispatch", json!({"requestId": "dispatch", "taskId": task, "expectedVersion": 1,
        "executor": {"templateId": "auto", "tier": "strong"}})).await.unwrap();
    let id = dispatched["agentId"].as_str().unwrap().to_owned();

    // Routed as dsh, on its key, at Auto-approve, kept for each start to read.
    assert_eq!(lab.ws.store.routing_route(&id).unwrap().unwrap()["chosen"], "c-dsh");
    assert_eq!(lab.ws.store.runtime_profile(&id).unwrap(), Some(crate::routing_launch::RuntimeProfile::ApiKey { key_id: "deepseek".into() }));
    assert_eq!(lab.ws.store.permission_level(&id).unwrap().as_deref(), Some("auto"));

    // Its slot starts it; the task's mail, delivered to it idle as Core's mail loop
    // delivers it, is its first Turn, which the stand-in answers.
    lab.until(&id, "its slot starts it", |d| d.agent.connection_state == "connected" && d.agent.status == "idle").await;
    let batch = lab.ws.store.pending_peer_deliveries().unwrap().into_iter().find(|b| b["agentId"] == id.as_str())
        .unwrap_or_else(|| panic!("the task's mail waits for it: {:#?}", lab.ws.store.pending_peer_deliveries().unwrap()));
    let started = lab.until_delivered(&id, &batch, "its first Turn ends", |d| d.turns.iter().any(|t| t["status"] == "completed")).await;
    assert_eq!((started.agent.harness.as_str(), started.agent.model.as_str()), ("dsh", "deepseek-v4-pro"));
    assert_eq!((started.agent.settings.permission_level.as_deref(), started.agent.settings.reasoning_effort.as_deref()), (Some("auto"), Some("high")));
    assert!(started.agent.remote.is_none(), "on this Core host");
    let turn = started.turns.iter().find(|t| t["status"] == "completed").unwrap();
    let replies: Vec<&str> = turn["items"].as_array().unwrap().iter().filter(|i| i["type"] == "agentMessage").filter_map(|i| i["text"].as_str()).collect();
    assert!(replies.iter().any(|text| text.starts_with("reply: ") && text.contains("[Yuzuno Core · automatic normal mail]")), "the stand-in answered the task's mail: {turn:#}");

    let log = lab.log(&id);
    let runs: Vec<&Value> = log.iter().filter(|r| r["kind"] == "start" && r["argv"].as_array().is_some_and(|a| a.len() == 4)).collect();
    assert_eq!(runs.len(), 1, "one dsh for it: {log:#?}");
    assert_eq!(runs[0]["env"]["DSH_PERMISSION_MODE"], "workspace-write", "Auto-approve is dsh's sandbox");
    assert_eq!(runs[0]["keySha256"], sha256(KEY), "its routing key, as DEEPSEEK_API_KEY of its own dsh");
    // YN-277: its own temporary directory, as an OpenCode executor's, is its dsh's TMPDIR, TMP and TEMP.
    let workspace = lab.ws.store.workspace_id().unwrap();
    let temp = lab.ws.store.executor_temp_dir(&workspace, &id).unwrap().expect("its temporary directory").path;
    assert_eq!(std::path::Path::new(&temp).parent(), Some(lab.root.join("data/t").as_path()), "{temp}");
    for name in ["TMPDIR", "TMP", "TEMP"] {
        assert_eq!(runs[0]["env"][name].as_str(), Some(temp.as_str()), "{name}");
    }
    let set: Vec<(String, String)> = log.iter().filter(|r| r["kind"] == "set")
        .map(|r| (r["configId"].as_str().unwrap().into(), r["value"].as_str().unwrap().into())).collect();
    assert_eq!(set, [("model".into(), "[\"deepseek-official\",\"deepseek-v4-pro\"]".into()), ("reasoning_effort".into(), "high".into())]);

    // Past its sandbox at Auto-approve: refused by Core, asking no one (YN-119 §3.6).
    let receipt = lab.ws.send_message(&id, serde_json::from_value(json!({"clientMessageId": "c-ask", "text": "ASK"})).unwrap()).await.unwrap();
    assert_eq!(receipt.status, "accepted");
    let after = lab.until(&id, "the ASK Turn ends", |d| d.turns.iter().filter(|t| t["status"] == "completed").count() == 2).await;
    assert!(after.pending.is_empty(), "no request waits for anyone");
    let asked = after.turns.iter().rev().find(|t| t["status"] == "completed").unwrap();
    let text = asked["items"].as_array().unwrap().iter().filter(|i| i["type"] == "agentMessage").filter_map(|i| i["text"].as_str()).collect::<String>();
    assert!(text.contains("reject"), "the stand-in quotes Core's answer, a refusal: {asked:#}");
    lab.ws.close_agent(&id).await.unwrap();
}

/// YN-277: a routed dsh executor whose start fails is a definite failure, as
/// an OpenCode one's is: Core closes it, and its rebuild is routed again,
/// passing over the candidate that failed (`failedBefore`) for the next one,
/// which starts. Here the first candidate names a model the stand-in dsh
/// doesn't offer, so its start check refuses it.
#[tokio::test]
async fn a_routed_dsh_executor_whose_start_fails_is_rebuilt_on_the_next_candidate() {
    let lab = Lab::new();
    lab.ws.store.save_routing_policy(1, json!({"enabled": true, "whenNone": "wait", "candidates": [
        {"id": "c-dsh-retired", "enabled": true, "harness": "dsh", "model": "deepseek-retired", "tiers": ["strong"],
         "credential": {"kind": "apiKey", "keyId": "deepseek"}, "conditions": []},
        {"id": "c-dsh", "enabled": true, "harness": "dsh", "model": "deepseek-v4-pro", "reasoningEffort": "high", "tiers": ["strong"],
         "credential": {"kind": "apiKey", "keyId": "deepseek"}, "conditions": []}]})).unwrap().unwrap();
    let project = lab.ws.store.projects().unwrap()[0].id.clone();
    let task = lab.ws.collaboration_call(None, "task_create", json!({"requestId": "create", "title": "Write the parser", "projectId": project}))
        .await.unwrap()["task"]["id"].as_str().unwrap().to_owned();
    let first = lab.ws.collaboration_call(Some("lead"), "task_dispatch", json!({"requestId": "dispatch", "taskId": task, "expectedVersion": 1,
        "executor": {"templateId": "auto", "tier": "strong"}})).await.unwrap()["agentId"].as_str().unwrap().to_owned();
    assert_eq!(lab.ws.store.routing_route(&first).unwrap().unwrap()["chosen"], "c-dsh-retired");

    // Its start fails at dsh's start check; Core closes it and rebuilds it once.
    let rebuilt = lab.rebuilt(&first).await;
    let closed = lab.ws.store.agent(&first).unwrap();
    assert!(closed.closed_at.is_some(), "the first is closed, and kept");
    assert!(closed.error.as_deref().is_some_and(|e| e.contains("deepseek-retired")), "with why: {:?}", closed.error);

    // The rebuild passed over the candidate that failed, and starts on the next one.
    assert_eq!(lab.states(&rebuilt), [("c-dsh-retired".into(), "failed".into()), ("c-dsh".into(), "chosen".into())]);
    let started = lab.until(&rebuilt, "the rebuilt executor starts", |d| d.agent.connection_state == "connected").await;
    assert_eq!((started.agent.harness.as_str(), started.agent.model.as_str()), ("dsh", "deepseek-v4-pro"));
    let view = lab.ws.store.collaboration_call(None, "task_get", json!({"taskId": task})).unwrap();
    assert_ne!(view["task"]["status"], "blocked", "the task goes on with the rebuilt executor");
    assert_eq!(view["task"]["dispatch"]["executor"]["id"], json!(rebuilt));
    lab.ws.close_agent(&rebuilt).await.unwrap();
}

/// YN-277: a routed dsh executor at Auto-approve starts with Yuzuno's file
/// fence. One whose dsh doesn't fence its searches (the stand-in, once) is
/// refused at its start check, before the task's mail reaches it, and rebuilt
/// on the next candidate, which starts fenced.
#[tokio::test]
async fn a_routed_dsh_executor_whose_read_fence_misses_its_searches_is_rebuilt_on_the_next_candidate_fenced() {
    let lab = Lab::new();
    lab.ws.store.save_routing_policy(1, json!({"enabled": true, "whenNone": "wait", "candidates": [
        {"id": "c-dsh-first", "enabled": true, "harness": "dsh", "model": "deepseek-v4-pro", "tiers": ["strong"],
         "credential": {"kind": "apiKey", "keyId": "deepseek"}, "conditions": []},
        {"id": "c-dsh", "enabled": true, "harness": "dsh", "model": "deepseek-v4-pro", "tiers": ["strong"],
         "credential": {"kind": "apiKey", "keyId": "deepseek"}, "conditions": []}]})).unwrap().unwrap();
    let once = lab.root.join("fence-unloaded-once");
    std::fs::write(&once, "").unwrap();
    let project = lab.ws.store.projects().unwrap()[0].id.clone();
    let task = lab.ws.collaboration_call(None, "task_create", json!({"requestId": "create", "title": "Write the parser", "projectId": project}))
        .await.unwrap()["task"]["id"].as_str().unwrap().to_owned();
    let first = lab.ws.collaboration_call(Some("lead"), "task_dispatch", json!({"requestId": "dispatch", "taskId": task, "expectedVersion": 1,
        "executor": {"templateId": "auto", "tier": "strong"}})).await.unwrap()["agentId"].as_str().unwrap().to_owned();
    assert_eq!(lab.ws.store.permission_level(&first).unwrap().as_deref(), Some("auto"));

    // Its dsh was given the fence, which didn't fence its searches: refused after initialize, no session.
    let rebuilt = lab.rebuilt(&first).await;
    assert!(!once.exists(), "its start took the stand-in's one miss");
    let closed = lab.ws.store.agent(&first).unwrap();
    assert!(closed.closed_at.is_some(), "the first is closed, and kept");
    assert!(closed.error.as_deref().is_some_and(|e| e.contains("dsh start check 4 of 5")), "with its step: {:?}", closed.error);
    let why: String = lab.ws.store.db.read().unwrap().query_row(
        "SELECT reason FROM executor_slots WHERE agent_id=?1 AND state='released'", [&first], |r| r.get(0)).unwrap();
    assert!(why.contains("did not fence dsh's searches"), "its slot says why: {why}");
    let log = lab.log(&first);
    let methods: Vec<&str> = log.iter().filter_map(|r| r["method"].as_str()).collect();
    assert!(methods.contains(&"initialize") && !methods.iter().any(|m| m.starts_with("session/")), "no session, so no mail: {methods:?}");
    let required = |log: &[Value]| {
        let runs: Vec<&Value> = log.iter().filter(|r| r["kind"] == "start" && r["argv"].as_array().is_some_and(|a| a.len() == 4)).collect();
        !runs.is_empty() && runs.iter().all(|r| r["env"]["NODE_OPTIONS"].as_str().is_some_and(|o| o.contains("--require") && o.contains(crate::dsh_fence::FILE)))
    };
    assert!(required(&log), "its dsh was given the fence: {log:#?}");

    // Rebuilt on the next candidate, at Auto-approve, fenced.
    assert_eq!(lab.states(&rebuilt), [("c-dsh-first".into(), "failed".into()), ("c-dsh".into(), "chosen".into())]);
    let started = lab.until(&rebuilt, "the rebuilt executor starts", |d| d.agent.connection_state == "connected").await;
    assert_eq!(started.agent.settings.permission_level.as_deref(), Some("auto"));
    let folder = lab.root.join("data/dsh").join(&rebuilt);
    let state: Value = serde_json::from_str(&std::fs::read_to_string(folder.join(crate::dsh_fence::STATE)).unwrap()).unwrap();
    assert_eq!(state, json!({"ripgrep": true, "writes": true}), "its searches and its file tools' writes fenced");
    assert!(std::fs::read_to_string(folder.join("home/AGENTS.md")).unwrap().contains("# Yuzuno's file fence"), "the model is told");
    let log = lab.log(&rebuilt);
    assert!(required(&log), "its dsh was given the fence: {log:#?}");
    let view = lab.ws.store.collaboration_call(None, "task_get", json!({"taskId": task})).unwrap();
    assert_eq!(view["task"]["dispatch"]["executor"]["id"], json!(rebuilt));
    lab.ws.close_agent(&rebuilt).await.unwrap();
}
