//! R-112 M9: one dispatch's designated routing candidate, preferred or required, the
//! user's own or a lead's as the user approved it on Home, in a Workspace of the
//! test's own whose scheduler runs no pass but the test's. Synthetic values only.
use crate::{
    collaboration_store::executor_dispatch::{LocalDefault, Next},
    model::AgentDetail,
    routing_keys::{Provider, Secret, Store as KeyStore},
    store::Store,
    workspace::Workspace,
};
use rusqlite::OptionalExtension;
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::Arc};

struct Lab {
    _dir: tempfile::TempDir,
    ws: Arc<Workspace>,
    project: String,
}

fn agent(store: &Store, id: &str, harness: &str) {
    let detail: AgentDetail = serde_json::from_value(json!({"agent":{"id":id,"name":format!("Agent {id}"),"cwd":"/synthetic/work",
        "model":"","harness":harness,"color":"sage","status":"offline","createdAt":"now","updatedAt":"now",
        "unreadCount":0,"pendingCount":0,"lastSeq":0,"reviewedSeq":0},"turns":[],"pending":[],"artifacts":[]})).unwrap();
    store.insert(&detail).unwrap();
}

/// OpenCode on DeepSeek's key, which is set.
fn deepseek() -> Value {
    json!({"id": "c-deepseek", "enabled": true, "harness": "opencode", "model": "deepseek/deepseek-flash",
        "credential": {"kind": "apiKey", "keyId": "deepseek"}, "conditions": []})
}

/// Codex on the host's login.
fn codex() -> Value {
    json!({"id": "c-codex", "enabled": true, "harness": "codex", "model": "gpt-test", "credential": {"kind": "login"}, "conditions": []})
}

fn claude() -> Value {
    json!({"id": "c-claude", "enabled": true, "harness": "claude", "model": "opus", "credential": {"kind": "login"}, "conditions": []})
}

/// OpenCode on a key that isn't set until a test sets it: it can't be given now.
fn later() -> Value {
    json!({"id": "c-later", "enabled": true, "harness": "opencode", "model": "deepseek/deepseek-pro",
        "credential": {"kind": "apiKey", "keyId": "later"}, "conditions": []})
}

/// Codex in a home that isn't listed: it never holds.
fn never() -> Value {
    json!({"id": "c-never", "enabled": true, "harness": "codex", "model": "gpt-never", "credential": {"kind": "codexHome", "id": "unlisted"}, "conditions": []})
}

fn off(mut candidate: Value) -> Value {
    candidate["enabled"] = json!(false);
    candidate
}

fn code(error: &anyhow::Error) -> String {
    format!("{error:#}").split(':').next().unwrap_or_default().to_owned()
}

impl Lab {
    /// A Project ("Lab", its folder on this host) with the leads "lead" and "other" (never started) and the
    /// templates "writer" (follows routing) and "reviewer" (fixed: Codex on the host's login).
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("project");
        std::fs::create_dir_all(&folder).unwrap();
        let folder = std::fs::canonicalize(folder).unwrap().to_string_lossy().into_owned();
        let ws = Workspace::new(dir.path().join("data"), dir.path().to_string_lossy().into(), "unused-codex".into()).unwrap();
        ws.executor_slots.quiet.store(true, std::sync::atomic::Ordering::Relaxed);
        KeyStore::of(&ws.data_dir).put_local("deepseek", Provider::Deepseek, Secret::new("sk-test-m9-designation-0000".into())).unwrap();
        let project = ws.store.create_project("Lab", BTreeMap::from([("local".into(), folder)])).unwrap().id;
        for lead in ["lead", "other"] {
            agent(&ws.store, lead, "claude");
            ws.store.set_agent_project(lead, Some(&project)).unwrap();
        }
        crate::agent_roles::save(&ws.store, &project, 0, vec!["lead".into(), "other".into()]).unwrap();
        ws.store.db.write().unwrap().execute("INSERT INTO workspace_meta(key,value) VALUES('executors.templates',?1)",
            [json!({"version": 1, "templates": [{"id": "writer", "label": "Writer"},
                {"id": "reviewer", "label": "Reviewer", "harness": "codex", "routing": "fixed"}]}).to_string()]).unwrap();
        Lab { _dir: dir, ws, project }
    }

    fn policy(&self, candidates: Vec<Value>) -> i64 {
        let version = self.ws.store.routing_policy().unwrap().version;
        self.ws.store.save_routing_policy(version, json!({"enabled": true, "whenNone": "wait", "candidates": candidates})).unwrap().unwrap();
        self.ws.store.routing_policy().unwrap().version
    }

    fn routing_off(&self) {
        let mut stored = self.ws.store.routing_policy().unwrap();
        stored.policy["enabled"] = json!(false);
        self.ws.store.save_routing_policy(stored.version, stored.policy).unwrap().unwrap();
    }

    async fn task(&self, title: &str) -> String {
        self.ws.collaboration_call(None, "task_create", json!({"requestId": format!("create {title}"), "title": title, "projectId": self.project}))
            .await.unwrap()["task"]["id"].as_str().unwrap().to_owned()
    }

    async fn version(&self, task: &str) -> Value {
        self.ws.collaboration_call(None, "task_get", json!({"taskId": task, "view": "current"})).await.unwrap()["current"]["version"].clone()
    }

    /// `task` dispatched by `actor` (None: the user) under `request` with `executor`: its executor's id, or the refusal.
    async fn dispatch(&self, actor: Option<&str>, request: &str, task: &str, executor: Value) -> anyhow::Result<String> {
        let input = json!({"requestId": request, "taskId": task, "expectedVersion": self.version(task).await, "executor": executor});
        Ok(self.ws.collaboration_call(actor, "task_dispatch", input).await?["agentId"].as_str().unwrap().to_owned())
    }

    /// The lead's Ask `key` proposing `candidate` (with `harness` and `model`) as `mode` for `task`, at the policy's
    /// version now, until an hour from now; owned by `owner`, open.
    fn ask(&self, key: &str, owner: &str, task: &str, candidate: &str, mode: &str) {
        let stored = self.ws.store.routing_policy().unwrap();
        let found = stored.policy["candidates"].as_array().unwrap().iter().find(|c| c["id"] == candidate).cloned().unwrap_or(json!({}));
        let expires = (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339();
        let data = json!({"title": "Designate a model?", "ask": {
            "question": format!("Give {task}'s executor {} ({mode})?", found["model"].as_str().unwrap_or_default()),
            "reply": {"options": [{"id": "approve", "label": "Approve"}, {"id": "decline", "label": "Decline"}]},
            "designation": {"taskId": task, "candidateId": candidate, "harness": found["harness"], "model": found["model"],
                "policyVersion": stored.version, "mode": mode, "reason": "The parser's design needs a strong model.", "expiresAt": expires}}});
        self.ws.store.db.write().unwrap().execute(
            "INSERT INTO project_brief_sections(project_id,key,live,kind,version,owner_id,owner_name,data,ask_state,ask_since,updated_at)
             VALUES(?1,?2,1,'ask',1,?3,?3,?4,'open',?5,?5)",
            rusqlite::params![self.project, key, owner, data.to_string(), crate::model::now()]).unwrap();
    }

    /// The user's reply on Home to the Ask `key`, choosing `choice` (None: words only), as Home keeps it.
    fn reply(&self, key: &str, choice: Option<&str>) {
        let snapshot = json!({"choice": choice.map(|id| json!({"id": id, "label": id})), "text": "ok"});
        self.ws.store.db.write().unwrap().execute(
            "UPDATE project_brief_sections SET ask_state='replied',replied_at=?3,reply_text='ok',reply_snapshot=?4 WHERE project_id=?1 AND key=?2 AND live=1",
            rusqlite::params![self.project, key, crate::model::now(), snapshot.to_string()]).unwrap();
    }

    fn set_ask(&self, key: &str, column: &str, value: &str) {
        self.ws.store.db.write().unwrap().execute(&format!("UPDATE project_brief_sections SET {column}=?3 WHERE project_id=?1 AND key=?2 AND live=1"),
            rusqlite::params![self.project, key, value]).unwrap();
    }

    fn route(&self, agent: &str) -> Value {
        let raw: String = self.ws.store.db.read().unwrap()
            .query_row("SELECT route_json FROM executor_dispatches WHERE agent_id=?1", [agent], |r| r.get(0)).unwrap();
        serde_json::from_str(&raw).unwrap()
    }

    fn harness(&self, agent: &str) -> String {
        let raw: String = self.ws.store.db.read().unwrap().query_row("SELECT data FROM agents WHERE id=?1", [agent], |r| r.get(0)).unwrap();
        serde_json::from_str::<Value>(&raw).unwrap()["agent"]["harness"].as_str().unwrap().to_owned()
    }

    /// What its dispatch's materials keep of its template, the designation included.
    fn given(&self, agent: &str) -> Value {
        let raw: String = self.ws.store.db.read().unwrap()
            .query_row("SELECT template_json FROM executor_dispatches WHERE agent_id=?1", [agent], |r| r.get(0)).unwrap();
        serde_json::from_str(&raw).unwrap()
    }

    fn uses(&self) -> i64 {
        self.ws.store.db.read().unwrap().query_row("SELECT COUNT(*) FROM routing_designation_uses", [], |r| r.get(0)).unwrap()
    }

    /// Rows of dispatches to new executors, made or not.
    fn dispatches(&self) -> i64 {
        self.ws.store.db.read().unwrap().query_row("SELECT COUNT(*) FROM executor_dispatches", [], |r| r.get(0)).unwrap()
    }

    /// A rebuild of `agent` begun for its dispatcher `actor`, as a definite start failure begins one.
    fn rebuild_pending(&self, agent: &str, actor: &str) {
        let begun = self.ws.store.db.write().unwrap().execute(
            "INSERT INTO executor_rebuilds(from_agent,actor,request_id,task_id,reason,state,created_at,updated_at)
             SELECT agent_id,actor,request_id,task_id,'its start failed','pending',?3,?3 FROM executor_dispatches WHERE agent_id=?1 AND actor=?2",
            rusqlite::params![agent, actor, crate::model::now()]).unwrap();
        assert_eq!(begun, 1);
    }
}

fn designate(candidate: &str, mode: &str, ask: Option<&str>) -> Value {
    let mut executor = json!({"templateId": "writer", "designation": {"candidateId": candidate, "mode": mode}});
    if let Some(ask) = ask {
        executor["designation"]["askKey"] = json!(ask);
    }
    executor
}

/// The user's own designation needs no Ask: preferred gives its candidate when it can be given, over the first
/// that holds, and else falls back to routing as usual, the route and the materials saying where it went and why.
#[tokio::test]
async fn the_users_own_designation_gives_its_candidate_or_falls_back_when_preferred() {
    let lab = Lab::new();
    lab.policy(vec![claude(), codex(), later()]);
    let task = lab.task("Write the parser").await;
    let agent = lab.dispatch(None, "d1", &task, designate("c-codex", "preferred", None)).await.unwrap();
    let route = lab.route(&agent);
    assert_eq!((route["chosen"].clone(), route["designation"]["outcome"].clone(), route["designation"]["by"].clone()),
        (json!("c-codex"), json!("designated"), json!("user")), "{route}");
    assert_eq!(lab.harness(&agent), "codex");
    assert_eq!(lab.given(&agent)["designation"]["model"], "gpt-test");
    assert_eq!(lab.uses(), 0, "the user's own uses no approval");

    let task = lab.task("Write the lexer").await;
    let agent = lab.dispatch(None, "d2", &task, designate("c-later", "preferred", None)).await.unwrap();
    let route = lab.route(&agent);
    let d = &route["designation"];
    assert_eq!((route["chosen"].clone(), d["outcome"].clone(), d["chosen"].clone(), d["designated"]["reasons"][0]["code"].clone()),
        (json!("c-claude"), json!("fellBack"), json!("c-claude"), json!("keyMissing")), "{route}");
    assert!(d["reason"].as_str().unwrap().contains("later"), "{d}");

    // The user's own names no Ask.
    let task = lab.task("Write the printer").await;
    let refused = lab.dispatch(None, "d3", &task, designate("c-codex", "preferred", Some("yn-1/model"))).await.unwrap_err();
    assert_eq!(code(&refused), "invalid_input");
}

/// A required designation it can't be given now refuses the dispatch and uses nothing: no executor, the approval
/// still unused, so once the candidate can be given the same approval dispatches it. Routing off or a fixed
/// template has nothing to designate.
#[tokio::test]
async fn a_required_designation_it_cant_be_given_now_refuses_the_dispatch_and_uses_nothing() {
    let lab = Lab::new();
    lab.policy(vec![claude(), later()]);
    let task = lab.task("Design the parser").await;
    lab.ask("yn-1/model", "lead", &task, "c-later", "required");
    lab.reply("yn-1/model", Some("approve"));
    let refused = lab.dispatch(Some("lead"), "d1", &task, designate("c-later", "required", Some("yn-1/model"))).await.unwrap_err();
    assert_eq!(code(&refused), "designation_unavailable", "{refused:#}");
    assert!(format!("{refused:#}").contains("The routing key later is not set"), "{refused:#}");
    assert_eq!((lab.uses(), lab.dispatches()), (0, 0), "nothing was dispatched or used");

    KeyStore::of(&lab.ws.data_dir).put_local("later", Provider::Deepseek, Secret::new("sk-test-m9-later-0000".into())).unwrap();
    let agent = lab.dispatch(Some("lead"), "d2", &task, designate("c-later", "required", Some("yn-1/model"))).await.unwrap();
    let route = lab.route(&agent);
    assert_eq!((route["chosen"].clone(), route["designation"]["outcome"].clone(), route["designation"]["by"].clone(),
        route["designation"]["approval"]["askKey"].clone()), (json!("c-later"), json!("designated"), json!("lead"), json!("yn-1/model")), "{route}");
    assert_eq!(lab.uses(), 1);

    let task = lab.task("Review the parser").await;
    let fixed = lab.dispatch(None, "d3", &task, json!({"templateId": "reviewer", "designation": {"candidateId": "c-claude", "mode": "preferred"}}))
        .await.unwrap_err();
    assert_eq!(code(&fixed), "designation_needs_routing");
    lab.routing_off();
    let off = lab.dispatch(None, "d4", &task, designate("c-claude", "preferred", None)).await.unwrap_err();
    assert_eq!(code(&off), "designation_needs_routing");
    assert_eq!(lab.dispatches(), 1);
}

/// A lead's designation is the user's approve on that very version of the lead's own Ask, for this task, this
/// candidate and this mode, unexpired, with the routing policy as it was: each other case is refused, in either
/// mode, and writes and uses nothing. Words, a decline, or no answer approve nothing.
#[tokio::test]
async fn a_leads_designation_needs_the_users_approve_on_that_very_version() {
    let lab = Lab::new();
    lab.policy(vec![claude(), codex()]);
    let task = lab.task("Design the parser").await;
    let other = lab.task("Design the lexer").await;
    let refuse = |request: &'static str, executor: Value, actor: &'static str| {
        let (lab, task) = (&lab, task.clone());
        async move { code(&lab.dispatch(Some(actor), request, &task, executor).await.unwrap_err()) }
    };
    assert_eq!(refuse("r1", designate("c-codex", "preferred", None), "lead").await, "designation_ask_required");
    assert_eq!(refuse("r2", designate("c-codex", "preferred", Some("yn-1/none")), "lead").await, "designation_ask_missing");

    lab.ask("yn-1/model", "lead", &task, "c-codex", "preferred");
    assert_eq!(refuse("r3", designate("c-codex", "preferred", Some("yn-1/model")), "lead").await, "designation_not_approved", "unanswered");
    lab.reply("yn-1/model", None);
    assert_eq!(refuse("r4", designate("c-codex", "preferred", Some("yn-1/model")), "lead").await, "designation_not_approved", "words only");
    lab.reply("yn-1/model", Some("decline"));
    assert_eq!(refuse("r5", designate("c-codex", "preferred", Some("yn-1/model")), "lead").await, "designation_declined");
    lab.reply("yn-1/model", Some("approve"));
    assert_eq!(refuse("r6", designate("c-codex", "preferred", Some("yn-1/model")), "other").await, "designation_not_yours");
    assert_eq!(refuse("r7", designate("c-claude", "preferred", Some("yn-1/model")), "lead").await, "designation_mismatch", "another candidate");
    assert_eq!(refuse("r8", designate("c-codex", "required", Some("yn-1/model")), "lead").await, "designation_mismatch", "another mode");
    let elsewhere = lab.dispatch(Some("lead"), "r9", &other, designate("c-codex", "preferred", Some("yn-1/model"))).await.unwrap_err();
    assert_eq!(code(&elsewhere), "designation_other_task");

    // Written again after the reply (an edit keeps the reply), it was never answered.
    lab.set_ask("yn-1/model", "updated_at", &(chrono::Utc::now() + chrono::Duration::seconds(1)).to_rfc3339());
    assert_eq!(refuse("r10", designate("c-codex", "preferred", Some("yn-1/model")), "lead").await, "designation_ask_changed");
    lab.set_ask("yn-1/model", "updated_at", "2000-01-01T00:00:00+00:00");

    let expired = json!((chrono::Utc::now() - chrono::Duration::minutes(1)).to_rfc3339());
    let data: String = lab.ws.store.db.read().unwrap().query_row("SELECT data FROM project_brief_sections WHERE key='yn-1/model'", [], |r| r.get(0)).unwrap();
    let mut data: Value = serde_json::from_str(&data).unwrap();
    let kept = data["ask"]["designation"]["expiresAt"].clone();
    data["ask"]["designation"]["expiresAt"] = expired;
    lab.set_ask("yn-1/model", "data", &data.to_string());
    assert_eq!(refuse("r11", designate("c-codex", "preferred", Some("yn-1/model")), "lead").await, "designation_expired");
    data["ask"]["designation"]["expiresAt"] = kept;
    lab.set_ask("yn-1/model", "data", &data.to_string());

    lab.policy(vec![claude(), codex(), never()]);
    assert_eq!(refuse("r12", designate("c-codex", "preferred", Some("yn-1/model")), "lead").await, "designation_policy_changed");
    lab.policy(vec![claude(), off(codex())]);
    assert_eq!(refuse("r13", designate("c-codex", "preferred", Some("yn-1/model")), "lead").await, "designation_candidate_off");
    assert_eq!((lab.uses(), lab.dispatches()), (0, 0), "nothing was dispatched or used");
}

/// One approval gives one executor: a retry of its dispatch replays it, any other request is refused, a lead's
/// request named as a rebuild with no rebuild begun included, and two dispatches at once give one executor.
#[tokio::test]
async fn an_approval_gives_one_executor_once() {
    let lab = Lab::new();
    lab.policy(vec![claude(), codex()]);
    let task = lab.task("Design the parser").await;
    lab.ask("yn-1/model", "lead", &task, "c-codex", "required");
    lab.reply("yn-1/model", Some("approve"));
    let executor = designate("c-codex", "required", Some("yn-1/model"));
    let input = json!({"requestId": "once", "taskId": task, "expectedVersion": lab.version(&task).await, "executor": executor});
    let first = lab.ws.collaboration_call(Some("lead"), "task_dispatch", input.clone()).await.unwrap();
    let again = lab.ws.collaboration_call(Some("lead"), "task_dispatch", input).await.unwrap();
    assert_eq!(first["agentId"], again["agentId"], "the same request replays its answer");
    assert_eq!(lab.uses(), 1);
    let twice = lab.dispatch(Some("lead"), "twice", &task, executor.clone()).await.unwrap_err();
    assert_eq!(code(&twice), "designation_used", "{twice:#}");
    let named = lab.dispatch(Some("lead"), &format!("rebuild:{}", first["agentId"].as_str().unwrap()), &task, executor.clone()).await.unwrap_err();
    assert_eq!(code(&named), "designation_used", "no rebuild was begun: {named:#}");

    // Two at once, each in its own dispatch transaction: one is made, the other finds the approval used.
    let task = lab.task("Design the lexer").await;
    lab.ask("yn-2/model", "lead", &task, "c-codex", "preferred");
    lab.reply("yn-2/model", Some("approve"));
    let gathered = Arc::new(lab.ws.routing_gathered().await.unwrap());
    let version = lab.version(&task).await;
    let begins: Vec<_> = ["one", "two"].into_iter().map(|request| {
        let (store, gathered) = (lab.ws.store.clone(), gathered.clone());
        let input = json!({"requestId": request, "taskId": task, "expectedVersion": version,
            "executor": designate("c-codex", "preferred", Some("yn-2/model"))});
        std::thread::spawn(move || store.executor_dispatch_begin_routed(Some("lead"), input, LocalDefault::Unread, Some(gathered.as_ref())))
    }).collect();
    let ends: Vec<_> = begins.into_iter().map(|b| b.join().unwrap()).collect();
    let made = ends.iter().filter(|end| matches!(end, Ok(Next::Create(_)))).count();
    let used: Vec<String> = ends.iter().filter_map(|end| end.as_ref().err()).map(code).collect();
    assert_eq!((made, used), (1, vec!["designation_used".to_owned()]));
    assert_eq!(lab.uses(), 2);
}

/// A preferred designation's executor waiting for a candidate takes its candidate first once it can be given;
/// a required one queued for its candidate that can't be given it any more stops, even with another that holds,
/// and its start is refused saying why; routing turned off while it waits stops it too, never releasing it.
#[tokio::test]
async fn after_its_dispatch_a_designation_keeps_its_mode() {
    let lab = Lab::new();
    lab.policy(vec![later(), never()]);
    let task = lab.task("Design the parser").await;
    let waiting = lab.dispatch(None, "d1", &task, designate("c-later", "preferred", None)).await.unwrap();
    let route = lab.route(&waiting);
    assert_eq!((route["waiting"].clone(), route["designation"]["outcome"].clone(), route["designation"]["waiting"].clone()),
        (json!(true), json!("fellBack"), json!(true)), "{route}");
    KeyStore::of(&lab.ws.data_dir).put_local("later", Provider::Deepseek, Secret::new("sk-test-m9-later-0000".into())).unwrap();
    lab.policy(vec![never(), later()]);
    lab.ws.route_waiting().await;
    let route = lab.route(&waiting);
    // The policy's version moved, but not the candidate: the user's own binds no version.
    assert_eq!((route["chosen"].clone(), route["at"].clone(), route["designation"]["outcome"].clone()),
        (json!("c-later"), json!("start"), json!("designated")), "{route}");
    assert_eq!(lab.harness(&waiting), "opencode");

    lab.policy(vec![deepseek(), codex()]);
    let task = lab.task("Design the lexer").await;
    lab.ask("yn-2/model", "lead", &task, "c-deepseek", "required");
    lab.reply("yn-2/model", Some("approve"));
    let queued = lab.dispatch(Some("lead"), "d2", &task, designate("c-deepseek", "required", Some("yn-2/model"))).await.unwrap();
    assert_eq!(lab.route(&queued)["chosen"], "c-deepseek");
    // Its candidate is turned off before it starts: Codex holds, and is not given.
    lab.policy(vec![off(deepseek()), codex()]);
    lab.ws.route_waiting().await;
    let route = lab.route(&queued);
    assert_eq!((route["waiting"].clone(), route["chosen"].clone(), route["stopped"]["code"].clone(), route["designation"]["outcome"].clone()),
        (json!(false), Value::Null, json!("designationUnavailable"), json!("stopped")), "{route}");
    assert_eq!(lab.harness(&queued), "opencode", "never made another candidate's");
    let why = super::super::dispatch::stopped_start(&route).expect("its start is refused");
    assert!(why.starts_with("designation_unavailable: Its required candidate c-deepseek can't be given to it now: it is turned off"), "{why}");
    lab.ws.route_waiting().await;
    assert_eq!(lab.route(&queued), route, "stopped, it is not routed again");

    // Waiting for its required candidate when routing is turned off: it stops, not released onto the host's login.
    lab.policy(vec![deepseek(), codex()]);
    let task = lab.task("Design the printer").await;
    lab.ask("yn-3/model", "lead", &task, "c-deepseek", "required");
    lab.reply("yn-3/model", Some("approve"));
    let held = lab.dispatch(Some("lead"), "d3", &task, designate("c-deepseek", "required", Some("yn-3/model"))).await.unwrap();
    let mut route = lab.route(&held);
    route["waiting"] = json!(true);
    lab.ws.store.set_routing_route(&held, &route).unwrap();
    lab.routing_off();
    lab.ws.route_waiting().await;
    let route = lab.route(&held);
    assert_eq!((route["stopped"]["code"].clone(), route.get("released")), (json!("designationUnavailable"), None), "{route}");
}

/// The rebuild of a designated executor repeats its dispatch with the designation it used: a required one whose
/// candidate already failed to start it is refused (Core then blocks the task), a preferred one falls back.
#[tokio::test]
async fn a_rebuild_keeps_the_mode_it_was_approved_with() {
    let lab = Lab::new();
    lab.policy(vec![claude(), codex()]);
    let task = lab.task("Design the parser").await;
    lab.ask("yn-1/model", "lead", &task, "c-codex", "required");
    lab.reply("yn-1/model", Some("approve"));
    let executor = designate("c-codex", "required", Some("yn-1/model"));
    let first = lab.dispatch(Some("lead"), "d1", &task, executor.clone()).await.unwrap();
    // The lead resolves its Ask once dispatched; the rebuild needs it no more.
    lab.set_ask("yn-1/model", "ask_state", "resolved");
    lab.rebuild_pending(&first, "agent:lead");
    let rebuilt = lab.dispatch(Some("lead"), &format!("rebuild:{first}"), &task, executor).await.unwrap_err();
    assert_eq!(code(&rebuilt), "designation_unavailable", "{rebuilt:#}");
    assert!(format!("{rebuilt:#}").contains("It already failed to start this executor"), "{rebuilt:#}");
    assert_eq!(lab.uses(), 1, "the rebuild used no other approval");

    let task = lab.task("Design the lexer").await;
    lab.ask("yn-2/model", "lead", &task, "c-codex", "preferred");
    lab.reply("yn-2/model", Some("approve"));
    let executor = designate("c-codex", "preferred", Some("yn-2/model"));
    let first = lab.dispatch(Some("lead"), "d2", &task, executor.clone()).await.unwrap();
    lab.rebuild_pending(&first, "agent:lead");
    let rebuilt = lab.dispatch(Some("lead"), &format!("rebuild:{first}"), &task, executor).await.unwrap();
    let route = lab.route(&rebuilt);
    assert_eq!((route["chosen"].clone(), route["designation"]["outcome"].clone(), route["designation"]["approval"]["askKey"].clone()),
        (json!("c-claude"), json!("fellBack"), json!("yn-2/model")), "{route}");
    assert_eq!(lab.uses(), 2);
    let used: Option<String> = lab.ws.store.db.read().unwrap()
        .query_row("SELECT request_id FROM routing_designation_uses WHERE ask_key='yn-2/model'", [], |r| r.get(0)).optional().unwrap();
    assert_eq!(used.as_deref(), Some("d2"), "used by the dispatch the rebuild repeats");

    // While Core rebuilds an executor of one task, a dispatch of another task named as that rebuild takes nothing
    // of its designation: it is checked as any lead's, against its own Ask.
    let task = lab.task("Design the printer").await;
    let other = lab.task("Design the formatter").await;
    lab.ask("yn-3/model", "lead", &task, "c-codex", "preferred");
    lab.reply("yn-3/model", Some("approve"));
    let executor = designate("c-codex", "preferred", Some("yn-3/model"));
    let first = lab.dispatch(Some("lead"), "d3", &task, executor.clone()).await.unwrap();
    lab.rebuild_pending(&first, "agent:lead");
    let elsewhere = lab.dispatch(Some("lead"), &format!("rebuild:{first}"), &other, executor).await.unwrap_err();
    assert_eq!(code(&elsewhere), "designation_other_task", "{elsewhere:#}");
    assert_eq!(lab.uses(), 3);
}
