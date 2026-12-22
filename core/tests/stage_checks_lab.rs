//! R-107 (YN-290) on an isolated Core: the real Workspace, HTTP router and Agent MCP endpoint served on a loopback
//! port over a temporary data folder. The lead writes the Brief through MCP, as a harness's tools would, mid-Turn (a
//! scripted record: no harness or model is started for it); the executor is a Claude Agent on the repository's
//! fixture bridge (the real bridge over a scripted SDK, which logs each prompt it receives; no model or CLI is
//! called), so Home's replies are delivered to a runtime. The user's Home reads and answers over HTTP. Every name and
//! text is synthetic; no daily Core is touched. With YUZUNO_RESULT_VALIDATOR set, Core checks every write against the
//! contract as it does in a release.
#![cfg(target_os = "linux")]
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::Arc, time::Duration};
use yuzuno_workspace::{model::AgentDetail, server, store::whole::WholeRecord, workspace::Workspace};

const LEAD: &str = "lab-lead";

fn agent(id: &str, name: &str) -> AgentDetail {
    serde_json::from_value(json!({"agent":{"id":id,"name":name,"cwd":"/tmp","model":"test","color":"sage",
        "threadId":format!("session-{id}"),"status":"idle","createdAt":"","updatedAt":"","unreadCount":0,
        "pendingCount":0,"lastSeq":0,"reviewedSeq":0},"turns":[],"pending":[],"artifacts":[]})).unwrap()
}

struct Lab {
    _dir: tempfile::TempDir,
    ws: Arc<Workspace>,
    base: String,
    project: String,
    /// The executor: a Claude Agent whose runtime is the fixture bridge.
    exec: String,
    /// What the executor's runtime received, one prompt a line.
    prompts: std::path::PathBuf,
    http: reqwest::Client,
    seq: std::cell::Cell<u64>,
}

impl Lab {
    async fn start() -> Self {
        let dir = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap();
        let prompts = dir.path().join("prompts.jsonl");
        std::env::set_var("YUZUNO_CLAUDE_BRIDGE", concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/claude_quota_bridge.mjs"));
        std::env::set_var("YUZUNO_TEST_CLAUDE_PROMPTS", &prompts);
        let ws = Workspace::new(dir.path().join("data"), dir.path().to_string_lossy().into(), "unused-harness".into()).unwrap();
        let project = ws.store.create_project("Stage checks lab", BTreeMap::new()).unwrap().id;
        ws.store.insert(&agent(LEAD, "Lab Lead")).unwrap();
        ws.store.set_agent_project(LEAD, Some(&project)).unwrap();
        // Connected and mid-Turn, so its Brief writes are bound to a Turn (brief_update's no_active_turn).
        ws.store.update(LEAD, "lab/running", &json!({}), |d| {
            d.turns.push(json!({"id":"t1","status":"inProgress","items":[]}));
            d.agent.status = "working".into();
            d.agent.connection_state = "connected".into();
        }).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        assert_ne!(port, 4317, "never the daily Core's port");
        let app = server::router_on_port(ws.clone(), dir.path().join("no-ui"), port);
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let exec = ws.claude_create("Lab Executor".into(), String::new(), dir.path().to_string_lossy().into(), "m".into(), Some(project.clone()))
            .await.unwrap().id;
        let lab = Lab { _dir: dir, ws, base: format!("http://127.0.0.1:{port}"), project, exec, prompts, http: reqwest::Client::new(), seq: 0.into() };
        lab.until("the executor's bridge", |d| d.agent.connection_state == "connected").await;
        // The user chooses the Project's lead, as in the Projects window: against the leads as they read now.
        let leads = format!("/api/projects/{}/leads", lab.project);
        let (status, now) = lab.user("GET", &leads, Value::Null).await;
        assert!(status.is_success(), "{now}");
        let (status, body) = lab.user("PUT", &leads, json!({"expectedVersion":now["version"],"leadAgentIds":[LEAD]})).await;
        assert!(status.is_success() && body["leadAgentIds"] == json!([LEAD]), "{body}");
        lab
    }

    async fn user(&self, method: &str, path: &str, body: Value) -> (reqwest::StatusCode, Value) {
        let request = self.http.request(method.parse().unwrap(), format!("{}{path}", self.base)).header("X-Yuzuno-Client", "desktop");
        let request = if method == "GET" { request } else { request.json(&body) };
        let response = request.send().await.unwrap();
        let status = response.status();
        let text = response.text().await.unwrap();
        (status, serde_json::from_str(&text).unwrap_or(json!({"text":text})))
    }

    async fn home(&self) -> Value {
        let (status, body) = self.user("GET", "/api/home", Value::Null).await;
        assert!(status.is_success(), "{body}");
        body
    }

    /// A tool call over the Agent's own MCP endpoint, with the credential Core gives its harness.
    async fn mcp(&self, agent: &str, tool: &str, arguments: Value) -> (bool, Value) {
        let config = yuzuno_workspace::collaboration_mcp::agent_http_config(&self.ws, agent, &self.base).unwrap();
        let url = config["url"].as_str().unwrap().to_owned();
        let auth = config["headers"]["Authorization"].as_str().unwrap().to_owned();
        let post = |body: Value| self.http.post(&url).header("Authorization", &auth)
            .header("Accept", "application/json, text/event-stream").json(&body).send();
        self.seq.set(self.seq.get() + 1);
        let init = post(json!({"jsonrpc":"2.0","id":self.seq.get(),"method":"initialize","params":{"protocolVersion":"2025-03-26",
            "capabilities":{},"clientInfo":{"name":"stage-checks-lab","version":"1"}}})).await.unwrap();
        assert!(init.status().is_success(), "initialize: {}", init.text().await.unwrap());
        self.seq.set(self.seq.get() + 1);
        let response = post(json!({"jsonrpc":"2.0","id":self.seq.get(),"method":"tools/call","params":{"name":tool,"arguments":arguments}})).await.unwrap();
        let answer: Value = response.json().await.unwrap();
        let result = &answer["result"];
        assert!(!result.is_null(), "{tool}: {answer}");
        (result["isError"] != true, result["structuredContent"].clone())
    }

    async fn brief_version(&self, agent: &str) -> i64 {
        let (ok, brief) = self.mcp(agent, "brief_get", json!({"keys":[]})).await;
        assert!(ok, "{brief}");
        brief["version"].as_i64().unwrap()
    }

    async fn write(&self, agent: &str, request: &str, changes: Value) -> (bool, Value) {
        let version = self.brief_version(agent).await;
        self.mcp(agent, "brief_update", json!({"requestId":request,"expectedVersion":version,"changes":changes})).await
    }

    /// Home's reply, as a Home that knows rounds sends it unless `shown` is None (an older window).
    async fn reply(&self, key: &str, to: &str, version: i64, shown: Option<i64>, about: Option<i64>, choice: &str, id: &str) -> (reqwest::StatusCode, Value) {
        let mut body = json!({"key":key,"agentId":to,"clientMessageId":id,"choice":choice,"askVersion":version,
            "workspaceId":self.ws.store.workspace_id().unwrap()});
        if let Some(shown) = shown { body["shownVersion"] = json!(shown); }
        if let Some(about) = about { body["aboutVersion"] = json!(about); }
        self.user("POST", &format!("/api/projects/{}/brief/reply", self.project), body).await
    }

    /// Until the executor's record shows `done`.
    async fn until(&self, what: &str, done: impl Fn(&AgentDetail) -> bool) -> AgentDetail {
        for _ in 0..800 {
            let detail = self.ws.store.detail(&self.exec).unwrap();
            if done(&detail) {
                return detail;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("timed out waiting for {what}");
    }

    /// Until the executor's runtime has taken the reply `id` and ended its Turn.
    async fn delivered(&self, id: &str) {
        self.until(id, |d| d.agent.status == "idle" && d.turns.iter().all(|t| t["status"] != "inProgress")
            && d.message_receipts.iter().any(|r| r.input.client_message_id == id && r.status == "accepted")).await;
    }

    /// The prompts the executor's runtime received that contain `text`.
    fn received(&self, text: &str) -> usize {
        std::fs::read_to_string(&self.prompts).unwrap_or_default().lines()
            .filter(|line| serde_json::from_str::<Value>(line).unwrap()["text"].as_str().unwrap().contains(text)).count()
    }

    async fn copies(&self, agent: &str) -> Vec<Value> {
        let (ok, mail) = self.mcp(agent, "peer_read", json!({"afterSeq":0,"limit":200})).await;
        assert!(ok, "{mail}");
        mail["messages"].as_array().unwrap().iter().filter(|m| m["metadata"]["kind"] == "askCopy").cloned().collect()
    }
}

fn body(text: &str) -> Value {
    json!({"root":"body","elements":{"body":{"type":"BriefBody","props":{"summary":{"lead":"note"}},"children":["note"]},
        "note":{"type":"Markdown","props":{"text":text}}}})
}

fn section<'a>(home: &'a Value, key: &str) -> &'a Value {
    home["projects"][0]["brief"]["sections"].as_array().unwrap().iter().find(|s| s["key"] == key).unwrap_or_else(|| panic!("no {key}"))
}

fn refusal(body: &Value) -> String {
    body.to_string()
}

#[tokio::test]
async fn stage_checks_and_decisions_through_mcp_and_home_http() {
    let lab = Lab::start().await;
    let shot = lab._dir.path().join("shot.txt");
    std::fs::write(&shot, "layout B, first take").unwrap();

    // ---- One write: a report with two decisions on it, and another report asking for a check of its version.
    let (ok, wrote) = lab.write(LEAD, "w1", json!([
        {"op":"put","key":"plan","kind":"report","title":"Layout comparison","body":body("Layout B keeps the row on one line."),
            "attachments":[{"name":"shot.txt","path":shot}]},
        {"op":"put","key":"plan/go","kind":"ask","title":"Keep layout B?","body":body("Version 1 compared both."),
            "ask":{"question":"Keep layout B?","reply":{"options":[{"id":"keep","label":"Keep B","detail":"The request goes on from B."},
                {"id":"tune","label":"Tune B","detail":"One more round first."}]},"about":{"key":"plan","evidence":["note"]},"recommend":"keep"}},
        {"op":"put","key":"plan/fold","kind":"ask","title":"Folded by default?","body":body("Either works."),
            "ask":{"question":"Folded by default?","reply":{"options":[{"id":"yes","label":"Folded","detail":"One line until tapped."},
                {"id":"no","label":"Open","detail":"Every step shown; taller cards."}]},"about":{"key":"plan"}}},
        {"op":"put","key":"rail","kind":"report","title":"Sidebar count","body":body("Counts open requests."),"check":{}},
        {"op":"put","key":"pref","kind":"ask","title":"Weekly card","body":body("Asked once."),
            "ask":{"question":"Start folded?","reply":{"options":[{"id":"fold","label":"Folded"},{"id":"open","label":"Open"}]}}},
    ])).await;
    assert!(ok, "{wrote}");

    // ---- One intent at a time: a check on a report whose decisions wait is refused whole.
    let (written, mixed) = lab.write(LEAD, "w2", json!([
        {"op":"put","key":"plan","kind":"report","title":"Layout comparison","body":body("Layout B keeps the row on one line."),"check":{}},
    ])).await;
    assert!(!written && mixed.to_string().contains("intent_mixed"), "{mixed}");

    // ---- Home over HTTP: what each card carries, and Needs you.
    let home = lab.home().await;
    let plan = section(&home, "plan");
    assert_eq!(plan["version"], 1);
    let file = &plan["attachments"][0];
    let first = file["contentId"].as_str().expect("a snapshot has a content id").to_owned();
    assert_eq!(first.len(), 32);
    assert!(file.get("sha256").is_none() && file.get("path").is_none(), "no hash or path reaches Home: {file}");
    let go = &section(&home, "plan/go")["ask"];
    assert_eq!((go["about"]["key"].clone(), go["about"]["version"].clone(), go["recommend"].clone()), (json!("plan"), json!(1), json!("keep")));
    assert_eq!(go["reply"]["options"][0]["detail"], "The request goes on from B.");
    let round = go["round"].as_i64().expect("a round");
    let rail = section(&home, "rail");
    assert_eq!((rail["ask"]["check"].clone(), rail["ask"]["state"].clone(), rail["check"].clone()), (json!(true), json!("open"), json!({})));
    let needs: Vec<&Value> = home["needsYou"].as_array().unwrap().iter().filter(|n| n["kind"] == "ask").collect();
    let mode = |key: &str| needs.iter().find(|n| n["sectionKey"] == key).map(|n| (n["mode"].clone(), n["round"].clone()));
    assert_eq!(mode("plan/go"), Some((json!("decide"), json!(round))));
    assert_eq!(mode("plan/fold"), Some((json!("decide"), json!(round))));
    assert_eq!(mode("rail"), Some((json!("check"), json!(round))), "one publication, one round");
    assert_eq!(mode("pref"), Some((json!("ask"), json!(round))));

    // ---- Replies bound to the versions seen. An older window can't answer a decision at all.
    let exec = lab.exec.clone();
    let (status, old) = lab.reply("plan/go", &exec, 1, None, None, "keep", "r-old").await;
    assert!(!status.is_success() && refusal(&old).contains("report_version_required"), "{status} {old}");
    let (status, missing) = lab.reply("plan/go", &exec, 1, Some(1), None, "keep", "r-noabout").await;
    assert!(!status.is_success() && refusal(&missing).contains("report_version_required"), "{status} {missing}");
    // Answered for the executor, who acts; the lead owns the Ask and is told once, however often Home retries.
    let (status, sent) = lab.reply("plan/go", &exec, 1, Some(1), Some(1), "keep", "r-go").await;
    assert!(status.is_success(), "{status} {sent}");
    lab.delivered("r-go").await;
    let (status, again) = lab.reply("plan/go", &exec, 1, Some(1), Some(1), "keep", "r-go").await;
    assert!(status.is_success(), "the same reply again: {status} {again}");
    let receipt = lab.ws.store.receipt(&exec, "r-go").unwrap().expect("one message");
    assert!(receipt.input.text.contains("It decides on report plan v1."), "{}", receipt.input.text);
    assert!(receipt.input.text.contains("Lab Lead resolves it."), "{}", receipt.input.text);
    assert_eq!(lab.received("It decides on report plan v1."), 1, "the runtime got the reply once, its letter whole");
    assert_eq!(lab.copies(LEAD).await.len(), 1, "the owner told once");
    assert!(lab.copies(&exec).await.is_empty());
    let home = lab.home().await;
    assert_eq!(section(&home, "plan/go")["ask"]["state"], "replied");
    assert!(home["needsYou"].as_array().unwrap().iter().all(|n| n["sectionKey"] != "plan/go"), "answered: not in Needs you");

    // ---- An edit of the report: the open decision must be answered for the version now shown.
    let (ok, edited) = lab.write(LEAD, "w3", json!([
        {"op":"edit","key":"plan","elements":{"note":{"type":"Markdown","props":{"text":"Layout B keeps the row on one line, also in dark."}}}},
    ])).await;
    assert!(ok, "{edited}");
    let home = lab.home().await;
    assert_eq!(section(&home, "plan")["version"], 2);
    assert_eq!(section(&home, "plan/fold")["ask"]["round"], json!(round), "an edit opens no new round");
    let (status, stale) = lab.reply("plan/fold", &exec, 1, Some(1), Some(1), "yes", "r-fold-1").await;
    assert!(!status.is_success() && refusal(&stale).contains("report_changed"), "{status} {stale}");
    let (status, fold) = lab.reply("plan/fold", &exec, 1, Some(1), Some(2), "yes", "r-fold-2").await;
    assert!(status.is_success(), "{status} {fold}");
    lab.delivered("r-fold-2").await;
    assert!(lab.ws.store.receipt(&exec, "r-fold-1").unwrap().is_none(), "the refused reply sent nothing");

    // ---- A check: its version, its fixed reply; the letter says a check approves nothing irreversible.
    let (status, ok_check) = lab.reply("rail", &exec, 1, Some(1), Some(1), "ok", "r-rail").await;
    assert!(status.is_success(), "{status} {ok_check}");
    lab.delivered("r-rail").await;
    let text = lab.ws.store.receipt(&exec, "r-rail").unwrap().unwrap().input.text;
    assert!(text.contains("It is a check of report rail v1; a check approves nothing irreversible."), "{text}");

    // ---- A plain Ask edited after the window drew it: an older window is told to reload; a newer one that confirmed
    // on another version than it sends is refused; nothing is sent either way.
    let (ok, _) = lab.write(LEAD, "w4", json!([{"op":"edit","key":"pref","elements":{"note":{"type":"Markdown","props":{"text":"Asked once, for every issue."}}}}])).await;
    assert!(ok);
    let (status, reload) = lab.reply("pref", &exec, 1, None, None, "fold", "r-pref-old").await;
    assert!(!status.is_success() && refusal(&reload).contains("refresh_required"), "{status} {reload}");
    let (status, mismatch) = lab.reply("pref", &exec, 2, Some(1), None, "fold", "r-pref-mix").await;
    assert!(!status.is_success() && refusal(&mismatch).contains("shown_version_mismatch"), "{status} {mismatch}");
    let (status, pref) = lab.reply("pref", &exec, 2, Some(2), None, "fold", "r-pref").await;
    assert!(status.is_success(), "{status} {pref}");
    lab.delivered("r-pref").await;
    for id in ["r-old", "r-noabout", "r-fold-1", "r-pref-old", "r-pref-mix"] {
        assert!(lab.ws.store.receipt(&exec, id).unwrap().is_none(), "{id} sent nothing");
    }
    // Four replies reached the runtime, each once; the owner has one copy of each, none of a refusal or a retry.
    assert_eq!(lab.received("Lab Lead resolves it."), 4);
    let copied: Vec<String> = lab.copies(LEAD).await.iter().map(|m| m["metadata"]["key"].as_str().unwrap().to_owned()).collect();
    assert_eq!(copied, ["plan/go", "plan/fold", "rail", "pref"], "one copy per reply");

    // ---- A file replaced under the same name and size is a different file to Home.
    std::fs::write(&shot, "layout B, other take").unwrap();
    let (ok, replaced) = lab.write(LEAD, "w5", json!([
        {"op":"put","key":"shots","kind":"report","title":"Screens","body":body("Screens."),"attachments":[{"name":"shot.txt","path":shot}]},
    ])).await;
    assert!(ok, "{replaced}");
    let home = lab.home().await;
    let other = section(&home, "shots")["attachments"][0]["contentId"].as_str().unwrap().to_owned();
    assert_ne!(other, first, "same name and size, other content");

    // ---- What the owner reads: both answered Asks wait for it to resolve them.
    let (ok, brief) = lab.mcp(LEAD, "brief_get", json!({"keys":[]})).await;
    assert!(ok);
    let replied: Vec<String> = brief["you"]["repliedAsks"].as_array().unwrap().iter()
        .map(|a| a["key"].as_str().unwrap_or_default().to_owned()).collect();
    for key in ["plan/go", "plan/fold", "rail", "pref"] {
        assert!(replied.iter().any(|k| k == key), "{key} in repliedAsks: {replied:?}");
    }
}
