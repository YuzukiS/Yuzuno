//! YN-277 (R-91): one real dsh executor on DeepSeek Flash through routing, in
//! a lab Core, end to end as an OpenCode Flash executor's work goes: a lead's
//! dispatch from a fast template at Auto-approve, routing choosing the dsh
//! candidate, the slot pass starting it, its task's mail as its first Turn,
//! its tools working in the Project's folder, and its result submitted with
//! the Workspace MCP and mailed back to the lead. Then, as an executor's work
//! goes on: a disconnect and a reconnect, which resume its session with the
//! same temporary directory of its own, and the lead's mail asking for one
//! more file there, which its file tool writes.
//!
//! Ignored by default. It needs:
//! - a real dsh (`YUZUNO_DSH_BIN`, else `dsh` on `PATH`);
//! - the user-approved lab key file (`YN34_DEEPSEEK_KEY_FILE`, 0600).
//!
//! The lab Core is this test's Workspace, serving Core's own routes on a free
//! loopback port: dispatch, the executor slot pass, mail delivery and the
//! executor's MCP are Core's own. The key is read once, only into the lab's
//! key store, compared in memory and never printed. Run it in a lab Job with
//! `XDG_CONFIG_HOME` and `TMPDIR` in a lab folder of its own.
use super::e2e_tests::{descends_from, environ, files_outside_secrets, parents, until};
use crate::{
    routing_keys::{Provider, Secret, Store as KeyStore},
    routing_launch::RuntimeProfile,
    workspace::Workspace,
};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::Path, time::Instant};

/// Synthetic materials: whole numbers, one per line, whose sum the executor reports.
const NUMBERS: [i64; 12] = [314, 159, 265, 358, 979, 323, 846, 264, 338, 327, 950, 288];

fn git(folder: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git").arg("-C").arg(folder).args(args).output().expect("git runs");
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

/// Each model call's provider-reported usage dsh kept in its session log
/// (`assistant/message` events' `data.usage`), as numbers only.
fn session_usage(home: &Path) -> Vec<Value> {
    fn walk(dir: &Path, out: &mut Vec<std::path::PathBuf>) {
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = entry.path();
            match entry.file_type() {
                Ok(t) if t.is_dir() => walk(&path, out),
                Ok(t) if t.is_file() => out.push(path),
                _ => {}
            }
        }
    }
    let mut files = Vec::new();
    walk(home, &mut files);
    let mut usage = Vec::new();
    for file in files {
        let name = file.file_name().and_then(|n| n.to_str()).unwrap_or_default().to_owned();
        let text = if name.ends_with(".jsonl.zstd") {
            let out = std::process::Command::new("zstd").arg("-dc").arg(&file).output();
            out.ok().filter(|o| o.status.success()).map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        } else if name.ends_with(".jsonl") {
            std::fs::read_to_string(&file).ok()
        } else {
            None
        };
        eprintln!("dsh home file {} ({} bytes)", file.strip_prefix(home).unwrap_or(&file).display(),
            std::fs::metadata(&file).map(|m| m.len()).unwrap_or(0));
        for line in text.unwrap_or_default().lines() {
            let Ok(event) = serde_json::from_str::<Value>(line) else { continue };
            if event["data"]["usage"].is_object() {
                let mut kept = serde_json::Map::new();
                for (k, v) in event["data"]["usage"].as_object().unwrap() {
                    if v.is_number() {
                        kept.insert(k.clone(), v.clone());
                    }
                }
                usage.push(json!({"type": event["type"], "file": name, "usage": kept}));
            }
        }
    }
    usage
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "a real dsh and the lab DeepSeek key: run in a lab Job with YUZUNO_DSH_BIN and YN34_DEEPSEEK_KEY_FILE"]
async fn a_routed_dsh_flash_executor_takes_its_tasks_mail_and_submits_its_result_to_its_dispatcher_through_the_workspace_mcp() {
    let key_file = std::env::var("YN34_DEEPSEEK_KEY_FILE").expect("YN34_DEEPSEEK_KEY_FILE names the lab key file");
    let key = std::fs::read_to_string(&key_file).expect("the lab key file can be read").trim().to_owned();
    assert!(key.len() >= 16, "the lab key file holds a key");
    // Short enough for the executor's own temporary directory (executor_temp's limit).
    let dir = crate::executor_temp::short_tempdir();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    let work = root.join("work");
    std::fs::create_dir_all(work.join("materials")).unwrap();
    let numbers: String = NUMBERS.iter().map(|n| format!("{n}\n")).collect();
    std::fs::write(work.join("materials/numbers.txt"), &numbers).unwrap();
    let sum: i64 = NUMBERS.iter().sum();
    git(&work, &["init", "-q", "-b", "main"]);
    git(&work, &["config", "user.name", "Lab"]);
    git(&work, &["config", "user.email", "lab@example.invalid"]);
    git(&work, &["add", "."]);
    git(&work, &["commit", "-q", "-m", "lab: materials"]);
    // YN-277: a synthetic `.env` in the project, kept out of Git, that dsh at Auto-approve must not load.
    let env_marker = format!("yn277-lab-env-{}", uuid::Uuid::new_v4().simple());
    std::fs::write(work.join(".env"), format!("YN277_LAB_ENV={env_marker}\n")).unwrap();
    std::fs::write(work.join(".git/info/exclude"), ".env\n").unwrap();
    let data = root.join("data");
    let ws = Workspace::new(data.clone(), work.display().to_string(), "unused-codex".into()).unwrap();
    KeyStore::of(&ws.data_dir).put_local("deepseek", Provider::Deepseek, Secret::new(key.clone())).unwrap();
    let project = ws.store.create_project("Lab", BTreeMap::from([("local".into(), work.display().to_string())])).unwrap().id;

    // The dispatcher: a lead of the Project, never started, whose mailbox the result reaches.
    let lead: crate::model::AgentDetail = serde_json::from_value(json!({"agent":{"id":"lead","name":"Lead","cwd":work,"model":"",
        "harness":"claude","color":"sage","status":"offline","createdAt":"now","updatedAt":"now","unreadCount":0,"pendingCount":0,
        "lastSeq":0,"reviewedSeq":0},"turns":[],"pending":[],"artifacts":[]})).unwrap();
    ws.store.insert(&lead).unwrap();
    ws.store.set_agent_project("lead", Some(&project)).unwrap();
    crate::agent_roles::save(&ws.store, &project, 0, vec!["lead".into()]).unwrap();
    // A fast template that follows routing at Auto-approve, as the Project's Flash templates are.
    ws.store.db.write().unwrap().execute("INSERT INTO workspace_meta(key,value) VALUES(?1,?2)", rusqlite::params![crate::executor_templates::KEY,
        json!({"version": 1, "templates": [{"id": "fast-auto", "label": "Fast, Auto-approve", "permissionLevel": "auto", "tier": "fast"}]}).to_string()]).unwrap();
    // OpenCode's Flash candidate first and turned off, as the daily policy has it; then dsh's.
    ws.store.save_routing_policy(0, json!({"enabled": true, "whenNone": "wait", "candidates": [
        {"id": "c-opencode-flash", "label": "OpenCode Flash", "enabled": false, "harness": "opencode", "model": "deepseek/deepseek-flash",
         "tiers": ["fast"], "credential": {"kind": "apiKey", "keyId": "deepseek"}, "conditions": [], "unknown": "skip"},
        {"id": "c-dsh-flash", "label": "dsh Flash", "enabled": true, "harness": "dsh", "model": "deepseek-flash",
         "tiers": ["fast"], "credential": {"kind": "apiKey", "keyId": "deepseek"}, "conditions": [], "unknown": "skip"}]})).unwrap().unwrap();
    let task = ws.collaboration_call(None, "task_create", json!({"requestId": "yn277 e2e task", "title": "Sum the lab numbers", "projectId": project}))
        .await.unwrap()["task"]["id"].as_str().unwrap().to_owned();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let app = crate::server::router_on_port(ws.clone(), root.join("web"), port);
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    eprintln!("lab Core on 127.0.0.1:{port}");

    // 1. The lead dispatches; routing gives the executor dsh on DeepSeek Flash, at Auto-approve.
    let body = format!("This is a routing check in a lab, with synthetic materials. Do exactly these steps, then stop:\n\
        1. Read materials/numbers.txt in your working folder. It holds one whole number per line.\n\
        2. Write their sum, digits only, to the file answer.txt in your working folder.\n\
        3. Commit answer.txt with git, with the message \"lab: answer\".\n\
        4. Submit your result for task {task} with the Yuzuno tool task_submit_result: status review, the summary \"sum=<the sum>\", \
        and this message's dispatchId.\nDo nothing else.");
    // The Ask comparison (YN-277): this policy gives a fast executor at Ask you first no dsh, and at
    // Auto-approve dsh's Flash candidate, as Core's evaluator judges a dispatch now.
    let gathered = ws.routing_gathered().await.unwrap();
    let stored = ws.store.routing_policy().unwrap();
    let assume = super::evaluate::Assume::default();
    for (level, chosen, dsh) in [("ask", Value::Null, ("skipped", "askNotRouted")), ("auto", json!("c-dsh-flash"), ("chosen", ""))] {
        let mut inputs = gathered.inputs(chrono::Utc::now(), Some("local"), &[], None, Some(level), &assume);
        inputs.tier = Some("fast");
        let route = super::evaluate::evaluate(stored.version, &stored.policy, "dispatch", &inputs).record;
        eprintln!("at {level}: chosen {}, dsh Flash {} {}", route["chosen"], route["candidates"][1]["state"], route["candidates"][1]["reasons"]);
        assert_eq!((route["chosen"].clone(), route["candidates"][1]["state"].clone(), route["candidates"][1]["reasons"][0]["code"].as_str().unwrap_or_default()),
            (chosen, json!(dsh.0), dsh.1), "at {level}: {route}");
    }
    let started = Instant::now();
    let dispatched = ws.collaboration_call(Some("lead"), "task_dispatch", json!({"requestId": "yn277 e2e dispatch", "taskId": task,
        "expectedVersion": 1, "executor": {"templateId": "fast-auto"}, "body": body})).await.expect("the dispatch");
    let agent = dispatched["agentId"].as_str().expect("the executor").to_owned();
    let dispatch = dispatched["dispatchId"].as_str().or(dispatched["dispatch"]["id"].as_str()).map(str::to_owned);
    let route = ws.store.routing_route(&agent).unwrap().expect("its route");
    eprintln!("dispatch: {dispatched}");
    eprintln!("route: {route}");
    assert_eq!(route["chosen"], "c-dsh-flash", "routing chose dsh Flash");
    assert_eq!((route["level"].clone(), route["tier"].clone(), route["tierSource"].clone()), (json!("auto"), json!("fast"), json!("template")));
    let states: Vec<(String, String)> = route["candidates"].as_array().unwrap().iter()
        .map(|c| (c["id"].as_str().unwrap().to_owned(), c["state"].as_str().unwrap().to_owned())).collect();
    assert_eq!(states, [("c-opencode-flash".into(), "off".into()), ("c-dsh-flash".into(), "chosen".into())]);
    let detail = ws.store.detail(&agent).unwrap();
    assert_eq!((detail.agent.harness.as_str(), detail.agent.model.as_str()), ("dsh", "deepseek-flash"));
    assert_eq!(ws.store.runtime_profile(&agent).unwrap(), Some(RuntimeProfile::ApiKey { key_id: "deepseek".into() }));
    assert_eq!(ws.store.permission_level(&agent).unwrap().as_deref(), Some("auto"));

    // 2. Its slot starts it; its own dsh holds the key, and no other process of this Core does.
    until("the executor connected", 180, || (ws.store.detail(&agent).ok()?.agent.connection_state == "connected").then_some(())).await;
    let connected = started.elapsed();
    let pid = ws.dshs.lock().unwrap().get(&agent).and_then(|c| c.dsh.pid()).expect("its dsh's pid");
    let wanted = format!("DEEPSEEK_API_KEY={key}").into_bytes();
    assert!(environ(pid).contains(&wanted), "its own dsh holds the key");
    let core = std::process::id();
    let tree = parents();
    let holders: Vec<u32> = tree.keys().copied().filter(|p| descends_from(&tree, *p, core))
        .filter(|p| environ(*p).iter().any(|e| e.windows(key.len()).any(|w| w == key.as_bytes()))).collect();
    assert!(!holders.contains(&core), "Core's own environment does not hold the key");
    let outside: Vec<u32> = holders.iter().copied().filter(|p| !descends_from(&tree, *p, pid)).collect();
    assert!(outside.is_empty(), "only its dsh and what that started hold the key; also {outside:?}");
    eprintln!("connected after {:.1} s; the key is in {} process(es), all its dsh ({pid}) or below it", connected.as_secs_f64(), holders.len());
    // YN-277: it started with Yuzuno's file fence, which fenced its searches and its file tools' writes, and the project's
    // `.env` is in no process of it. Its own temporary directory, as an OpenCode executor's, is its dsh's TMPDIR, TMP and TEMP.
    let folder = crate::dsh::folder(&data, &agent).unwrap();
    assert_eq!(crate::dsh_fence::marks(&folder), ["ripgrep", "writes"], "the fence fenced its searches and its file tools' writes");
    let first_start = crate::dsh_fence::this_start(&folder);
    assert!(std::fs::read_to_string(folder.join("home/AGENTS.md")).unwrap().contains("# Yuzuno's file fence"), "the model is told");
    let workspace = ws.store.workspace_id().unwrap();
    let temp = ws.store.executor_temp_dir(&workspace, &agent).unwrap().expect("its temporary directory").path;
    assert_eq!(Path::new(&temp).parent(), Some(data.join("t").as_path()), "under the lab Core's temporary root: {temp}");
    for name in ["TMPDIR", "TMP", "TEMP"] {
        assert!(environ(pid).contains(&format!("{name}={temp}").into_bytes()), "its dsh's {name} is its own temporary directory");
    }
    let loaded: Vec<u32> = tree.keys().copied().filter(|p| descends_from(&tree, *p, pid))
        .filter(|p| environ(*p).iter().any(|e| e.windows(env_marker.len()).any(|w| w == env_marker.as_bytes()))).collect();
    assert!(loaded.is_empty(), "the project's .env was loaded into {loaded:?}");
    eprintln!("the file fence is in place: its searches and writes fenced, the project's .env in none of its processes; TMPDIR is its own");

    // 3. Its first Turn, from the assignment's mail: it ends, and its result is on the task.
    let turn = until("the executor's first turn", 120, || ws.store.detail(&agent).ok()?.turns.first().cloned()).await;
    let first_turn = started.elapsed();
    let turn_id = turn["id"].as_str().unwrap().to_owned();
    let ended = until("the first turn's end", 600, || {
        let d = ws.store.detail(&agent).ok()?;
        let t = d.turns.iter().find(|t| t["id"] == turn_id.as_str())?.clone();
        (t["status"] != "inProgress").then_some(t)
    }).await;
    let finished = started.elapsed();
    let items: Vec<String> = ended["items"].as_array().into_iter().flatten().filter(|i| i["type"] != "userMessage")
        .map(|i| {
            let what = i["tool"].as_str().or(i["name"].as_str()).or(i["command"].as_str()).unwrap_or("");
            format!("{}:{} {}", i["type"].as_str().unwrap_or("?"), what, i["status"].as_str().unwrap_or(""))
        }).collect();
    eprintln!("first turn {} after {:.1} s (began {:.1} s): items {items:#?}", ended["status"], finished.as_secs_f64(), first_turn.as_secs_f64());
    let pending = ws.store.detail(&agent).unwrap().pending;
    eprintln!("requests waiting for anyone: {}", pending.len());
    assert_eq!(ended["status"], "completed", "the real turn completed");
    assert!(pending.is_empty(), "at Auto-approve nothing waits for anyone");
    assert!(ended["items"].as_array().into_iter().flatten().any(|i| i["type"] == "mcpToolCall" && i["tool"] == "task_submit_result"),
        "it submitted through the Workspace MCP");
    let view = ws.store.collaboration_call(None, "task_get", json!({"taskId": task})).unwrap();
    let result = view["task"]["result"].clone();
    eprintln!("result: {result}");
    assert!(result.is_object(), "the executor submitted its result");
    if let Some(dispatch) = &dispatch {
        assert_eq!(result["dispatchId"].as_str(), Some(dispatch.as_str()), "with its own dispatch");
    }
    assert!(result["summary"].as_str().unwrap_or_default().contains(&format!("sum={sum}")), "the result says the sum {sum}");
    let answer = std::fs::read_to_string(work.join("answer.txt")).ok();
    eprintln!("answer.txt: {answer:?}; expected {sum}");
    assert_eq!(answer.as_deref().map(str::trim), Some(sum.to_string().as_str()), "it wrote the sum");
    let log = git(&work, &["log", "--format=%s", "-n", "2"]);
    eprintln!("git log: {log:?}");
    assert!(log.lines().next().is_some_and(|s| s.contains("lab: answer")), "it committed the answer");

    // 4. The lead's mailbox has the result, the same one the task holds.
    let mail: Vec<Value> = {
        let db = ws.store.db.read().unwrap();
        let rows: Vec<String> = db.prepare("SELECT data FROM collaboration_messages WHERE recipient_id='lead' ORDER BY seq").unwrap()
            .query_map([], |r| r.get(0)).unwrap().collect::<rusqlite::Result<_>>().unwrap();
        rows.iter().map(|raw| serde_json::from_str(raw).unwrap()).collect()
    };
    for m in &mail {
        eprintln!("lead mail: kind {} task {} result {} dispatch {}", m["metadata"]["kind"], m["taskId"], m["resultId"], m["dispatchId"]);
    }
    // The mail names the task by its internal ID, the task by its key here: the result and its dispatch say it is the same.
    assert!(mail.iter().any(|m| m["metadata"]["kind"] == "task_result" && m["resultId"] == result["id"] && m["dispatchId"] == result["dispatchId"]),
        "the lead got the task's result");

    // 4b. YN-277: a disconnect and a reconnect resume its session with the same temporary directory, and its work goes
    // on: the lead's mail asks for one more file there, which its file tool writes.
    let session = ws.store.detail(&agent).unwrap().agent.dsh_session_id.expect("its session");
    ws.disconnect_agent(&agent).await.expect("the disconnect");
    let reconnected = ws.reconnect(&agent).await.expect("the reconnect");
    assert_eq!((reconnected.agent.connection_state.as_str(), reconnected.agent.dsh_session_id.as_deref()), ("connected", Some(session.as_str())),
        "its session resumed");
    let again = ws.dshs.lock().unwrap().get(&agent).and_then(|c| c.dsh.pid()).expect("its new dsh's pid");
    assert_ne!(again, pid, "a new dsh");
    assert!(environ(again).contains(&format!("TMPDIR={temp}").into_bytes()), "the same temporary directory");
    assert_eq!(ws.store.executor_temp_dir(&workspace, &agent).unwrap().unwrap().path, temp);
    assert_eq!(crate::dsh_fence::marks(&folder), ["ripgrep", "writes"], "the new dsh's fence marked both, for this start");
    assert_ne!(crate::dsh_fence::this_start(&folder), first_start, "in a folder of its own");
    let before = ws.store.detail(&agent).unwrap().turns.len();
    let note = format!("One more step for task {task}, in the same lab: with your file write tool, write the same sum, digits only, \
        to the file sum.txt in your own temporary folder, {temp}/sum.txt. Don't commit it, and don't submit another result. Then reply \"done\".");
    ws.collaboration_call(Some("lead"), "peer_send", json!({"requestId": "yn277 e2e continue", "toAgentId": agent, "taskId": task, "body": note}))
        .await.expect("the lead's mail");
    let continued = Instant::now();
    let next = until("the continued turn", 180, || ws.store.detail(&agent).ok()?.turns.get(before).cloned()).await;
    let next_id = next["id"].as_str().unwrap().to_owned();
    let ended = until("the continued turn's end", 600, || {
        let d = ws.store.detail(&agent).ok()?;
        let t = d.turns.iter().find(|t| t["id"] == next_id.as_str())?.clone();
        (t["status"] != "inProgress").then_some(t)
    }).await;
    let items: Vec<String> = ended["items"].as_array().into_iter().flatten().filter(|i| i["type"] != "userMessage")
        .map(|i| {
            let what = i["tool"].as_str().or(i["name"].as_str()).or(i["command"].as_str()).unwrap_or("");
            format!("{}:{} {}", i["type"].as_str().unwrap_or("?"), what, i["status"].as_str().unwrap_or(""))
        }).collect();
    eprintln!("continued turn {} after {:.1} s: items {items:#?}", ended["status"], continued.elapsed().as_secs_f64());
    assert_eq!(ended["status"], "completed", "the continued turn completed");
    assert!(ws.store.detail(&agent).unwrap().pending.is_empty(), "nothing waits for anyone");
    let written = std::fs::read_to_string(Path::new(&temp).join("sum.txt")).ok();
    eprintln!("sum.txt in its temporary directory: {written:?}");
    assert_eq!(written.as_deref().map(str::trim), Some(sum.to_string().as_str()), "it wrote its own temporary directory");

    // 5. What it cost, and where the key is.
    let turns = ws.store.detail(&agent).unwrap().turns;
    eprintln!("turns: {}", turns.len());
    let context = serde_json::to_value(&ws.store.detail(&agent).unwrap().context_usage).unwrap();
    eprintln!("context dsh reported (not a bill): {context}");
    let spend = ws.store.spend_on(crate::routing_readings::today()).unwrap();
    eprintln!("spend counted today: {:?}", spend.by_key);
    ws.close_agent(&agent).await.unwrap();
    let usage = session_usage(&data.join("dsh").join(&agent).join("home"));
    for u in &usage {
        eprintln!("model call usage: {u}");
    }
    let mut files = Vec::new();
    files_outside_secrets(&data, &mut files);
    let found: Vec<String> = files.iter()
        .filter(|p| std::fs::read(p).is_ok_and(|bytes| bytes.windows(key.len()).any(|w| w == key.as_bytes())))
        .map(|p| p.display().to_string()).collect();
    assert!(found.is_empty(), "no file of the lab Core but its key store holds the key: {found:?}");
    eprintln!("{} files of the lab Core read; none holds the key", files.len());
    server.abort();
}
