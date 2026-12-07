//! YN-267 (R-80): calls Claude Code did not run, kept apart from its reply.
//! Core runs the real bridge (runtimes/claude/bridge.mjs) over a scripted SDK
//! whose frames are those CLI 2.1.337 sent in the YN-267 lab
//! (tests/fixtures/claude_unrun_bridge.mjs), so the whole path from the
//! bridge's frames to Core's record, its inbox, its rail and a restart is
//! exercised without a model.
#[allow(unused_imports)]
use yuzuno_workspace::store::whole::WholeRecord;
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};
use yuzuno_workspace::{model::AgentDetail, workspace::Workspace};

async fn until(ws: &Workspace, id: &str, what: &str, done: impl Fn(&AgentDetail) -> bool) -> AgentDetail {
    for _ in 0..600 {
        let d = ws.store.detail(id).unwrap();
        if done(&d) {
            return d;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let d = ws.store.detail(id).unwrap();
    panic!("timed out waiting for {what}: status {} pending {:?} turns {:#?}", d.agent.status, d.pending, d.turns);
}

fn turn<'a>(d: &'a AgentDetail, id: &str) -> &'a Value {
    d.turns.iter().find(|t| t["id"] == id).unwrap_or_else(|| panic!("no turn {id}: {:#?}", d.turns))
}

fn items<'a>(turn: &'a Value, kind: &str) -> Vec<&'a Value> {
    turn["items"].as_array().unwrap().iter().filter(|i| i["type"] == kind).collect()
}

/// Sends `prompt` and waits for its turn's end.
async fn run(ws: &Arc<Workspace>, id: &str, prompt: &str) -> (String, AgentDetail) {
    let turn_id = ws.claude_send(id, prompt.into()).await.unwrap()["turnId"].as_str().unwrap().to_owned();
    let d = until(ws, id, prompt, |d| d.turns.iter().any(|t| t["id"] == turn_id.as_str() && t["status"] != "inProgress")
        && d.agent.status != "working").await;
    (turn_id, d)
}

/// The turn's final reply, as Core marked it.
fn final_answer(turn: &Value) -> Option<String> {
    items(turn, "agentMessage").into_iter().find(|i| i["phase"] == "final_answer").and_then(|i| i["text"].as_str()).map(str::to_owned)
}

#[tokio::test]
async fn calls_that_did_not_run_stay_apart_from_the_reply_from_bridge_to_record_inbox_and_restart() {
    std::env::set_var("YUZUNO_CLAUDE_BRIDGE", concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/claude_unrun_bridge.mjs"));
    let dir = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap();
    let ws = Workspace::new(dir.path().join("data"), dir.path().to_string_lossy().into(), "unused".into()).unwrap();
    let agent = ws.claude_create("C".into(), String::new(), dir.path().to_string_lossy().into(), "m".into(), None).await.unwrap();
    let id = agent.id.clone();
    let id = id.as_str();
    until(&ws, id, "the bridge", |d| d.agent.connection_state == "connected").await;

    // Auto mode could not check the call: the turn is Claude's reply, and
    // the call is listed as not run, with who decided and why.
    let (unchecked, d) = run(&ws, id, "unchecked").await;
    let t = turn(&d, &unchecked);
    assert_eq!((t["status"].as_str(), &t["error"]), (Some("completed"), &Value::Null), "{t:#}");
    assert_eq!(final_answer(t).as_deref(), Some("The marker file was not written: unchecked."));
    let call = "toolu_fixture_unchecked_1";
    assert_eq!(t["unrun"], json!([{"toolUseId":call,"name":"Bash","by":"classifier","code":"auto_mode_no_check_in_session",
        "unchecked":"no_check_in_session","reason":"Classifier unavailable"}]));
    let tool = items(t, "claudeToolUse")[0];
    assert_eq!(tool["permission"], json!({"outcome":"denied","by":"classifier","code":"auto_mode_no_check_in_session",
        "unchecked":"no_check_in_session","reason":"Classifier unavailable"}));
    assert_eq!(tool["status"], "failed", "the call's own result is kept as Claude gave it");
    assert!(tool["output"].as_str().unwrap().starts_with("Auto mode is unavailable"), "what Claude received stays readable");
    assert_eq!((d.agent.status.as_str(), d.agent.error.as_deref()), ("idle", None));
    let notices = &d.claude_runtime.as_ref().unwrap().notices;
    assert_eq!(notices.len(), 1);
    assert_eq!(notices[0]["tag"], "auto_mode_no_server_check");
    assert!(notices[0]["text"].as_str().unwrap().contains("https://code.claude.com/docs/en/permission-modes"));
    // The rail and the inbox say the reply and how many calls did not run.
    let listed = ws.store.agents().unwrap().into_iter().find(|a| a.id == id).unwrap();
    let summary = listed.work_summary.unwrap();
    assert_eq!((summary.kind.as_str(), summary.unrun), ("result", Some(1)));
    let inbox = ws.store.catchup().unwrap();
    let result = inbox["items"].as_array().unwrap().iter().find(|i| i["kind"] == "result" && i["turnId"] == unchecked.as_str()).unwrap();
    assert_eq!((result["body"].as_str(), result["unrun"].as_u64()), (Some("The marker file was not written: unchecked."), Some(1)));
    assert!(!inbox["items"].as_array().unwrap().iter().any(|i| i["kind"] == "error"), "{inbox:#}");

    // With the error switched off, the same call is listed all the same.
    let (optout, d) = run(&ws, id, "optout").await;
    let t = turn(&d, &optout);
    assert_eq!(t["status"], "completed");
    assert_eq!(t["unrun"][0]["unchecked"], "no_check_in_session");
    assert_eq!(final_answer(t).as_deref(), Some("The marker file was not written: optout."));

    // A deny rule refused it: said as the rule's, with no reason invented.
    let (rule, d) = run(&ws, id, "rule").await;
    let t = turn(&d, &rule);
    assert_eq!(t["status"], "completed");
    assert_eq!(t["unrun"], json!([{"toolUseId":"toolu_fixture_rule_3","name":"Bash","by":"rule"}]));

    // Claude asks: the request carries why, and the user's denial is said as
    // theirs, with their reason.
    let ask = ws.claude_send(id, "ask".into()).await.unwrap()["turnId"].as_str().unwrap().to_owned();
    let d = until(&ws, id, "the request", |d| !d.pending.is_empty()).await;
    let params = &d.pending[0].params;
    assert_eq!(params["decisionReason"], "Claude Code asks before a shell command changes files here (synthetic)");
    assert_eq!(params["blockedPath"], "/work/fixture/fixture-ask.txt");
    ws.respond(&d.pending[0].id, json!({"decision":"deny","message":"keep the folder unchanged (synthetic)"})).await.unwrap();
    let d = until(&ws, id, "the asked turn", |d| d.turns.iter().any(|t| t["id"] == ask.as_str() && t["status"] != "inProgress")
        && d.agent.status == "idle").await;
    let t = turn(&d, &ask);
    assert_eq!(t["status"], "completed");
    assert_eq!(t["unrun"], json!([{"toolUseId":"toolu_fixture_ask_4","name":"Bash","by":"user","reason":"keep the folder unchanged (synthetic)"}]));
    let tool = items(t, "claudeToolUse")[0];
    assert_eq!(tool["permission"], json!({"outcome":"denied","by":"user","reason":"keep the folder unchanged (synthetic)"}));
    assert_eq!(tool["output"], "The user declined this action: keep the folder unchanged (synthetic)");

    // A plain reply leaves nothing unrun.
    let (plain, d) = run(&ws, id, "hello").await;
    assert!(turn(&d, &plain).get("unrun").is_none());
    let listed = ws.store.agents().unwrap().into_iter().find(|a| a.id == id).unwrap();
    assert_eq!(listed.work_summary.unwrap().unrun, None);

    // Another error as well: the turn still failed, and its reply and its
    // unrun call are each still there to read.
    let (mixed, d) = run(&ws, id, "mixed").await;
    let t = turn(&d, &mixed);
    assert_eq!(t["status"], "failed");
    assert!(t["error"]["message"].as_str().unwrap().contains("API Error: 529"), "{t:#}");
    assert_eq!(final_answer(t).as_deref(), Some("The marker file was not written: mixed."));
    assert_eq!(t["unrun"][0]["toolUseId"], "toolu_fixture_mixed_6");
    assert_eq!(d.agent.status, "error");

    // A restart shows the same: read as the app reads them (GET
    // /api/agents/{id} is `client_detail`, then the rail's list and the
    // inbox), before and after reopening. The bridge's tasks hold the
    // Workspace until the Agent is closed and they end.
    let ids = [&unchecked, &optout, &rule, &ask, &plain, &mixed];
    let seen = |ws: &Workspace| {
        let shown = ws.store.client_detail(id).unwrap();
        let turns: Vec<Value> = ids.iter().map(|t| turn(&shown, t).clone()).collect();
        let summary = ws.store.agents().unwrap().into_iter().find(|a| a.id == id).unwrap().work_summary
            .map(|s| (s.kind, s.text, s.unrun));
        let inbox = ws.store.catchup().unwrap();
        let entries: Vec<Value> = inbox["items"].as_array().unwrap().iter()
            .filter(|i| ids.iter().any(|t| i["turnId"] == t.as_str()))
            .map(|i| json!({"kind":i["kind"],"turnId":i["turnId"],"body":i["body"],"unrun":i["unrun"]}))
            .collect();
        (turns, summary, entries)
    };
    // Closing changes none of the Turns: how each ended, its reply and its
    // unrun calls. What is read once it is closed is what a restart must show.
    let said = |d: &AgentDetail| ids.iter().map(|t| { let t = turn(d, t); (t["status"].clone(), t["unrun"].clone(), final_answer(t)) }).collect::<Vec<_>>();
    // The inbox lists an open Agent's entries only: read it while it is open.
    let (_, _, inbox_live) = seen(&*ws);
    assert!(inbox_live.iter().any(|i| i["turnId"] == unchecked.as_str() && i["unrun"] == 1), "{inbox_live:#?}");
    let closed = ws.close_agent(id).await.unwrap();
    assert_eq!(said(&closed), said(&d));
    let (before, summary_before, inbox_before) = seen(&*ws);
    assert_eq!(inbox_before, Vec::<Value>::new(), "a closed Agent's entries leave the inbox");
    drop(ws);
    let started = std::time::Instant::now();
    let ws = loop {
        match Workspace::new(dir.path().join("data"), dir.path().to_string_lossy().into(), "unused".into()) {
            Ok(ws) => break ws,
            Err(_) if started.elapsed() < Duration::from_secs(10) => tokio::time::sleep(Duration::from_millis(100)).await,
            Err(e) => panic!("the Workspace was not released: {e:#}"),
        }
    };
    let (after, summary_after, inbox_after) = seen(&*ws);
    // What the user reads, field by field first, so a difference names itself.
    for (b, a) in before.iter().zip(&after) {
        let id = b["id"].as_str().unwrap();
        assert_eq!((&a["status"], &a["error"]), (&b["status"], &b["error"]), "{id}: how it ended");
        assert_eq!(final_answer(a), final_answer(b), "{id}: its reply");
        assert_eq!(a["unrun"], b["unrun"], "{id}: its calls that did not run, with their IDs and reasons");
        let calls = |t: &Value| items(t, "claudeToolUse").into_iter().map(|i| (i["id"].clone(), i["permission"].clone(), i["status"].clone())).collect::<Vec<_>>();
        assert_eq!(calls(a), calls(b), "{id}: each call's record");
    }
    assert_eq!(summary_after, summary_before, "the rail's line");
    assert_eq!(inbox_after, inbox_before, "the inbox, while the Agent is closed");
    // And the whole of each Turn as the app gets it.
    assert_eq!(after, before);
    // Reopened, the inbox lists the same entries and counts as before.
    ws.reopen_agent(id).await.unwrap();
    let (reopened, _, inbox_reopened) = seen(&*ws);
    assert_eq!(inbox_reopened, inbox_live, "the inbox's entries and counts");
    assert_eq!(said_turns(&reopened), said_turns(&before), "reopening replays no Turn");
    ws.close_agent(id).await.unwrap();
}

/// How each Turn ended, its reply and its unrun calls, as the app reads them.
fn said_turns(turns: &[Value]) -> Vec<(Value, Value, Option<String>)> {
    turns.iter().map(|t| (t["status"].clone(), t["unrun"].clone(), final_answer(t))).collect()
}
