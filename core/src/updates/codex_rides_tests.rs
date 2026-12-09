//! A Core update with a remote Codex Turn waiting for a command's approval
//! (YN-280): the update leaves it on its machine's app-server instead of
//! waiting for it (`Keep::Rides`), only once the candidate says it takes such
//! a session back and only while the Turn waits for that approval alone.
//! Detach closes this Core's connection to the app-server as a dropped one
//! and asks the machine nothing: the app-server is never stopped and the
//! approval never answered. What the next Core takes back over real SSH is
//! acceptance/yn280-update-remote (check.py, codex_restart.py).
use super::*;
use crate::{
    model::{PendingRequest, RemoteAgent},
    remote::{RemoteMachine, RuntimeRef},
    rpc::Rpc,
    updates::handoff::{Adopts, Keep},
    workspace::Connection,
};
use std::{sync::Mutex, time::Duration};

fn lab(machine: &str) -> (tempfile::TempDir, Arc<Workspace>, Arc<Mutex<Vec<String>>>) {
    let dir = tempfile::tempdir().unwrap();
    let ws = Workspace::new(dir.path().join("data"), dir.path().to_string_lossy().into(), "unused".into()).unwrap();
    let remote = RemoteMachine { id: machine.into(), name: "lab box".into(), target: "tester@192.0.2.10".into(),
                                 codex: "codex".into(), default_cwd: "/fixture".into(), ..Default::default() };
    let mut d: AgentDetail = serde_json::from_value(json!({"agent":{"id":"a","name":"a","cwd":"/fixture","model":"m","color":"sage",
        "harness":"codex","threadId":"t","claudeSessionId":null,"status":"waiting","connectionState":"connected",
        "createdAt":"","updatedAt":"","unreadCount":0,"pendingCount":1,"lastSeq":0,"reviewedSeq":0},
        "turns":[{"id":"turn","status":"inProgress","items":[
            {"id":"m1","type":"agentMessage","text":"Running the check."},
            {"id":"c1","type":"commandExecution","status":"inProgress","command":"echo ran"}]}],
        "pending":[],"artifacts":[]})).unwrap();
    let mut on = RemoteAgent::new(remote.clone());
    on.launch_requested = true;
    on.runtime = Some(RuntimeRef { root: "/r".into(), socket: "/r/app.sock".into(), pid: 4242, codex: "codex".into(), instance_id: "i1".into() });
    d.agent.remote = Some(on);
    d.pending.push(PendingRequest { id: "approval".into(), agent_id: "a".into(), method: "item/commandExecution/requestApproval".into(),
        params: json!({"_runtimeGeneration":7,"_rpcId":0,"threadId":"t","turnId":"turn","itemId":"c1"}), created_at: String::new(), stale: false });
    ws.store.insert(&d).unwrap();
    // Any helper call to the machine (a stop, an ensure) would be listed here.
    let asked = Arc::new(Mutex::new(Vec::<String>::new()));
    let seen = asked.clone();
    crate::remote::STAND_INS.lock().unwrap().push((machine.into(), crate::remote::StandIn {
        answer: Arc::new(move |request: &Value| {
            seen.lock().unwrap().push(request["action"].as_str().unwrap_or_default().to_owned());
            anyhow::bail!("a test machine: no helper call is expected")
        }),
        program: "ssh".into(),
    }));
    (dir, ws, asked)
}

/// The app-server's side of the connection: every message it gets, listed.
async fn connect(ws: &Workspace, dir: &std::path::Path) -> std::path::PathBuf {
    let methods = dir.join("methods");
    let code = r#"import json,sys
for line in sys.stdin:
 r=json.loads(line)
 with open(sys.argv[1],'a') as f:f.write(r.get('method','response')+'\n')
 if 'method' in r and 'id' in r: print(json.dumps({'id':r['id'],'result':{}}),flush=True)
"#;
    let (tx, _rx) = tokio::sync::mpsc::channel(8);
    let rpc = Rpc::spawn("python3", &["-c".into(), code.into(), methods.display().to_string()], tx).await.unwrap();
    ws.rpcs.lock().unwrap().insert("a".into(), Connection { generation: 7, rpc, closing: false, events: None, attachment: Default::default() });
    methods
}

fn keep(ws: &Arc<Workspace>) -> Keep {
    let (agent, activity) = ws.store.update_readiness("a").unwrap();
    ws.handoff_keep(&agent, activity)
}

#[tokio::test]
async fn an_update_leaves_a_remote_codex_turn_waiting_for_approval_on_its_app_server() {
    let (dir, ws, asked) = lab("yn280-codex-rides");
    let methods = connect(&ws, dir.path()).await;
    let codex = Adopts { remote_codex: true, ..Default::default() };

    assert_eq!(keep(&ws), Keep::Unplanned, "no update planned");
    ws.handoff_plan(Some("op"));
    assert_eq!(keep(&ws), Keep::Waits("remote"), "a candidate that doesn't say it takes such a session back");
    ws.handoff_plan_remote(Adopts { remote_claude: true, ..Default::default() });
    assert_eq!(keep(&ws), Keep::Waits("remote"), "one that takes back remote Claude sessions only");
    ws.handoff_plan_remote(codex);
    assert_eq!(keep(&ws), Keep::Rides);

    // What YN-280 did not show survives a Core stop is waited for.
    let with = |change: fn(&mut crate::store::Meta<'_>)| {
        let ws = ws.clone();
        move || {
            let before = ws.store.detail("a").unwrap();
            ws.store.update_meta("a", "test/change", &json!({}), change).unwrap();
            let kept = keep(&ws);
            ws.store.update_meta("a", "test/restore", &json!({}), move |m| {
                m.agent.status = before.agent.status.clone();
                m.agent.remote = before.agent.remote.clone();
                *m.pending = before.pending.clone();
            }).unwrap();
            kept
        }
    };
    assert_eq!(with(|m| m.agent.status = "working".into())(), Keep::Waits("codexRunning"), "a Turn at work");
    assert_eq!(with(|m| m.pending[0].method = "item/fileChange/requestApproval".into())(), Keep::Waits("codexRunning"), "a file change's approval");
    assert_eq!(with(|m| m.agent.remote.as_mut().unwrap().runtime = None)(), Keep::Waits("remote"), "no app-server recorded");
    assert_eq!(with(|m| m.agent.remote.as_mut().unwrap().machine.contained = true)(), Keep::Waits("remote"), "a contained machine");
    assert_eq!(keep(&ws), Keep::Rides, "as it was");
    ws.rpcs.lock().unwrap().get_mut("a").unwrap().closing = true;
    assert_eq!(keep(&ws), Keep::Waits("notReady"), "a connection being closed");
    ws.rpcs.lock().unwrap().get_mut("a").unwrap().closing = false;

    {
        let runtime = WorkspaceRuntime(ws.clone());
        let blockers = runtime.blockers().unwrap();
        assert!(blockers.len() == 1 && blockers[0].handoff && blockers[0].rides, "{blockers:?}");
        assert!(runtime.sessions().unwrap().is_empty(), "taken back by recovery, not restored as an idle session");
    }
    assert_eq!(ws.park_for_update().await.unwrap(), 0, "nothing of it is parked");

    ws.admission.begin_drain("op").unwrap();
    assert!(ws.admission.try_seal("op").unwrap());
    ws.detach_for_update().await.unwrap();
    let d = ws.store.detail("a").unwrap();
    assert_eq!((d.agent.connection_state.as_str(), d.agent.status.as_str()), ("disconnected", "offline"));
    assert!(d.agent.error.as_deref().is_some_and(|e| e.contains("lab box") && e.contains("新版本会自动接回")), "{:?}", d.agent.error);
    assert_eq!(d.agent.thread_id.as_deref(), Some("t"), "its thread is kept");
    assert_eq!(d.agent.remote.as_ref().unwrap().runtime.as_ref().unwrap().instance_id, "i1", "and its app-server");
    assert_eq!(d.turns[0]["status"], "inProgress", "not marked unknown");
    assert!(d.pending.len() == 1 && d.pending[0].stale, "the approval is not answered here: {:?}", d.pending);
    assert!(ws.rpcs.lock().unwrap().is_empty(), "nothing of it produces after detach");
    assert!(asked.lock().unwrap().is_empty(), "the machine was asked nothing (no stop): {:?}", asked.lock().unwrap());
    let sent = std::fs::read_to_string(&methods).unwrap_or_default();
    assert!(sent.is_empty(), "the app-server was sent nothing (no answer, no interrupt): {sent}");
    {
        // Left on its machine, it holds neither the settle after Detach nor
        // Stop (control.rs), and no second Detach touches it.
        let runtime = WorkspaceRuntime(ws.clone());
        assert!(ws.handoff_left("a"));
        assert!(runtime.blockers().unwrap().is_empty(), "{:?}", runtime.blockers().unwrap());
        assert!(runtime.sessions().unwrap().is_empty());
        ws.detach_for_update().await.unwrap();
        // Should the update end here instead (Abort), it is this Core's
        // again, waited for as any busy session until recovery takes it back.
        ws.handoff_plan(None);
        assert!(!ws.handoff_left("a"));
        ws.handoff_plan(Some("op"));
        ws.handoff_plan_remote(codex);
        let blockers = runtime.blockers().unwrap();
        assert!(blockers.len() == 1 && !blockers[0].handoff && blockers[0].waits.as_deref() == Some("notReady"), "{blockers:?}");
        ws.handoff_plan(None);
    }

    // The next Core, on the same data: offline with its thread, so its
    // remote recovery reconnects it (start_remote_recovery).
    tokio::time::timeout(Duration::from_secs(10), async {
        while Arc::strong_count(&ws) > 1 || Arc::strong_count(&ws.store) > 1 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }).await.expect("the old Workspace to be let go");
    drop(ws);
    let ws = Workspace::new(dir.path().join("data"), dir.path().to_string_lossy().into(), "unused".into()).unwrap();
    let d = ws.store.detail("a").unwrap();
    assert_eq!((d.agent.connection_state.as_str(), d.agent.thread_id.as_deref()), ("disconnected", Some("t")));
    assert!(d.agent.closed_at.is_none() && d.agent.disconnected_at.is_none(), "recovery takes it up");
    assert_eq!(d.turns[0]["status"], "inProgress");
}
