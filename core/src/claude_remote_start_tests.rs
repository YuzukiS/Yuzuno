//! How a Claude Agent's start reaches its host on an SSH machine (YN-280,
//! Lead 67de711a seq 14642): where this Core's runtime is installed, one
//! helper call checks it and finds or starts the host; where it is not, the
//! machine says so to that attempt by name before it looks for any host,
//! and only the launch mark that attempt set alone is taken back. Each test
//! machine is a stand-in for the helper (remote.rs STAND_INS): what it was
//! asked, in order, with the Agent's launch mark as it was at each call.
use super::*;
use crate::{model::RemoteAgent, remote::RemoteMachine, workspace::Workspace};
use std::sync::Mutex as Shared;

const DIGEST: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

/// One helper call: its action, the attempt it named, and the Agent's mark
/// (`launch_requested`, `launch_attempt`) when it was made.
#[derive(Debug, Clone, PartialEq)]
struct Call {
    action: String,
    attempt: Option<String>,
    marked: bool,
    by: Option<String>,
}

/// A Workspace with a remote Claude Agent "a" on machine `machine`, whose
/// helper answers each call with `answer` (given the call and how many of
/// its action came before).
fn lab(machine: &str, answer: impl Fn(&Value, usize) -> anyhow::Result<Value> + Send + Sync + 'static)
    -> (tempfile::TempDir, Arc<Workspace>, RemoteMachine, Arc<Shared<Vec<Call>>>) {
    let dir = tempfile::tempdir().unwrap();
    let ws = Workspace::new(dir.path().join("data"), dir.path().to_string_lossy().into(), "unused".into()).unwrap();
    let remote = RemoteMachine { id: machine.into(), name: "lab box".into(), target: "tester@192.0.2.10".into(), codex: "codex".into(), default_cwd: "/fixture".into(), ..Default::default() };
    let mut d: AgentDetail = serde_json::from_value(json!({"agent":{"id":"a","name":"a","cwd":"/fixture","model":"m","color":"sage",
        "harness":"claude","threadId":null,"claudeSessionId":null,"status":"offline","connectionState":"disconnected",
        "createdAt":"","updatedAt":"","unreadCount":0,"pendingCount":0,"lastSeq":0,"reviewedSeq":0},
        "turns":[],"pending":[],"artifacts":[]})).unwrap();
    d.agent.remote = Some(RemoteAgent::new(remote.clone()));
    ws.store.insert(&d).unwrap();
    let calls = Arc::new(Shared::new(Vec::<Call>::new()));
    let (seen, store) = (calls.clone(), ws.store.clone());
    let stand_in = move |request: &Value| -> anyhow::Result<Value> {
        let action = request["action"].as_str().unwrap_or_default().to_owned();
        let mark = store.agent("a").unwrap().remote.unwrap();
        let before = {
            let mut seen = seen.lock().unwrap();
            let before = seen.iter().filter(|c| c.action == action).count();
            seen.push(Call { action, attempt: request["attempt"].as_str().map(str::to_owned), marked: mark.launch_requested, by: mark.launch_attempt });
            before
        };
        answer(request, before)
    };
    crate::remote::STAND_INS.lock().unwrap().push((machine.into(), crate::remote::StandIn { answer: Arc::new(stand_in), program: "ssh".into() }));
    (dir, ws, remote, calls)
}

fn host(instance: &str) -> Value {
    json!({"root":"/r","socket":"/r/claude.sock","pid":4242,"runtime":"/rt","instanceId":instance})
}

fn missing(request: &Value) -> Value {
    not_started(request, true, false)
}

fn not_started(request: &Value, runtime: bool, node: bool) -> Value {
    json!({"notStarted":true,"attempt":request["attempt"],"runtimeMissing":runtime,"nodeMissing":node})
}

fn mark(ws: &Workspace) -> (bool, Option<String>, Option<String>) {
    let remote = ws.store.agent("a").unwrap().remote.unwrap();
    (remote.launch_requested, remote.launch_attempt, remote.host_instance)
}

fn actions(calls: &Shared<Vec<Call>>) -> Vec<String> {
    calls.lock().unwrap().iter().map(|c| c.action.clone()).collect()
}

/// Installed: one call, made only once the mark is committed; the host
/// that answered is recorded and the mark is no attempt's any more.
#[tokio::test]
async fn an_installed_runtime_takes_one_call_after_the_mark() {
    let (_dir, ws, machine, calls) = lab("yn280-start-installed", |request, _| match request["action"].as_str() {
        Some("claude_ensure") => Ok(host("h1")),
        other => anyhow::bail!("unexpected {other:?}"),
    });
    let found = ws.claude_remote_host(&machine, "a", DIGEST, b"archive").await.unwrap();
    assert_eq!(found.instance_id, "h1");
    let calls = calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert!(calls[0].marked && calls[0].attempt.is_some() && calls[0].by == calls[0].attempt, "{calls:?}");
    assert_eq!(mark(&ws), (true, None, Some("h1".into())));
}

/// Not installed, a new Agent: the machine names this attempt and started
/// nothing, so the mark it set alone is taken back before the upload; the
/// next call that may start the host goes after a new mark of its own.
#[tokio::test]
async fn a_missing_runtime_takes_back_the_mark_its_attempt_set_alone() {
    let (_dir, ws, machine, calls) = lab("yn280-start-missing", |request, before| match (request["action"].as_str(), before) {
        (Some("claude_ensure"), 0) => Ok(missing(request)),
        (Some("claude_upload"), _) => Ok(json!({})),
        (Some("claude_ensure"), _) => Ok(host("h2")),
        (other, _) => anyhow::bail!("unexpected {other:?}"),
    });
    let found = ws.claude_remote_host(&machine, "a", DIGEST, b"archive").await.unwrap();
    assert_eq!(found.instance_id, "h2");
    let calls = calls.lock().unwrap().clone();
    assert_eq!(calls.iter().map(|c| c.action.as_str()).collect::<Vec<_>>(), ["claude_ensure", "claude_upload", "claude_ensure"]);
    assert!(calls[0].marked, "asked after its mark");
    assert!(!calls[1].marked && calls[1].by.is_none(), "taken back before the upload: {calls:?}");
    assert!(calls[2].marked && calls[2].by == calls[2].attempt && calls[2].attempt != calls[0].attempt, "{calls:?}");
    assert_eq!(mark(&ws), (true, None, Some("h2".into())));
}

/// Not installed, and the upload fails: nothing was started there, and the
/// mark says so.
#[tokio::test]
async fn a_failed_upload_after_a_missing_runtime_leaves_no_mark() {
    let (_dir, ws, machine, calls) = lab("yn280-start-upload", |request, _| match request["action"].as_str() {
        Some("claude_ensure") => Ok(missing(request)),
        Some("claude_upload") => anyhow::bail!("a test's upload broke"),
        other => anyhow::bail!("unexpected {other:?}"),
    });
    assert!(ws.claude_remote_host(&machine, "a", DIGEST, b"archive").await.is_err());
    assert_eq!(actions(&calls), ["claude_ensure", "claude_upload"]);
    assert_eq!(mark(&ws), (false, None, None));
}

/// No Node.js on the machine, with or without the runtime: it says so
/// before any host, so the mark is taken back and nothing is uploaded.
#[tokio::test]
async fn missing_node_uploads_nothing_and_takes_back_the_mark() {
    for runtime in [true, false] {
        let (_dir, ws, machine, calls) = lab(&format!("yn280-start-node-{runtime}"), move |request, _| match request["action"].as_str() {
            Some("claude_ensure") => Ok(not_started(request, runtime, true)),
            other => anyhow::bail!("unexpected {other:?}"),
        });
        let error = ws.claude_remote_host(&machine, "a", DIGEST, b"archive").await.unwrap_err();
        assert!(error.to_string().contains("Node.js"), "{error:#}");
        assert_eq!(actions(&calls), ["claude_ensure"]);
        assert!(calls.lock().unwrap()[0].marked);
        assert_eq!(mark(&ws), (false, None, None));
    }
}

/// Not installed, for an Agent whose host was started before: the earlier
/// mark and host stay; this attempt did not set them.
#[tokio::test]
async fn a_missing_runtime_never_takes_back_an_earlier_mark() {
    let (_dir, ws, machine, calls) = lab("yn280-start-earlier", |request, before| match (request["action"].as_str(), before) {
        (Some("claude_ensure"), 0) => Ok(missing(request)),
        (Some("claude_upload"), _) => Ok(json!({})),
        (Some("claude_ensure"), _) => Ok(host("h3")),
        (other, _) => anyhow::bail!("unexpected {other:?}"),
    });
    ws.record_meta("a", "test/earlier", json!({}), |m| {
        let remote = m.agent.remote.as_mut().unwrap();
        remote.launch_requested = true;
        remote.host_instance = Some("h0".into());
    }).await.unwrap();
    ws.claude_remote_host(&machine, "a", DIGEST, b"archive").await.unwrap();
    let calls = calls.lock().unwrap().clone();
    assert!(calls.iter().all(|c| c.marked && c.by.is_none()), "{calls:?}");
    assert_eq!(mark(&ws), (true, None, Some("h3".into())));
}

/// What is no proof that nothing started leaves the mark: the error an
/// older helper gives for a missing runtime (it knows no attempt), an
/// answer naming another attempt, and no answer at all. After a lost
/// answer, the next start (a reconnect) relies on that mark too, so even
/// its own proof takes nothing back.
#[tokio::test]
async fn no_proof_leaves_the_mark_and_a_reconnect_keeps_it() {
    let (_dir, ws, machine, calls) = lab("yn280-start-unproven", |_, _| anyhow::bail!("Claude Runtime 尚未安装到这台机器"));
    assert!(ws.claude_remote_host(&machine, "a", DIGEST, b"archive").await.is_err());
    assert_eq!(actions(&calls), ["claude_ensure"]);
    assert!(mark(&ws).0, "an older helper's error is no proof");

    let (_dir, ws, machine, _calls) = lab("yn280-start-other", |_, _| Ok(json!({"notStarted":true,"attempt":"another","runtimeMissing":true,"nodeMissing":false})));
    let error = ws.claude_remote_host(&machine, "a", DIGEST, b"archive").await.unwrap_err();
    assert!(error.to_string().contains("不属于这次启动"), "{error:#}");
    assert!(mark(&ws).0, "another attempt's answer is no proof");

    let (_dir, ws, machine, _calls) = lab("yn280-start-reasonless", |request, _| Ok(not_started(request, false, false)));
    assert!(ws.claude_remote_host(&machine, "a", DIGEST, b"archive").await.is_err());
    assert!(mark(&ws).0, "an answer that names nothing missing is no proof");

    let (_dir, ws, machine, calls) = lab("yn280-start-lost", |request, before| match (request["action"].as_str(), before) {
        (Some("claude_ensure"), 0) => Ok(json!("never")),
        (Some("claude_ensure"), 1) => Ok(missing(request)),
        (Some("claude_upload"), _) => Ok(json!({})),
        (Some("claude_ensure"), _) => Ok(host("h4")),
        (other, _) => anyhow::bail!("unexpected {other:?}"),
    });
    let lost = tokio::time::timeout(Duration::from_millis(300), ws.claude_remote_host(&machine, "a", DIGEST, b"archive")).await;
    assert!(lost.is_err(), "its answer never came");
    assert!(mark(&ws).0, "no answer is no proof");
    ws.claude_remote_host(&machine, "a", DIGEST, b"archive").await.unwrap();
    let calls = calls.lock().unwrap().clone();
    assert_eq!(calls.iter().map(|c| c.action.as_str()).collect::<Vec<_>>(), ["claude_ensure", "claude_ensure", "claude_upload", "claude_ensure"]);
    assert!(calls[1..].iter().all(|c| c.marked && c.by.is_none()), "the lost attempt's mark stays: {calls:?}");
    assert_eq!(mark(&ws), (true, None, Some("h4".into())));
}
