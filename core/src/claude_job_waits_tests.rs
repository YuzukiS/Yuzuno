//! YN-285: a Claude bridge is sent its Agent's unfinished Jobs when they
//! change, once per change, and never again by a runtime that takes none.
use super::*;
use crate::{claude::{Bridge, Connection}, model::AgentDetail};
use serde_json::Value;
use std::time::Duration;
use tokio::sync::mpsc;

fn workspace() -> (tempfile::TempDir, Arc<Workspace>) {
    let dir = tempfile::tempdir().unwrap();
    let ws = Workspace::new(dir.path().join("data"), dir.path().to_string_lossy().into(), "unused".into()).unwrap();
    let agent: AgentDetail = serde_json::from_value(json!({"agent":{"id":"a","name":"a","cwd":"/w","model":"test","color":"sage",
        "status":"idle","createdAt":"now","updatedAt":"now","unreadCount":0,"pendingCount":0,"lastSeq":0,"reviewedSeq":0},
        "turns":[],"pending":[],"artifacts":[]})).unwrap();
    ws.store.insert(&agent).unwrap();
    ws.store.collaboration_call(None, "task_create", json!({"requestId":"task","title":"Jobs","status":"doing"})).unwrap();
    (dir, ws)
}

/// A Job record of Agent "a" as job_waits reads it (synthetic, no queue).
fn job(ws: &Workspace, id: &str, status: &str) {
    let data = json!({"id":id,"name":"train","status":status,"agentId":"a","cwd":"/w","artifacts":[{"path":"out.json"}]});
    ws.store.db.write().unwrap().execute(
        "INSERT INTO local_jobs(id,task_id,agent_id,status,data) VALUES(?1,(SELECT id FROM collaboration_tasks LIMIT 1),'a',?2,?3)
         ON CONFLICT(id) DO UPDATE SET status=excluded.status, data=excluded.data",
        rusqlite::params![id, status, data.to_string()],
    ).unwrap();
}

fn connect(ws: &Workspace, generation: u64) -> (Arc<Bridge>, mpsc::Receiver<Value>) {
    let (bridge, commands) = Bridge::scripted();
    ws.claudes.lock().unwrap().insert("a".into(), Connection { remote_instance: None, generation, bridge: bridge.clone(), events: None });
    (bridge, commands)
}

/// One round's sync while its bridge answers the command it sent, if any,
/// with `answer`; that command, once the round is over. A round waits for
/// the answer, so how it was taken is recorded when the round ends.
async fn round(ws: &Arc<Workspace>, bridge: &Bridge, commands: &mut mpsc::Receiver<Value>, answer: Result<Value, &str>) -> Option<Value> {
    let started = std::time::Instant::now();
    let sync = tokio::spawn({
        let ws = ws.clone();
        async move { ws.sync_claude_job_waits().await }
    });
    let command = tokio::time::timeout(Duration::from_millis(300), commands.recv()).await.ok().flatten();
    if let Some(command) = &command {
        bridge.answer(command, answer.map_err(|error| anyhow::anyhow!("{error}"))).await;
    }
    sync.await.unwrap();
    assert!(started.elapsed() < ANSWER_WAIT, "a round waits for the answer, not longer");
    command
}

fn sent(ws: &Workspace) -> Option<(u64, Sent)> {
    ws.claude_job_waits.sent.lock().unwrap().get("a").cloned()
}

const JOB: &str = "14a8f641-0b1c-4d2e-8f30-415263748596";
const LATER: &str = "696812c1-1111-4222-8333-944455556666";

#[tokio::test]
async fn a_bridge_is_sent_its_list_as_it_changes_and_a_runtime_that_takes_none_is_sent_no_more() {
    let (_dir, ws) = workspace();
    job(&ws, JOB, "running");
    let (bridge, mut commands) = connect(&ws, 1);
    let accepted = Ok(json!({"accepted":true}));
    // A Core that starts reads every list once.
    let first = round(&ws, &bridge, &mut commands, accepted.clone()).await.expect("the first list");
    assert_eq!(first["op"], "job_waits");
    assert_eq!((first["coreRun"].as_str(), first["version"].as_u64()), (Some(ws.claude_job_waits.run.as_str()), Some(1)));
    assert_eq!(first["jobs"], json!([{"id":JOB,"name":"train","status":"running","cwd":"/w","files":["/w/out.json"]}]));
    // Nothing changed, nothing marked: nothing is read or sent.
    assert!(round(&ws, &bridge, &mut commands, accepted.clone()).await.is_none());
    // A Job changed, but not this list: nothing is sent.
    ws.claude_job_waits.mark();
    assert!(round(&ws, &bridge, &mut commands, accepted.clone()).await.is_none());
    // The Job ended: the list without it replaces the one before. An answer
    // that did not come (a runtime held for an update) is sent again in a
    // later round.
    job(&ws, JOB, "succeeded");
    ws.claude_job_waits.mark();
    let ended = round(&ws, &bridge, &mut commands, Err("Claude 会话正在随 Core 更新交接，请求未发送")).await.expect("the list without the ended Job");
    assert_eq!((ended["version"].clone(), ended["jobs"].clone()), (json!(2), json!([])));
    assert_eq!(sent(&ws), None);
    let again = round(&ws, &bridge, &mut commands, Err("Unknown operation: job_waits")).await.expect("sent again");
    assert_eq!((again["version"].clone(), again["jobs"].clone()), (json!(3), json!([])));
    // A bridge from before this takes none: that runtime is sent no more.
    assert_eq!(sent(&ws), Some((1, Sent::Unsupported)));
    job(&ws, LATER, "queued");
    ws.claude_job_waits.mark();
    assert!(round(&ws, &bridge, &mut commands, accepted.clone()).await.is_none());
    // The Agent's next runtime is a new one: it is sent its list.
    let (next, mut next_commands) = connect(&ws, 2);
    ws.claude_job_waits.mark();
    let fresh = round(&ws, &next, &mut next_commands, accepted).await.expect("the new runtime's list");
    assert_eq!(fresh["jobs"][0]["id"], LATER);
    assert!(commands.try_recv().is_err(), "the old runtime is sent nothing");
    // A runtime that is gone keeps no record.
    ws.claudes.lock().unwrap().remove("a");
    ws.claude_job_waits.mark();
    ws.sync_claude_job_waits().await;
    assert!(ws.claude_job_waits.sent.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_submit_sends_its_agents_list_before_it_answers_and_a_silent_bridge_holds_it_up_only_briefly() {
    let (_dir, ws) = workspace();
    // An Agent with no Claude runtime: nothing to send.
    ws.sync_claude_job_waits_of("a").await;
    assert_eq!(sent(&ws), None);
    let (bridge, mut commands) = connect(&ws, 1);
    job(&ws, JOB, "queued");
    // Not marked, not in a round: the submit sends its Agent's list itself
    // and returns once the bridge took it.
    let submit = tokio::spawn({
        let ws = ws.clone();
        async move { ws.sync_claude_job_waits_of("a").await }
    });
    let command = commands.recv().await.unwrap();
    assert_eq!((command["version"].clone(), command["jobs"][0]["id"].clone()), (json!(1), json!(JOB)));
    assert!(!submit.is_finished(), "the submit waits for its bridge");
    bridge.answer(&command, Ok(json!({"accepted":true}))).await;
    submit.await.unwrap();
    // The same list again is not sent.
    ws.sync_claude_job_waits_of("a").await;
    assert!(commands.try_recv().is_err());
    // A bridge that does not answer holds a submit up for ANSWER_WAIT only,
    // and what it was sent stays recorded while its request goes on.
    job(&ws, LATER, "queued");
    let started = std::time::Instant::now();
    ws.sync_claude_job_waits_of("a").await;
    let waited = started.elapsed();
    assert!(waited >= ANSWER_WAIT && waited < ANSWER_WAIT + Duration::from_secs(2), "{waited:?}");
    let pending = commands.recv().await.unwrap();
    assert_eq!(pending["version"], 2);
    assert!(matches!(sent(&ws), Some((1, Sent::Jobs(list))) if list.contains(LATER)));
}
