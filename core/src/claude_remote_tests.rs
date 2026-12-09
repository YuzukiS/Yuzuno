//! A Claude Agent on an SSH machine whose connection drops (YN-279), through
//! Core's normal entries: the real remote-host.mjs, SSH's part played by the
//! attach script Core runs over SSH (remote.rs CLAUDE_ATTACH), and BRIDGE in
//! place of bridge.mjs and its Claude. A dropped SSH session is that attach
//! process killed; a Core restart is the same data folder opened again.
use super::*;
use crate::{model::RemoteAgent, workspace::Workspace};
use std::{
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
};

/// Stands in for bridge.mjs: one session, a Turn per `send` that says
/// "Looking.", then the steps the test writes as `step-<n>.json` in its
/// folder, each applied once, in order: `say`, `ask` (an approval), `end`
/// or `crash`.
/// An answered approval ends the Turn; an allowed one first runs its call
/// (a line in `ran`). Every command it reads is logged in ops.jsonl. Its
/// folder is its argument, or YN_TEST_DIR under the host.
const BRIDGE: &str = r#"
import fs from 'node:fs';
import { join } from 'node:path';
import readline from 'node:readline';
const dir = process.argv[2] || process.env.YN_TEST_DIR;
const out = value => process.stdout.write(JSON.stringify(value) + '\n');
let sessionId = null;
let turnId = null;
const waiting = new Set();
const event = e => out({ type: 'event', turnId, nativeTurnId: turnId, event: e });
const say = (id, text) => event({ type: 'assistant', session_id: sessionId, message: { id, role: 'assistant', content: [{ type: 'text', text }] } });
const end = text => { event({ type: 'result', session_id: sessionId, is_error: false, result: text }); turnId = null; };
const ask = requestId => {
  waiting.add(requestId);
  out({ type: 'permission', turnId, nativeTurnId: turnId, requestId, toolName: 'Bash', input: { command: 'touch ran' },
    toolUseId: `call-${requestId}`, sessionPermissions: [] });
};
const steps = setInterval(() => {
  for (const name of fs.readdirSync(dir).filter(n => /^step-\d+\.json$/.test(n)).sort()) {
    const step = JSON.parse(fs.readFileSync(join(dir, name), 'utf8'));
    fs.rmSync(join(dir, name));
    if (step.say) say(step.id, step.say);
    if (step.ask) ask(step.ask);
    if (step.end) end(step.end);
    // As a crash ends it: at once, without an exit frame of its own.
    if (step.crash) process.exit(3);
  }
}, 20);
readline.createInterface({ input: process.stdin }).on('line', line => {
  const c = JSON.parse(line);
  fs.appendFileSync(join(dir, 'ops.jsonl'), line + '\n');
  const reply = result => out({ type: 'response', id: c.id, result });
  const refuse = error => out({ type: 'response', id: c.id, error });
  switch (c.op) {
    case 'start': sessionId = c.sessionId || 'session-new'; return reply({ started: true, sessionId });
    case 'status': return reply({ ready: !!sessionId, sessionId, turnId, pendingCount: waiting.size, configuring: false, interrupting: false });
    case 'send': turnId = c.turnId; reply({ turnId }); return say('msg-1', 'Looking.');
    case 'respond':
      if (!waiting.delete(c.requestId)) return refuse('Permission request is stale or already answered');
      reply({});
      if (c.decision === 'allow') {
        fs.appendFileSync(join(dir, 'ran'), `${c.requestId}\n`);
        say('msg-ran', 'Ran it.');
        return end('Done.');
      }
      return end('Not run.');
    case 'history_read': return reply({ readId: 'h' });
    case 'history_index': return reply({ entries: [], next: null });
    default:
      // As bridge.mjs answers an operation it doesn't know.
      if (String(c.op).startsWith('host_')) return refuse('Unknown operation');
      return reply({});
  }
});
process.stdin.on('end', () => {
  clearInterval(steps);
  process.stdout.write(JSON.stringify({ type: 'exit' }) + '\n', () => process.exit(0));
});
"#;

/// The installed runtime: the real host with BRIDGE beside it.
fn runtime(dir: &Path) -> Option<PathBuf> {
    for tool in ["node", "python3"] {
        if Command::new(tool).arg("--version").output().is_err() {
            eprintln!("{tool} is not installed; skipped");
            return None;
        }
    }
    let runtime = dir.join("rt");
    std::fs::create_dir_all(&runtime).unwrap();
    std::fs::write(runtime.join("remote-host.mjs"), include_str!("../../runtimes/claude/remote-host.mjs")).unwrap();
    std::fs::write(runtime.join("bridge.mjs"), BRIDGE).unwrap();
    Some(runtime)
}

/// One machine's Claude host, as the helper starts it there, ended with
/// the test.
struct Host {
    root: PathBuf,
    child: Child,
}

impl Drop for Host {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Host {
    fn start(dir: &Path) -> Option<Host> {
        let runtime = runtime(dir)?;
        let root = dir.join("r");
        std::fs::create_dir_all(&root).unwrap();
        let child = Command::new("node")
            .arg(runtime.join("remote-host.mjs"))
            .arg("serve")
            .arg(&root)
            .env("YN_TEST_DIR", dir)
            .env("YUZUNO_HOST_POLL_MS", "50")
            .env("YUZUNO_HOST_EXIT_MS", "2000")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let host = Host { root, child };
        for _ in 0..400 {
            if host.root.join("claude.sock").exists() {
                return Some(host);
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        panic!("the host never listened: {}", host.log());
    }

    /// What Core runs over SSH to reach it.
    fn attach(&self) -> Vec<String> {
        vec!["python3".into(), "-c".into(), crate::remote::CLAUDE_ATTACH.into(), self.root.join("claude.sock").to_string_lossy().into_owned()]
    }

    fn log(&self) -> String {
        std::fs::read_to_string(self.root.join("host.log")).unwrap_or_default()
    }
}

/// The commands BRIDGE read named `op`, of every bridge in `dir`.
fn ops(dir: &Path, op: &str) -> Vec<Value> {
    std::fs::read_to_string(dir.join("ops.jsonl")).unwrap_or_default().lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|c| c["op"] == op)
        .collect()
}

/// The calls BRIDGE ran, by approval.
fn ran(dir: &Path) -> Vec<String> {
    std::fs::read_to_string(dir.join("ran")).unwrap_or_default().lines().map(str::to_owned).collect()
}

/// Has BRIDGE take step `n`, and waits until it did.
async fn step(dir: &Path, n: u32, step: Value) {
    let temporary = dir.join(format!("step-{n}.json.part"));
    std::fs::write(&temporary, step.to_string()).unwrap();
    let path = dir.join(format!("step-{n}.json"));
    std::fs::rename(&temporary, &path).unwrap();
    until(&format!("step {n} to be taken"), || !path.exists()).await;
}

async fn until(what: &str, done: impl Fn() -> bool) {
    for _ in 0..400 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("{what}");
}

/// A Claude Agent of session `session-1` on machine `machine`, reached by
/// `attach`, connected as the user's Reconnect connects it.
async fn agent(dir: &Path, machine: &str, attach: Vec<String>) -> Arc<Workspace> {
    crate::claude::REMOTE_ATTACH.lock().unwrap().push((machine.to_owned(), attach));
    let ws = Workspace::new(dir.join("data"), dir.to_string_lossy().into(), "unused".into()).unwrap();
    let mut d: AgentDetail = serde_json::from_value(json!({"agent":{"id":"a","name":"a","cwd":"/fixture","model":"m","color":"sage",
        "harness":"claude","threadId":null,"claudeSessionId":"session-1","status":"offline","connectionState":"disconnected",
        "createdAt":"","updatedAt":"","unreadCount":0,"pendingCount":0,"lastSeq":0,"reviewedSeq":0},
        "turns":[],"pending":[],"artifacts":[]})).unwrap();
    d.agent.remote = Some(RemoteAgent::new(RemoteMachine { id: machine.into(), name: "lab-mac".into(), target: "tester@192.0.2.10".into(), ..Default::default() }));
    ws.store.insert(&d).unwrap();
    ws.reconnect("a").await.unwrap();
    assert_eq!(ws.store.detail("a").unwrap().agent.connection_state, "connected");
    ws
}

/// Machine `machine`'s host reached by `attach` from now on in this test
/// (REMOTE_ATTACH); the way it was reached before.
fn reach(machine: &str, attach: Vec<String>) -> Vec<String> {
    let mut all = crate::claude::REMOTE_ATTACH.lock().unwrap();
    let entry = all.iter_mut().find(|(id, _)| id == machine).expect("the test's machine");
    std::mem::replace(&mut entry.1, attach)
}

/// The user sends a task: its Turn.
async fn send(ws: &Arc<Workspace>, text: &str) -> String {
    let input: crate::model::MessageInput = serde_json::from_value(json!({"clientMessageId":"m1","text":text})).unwrap();
    let receipt = ws.send_message("a", input).await.unwrap();
    assert_eq!(receipt.status, "accepted", "{:?}", receipt.error);
    receipt.turn_id.unwrap()
}

/// SSH drops: the attach process is killed, as a lost network ends it, and
/// Core sees its connection end.
async fn drop_ssh(ws: &Workspace) {
    let pid = ws.claudes.lock().unwrap().get("a").and_then(|c| c.bridge.pid()).expect("connected");
    assert!(Command::new("kill").args(["-KILL", &pid.to_string()]).status().unwrap().success());
    until("Core to see SSH end", || ws.store.detail("a").unwrap().agent.connection_state == "disconnected").await;
}

fn turn(d: &AgentDetail, id: &str) -> Value {
    d.turns.iter().find(|t| t["id"] == id).cloned().unwrap_or_else(|| panic!("no Turn {id}"))
}

fn says(d: &AgentDetail, id: &str, text: &str) -> bool {
    turn(d, id)["items"].as_array().into_iter().flatten().any(|i| i["text"] == text)
}

/// The approvals the user can answer now.
fn answerable(ws: &Workspace) -> Vec<crate::model::PendingRequest> {
    ws.store.detail("a").unwrap().pending.into_iter().filter(|p| !p.stale && p.params["_responseSent"] != true).collect()
}

/// A drop mid-turn, waiting for an approval; Core connects again by itself
/// (no Reconnect, no message): the same session and Turn, with what Claude
/// said while no one read it, and the same approval, which the drop
/// answered neither way. Approved once, the call runs once; a second answer
/// reaches nothing. Close then says goodbye.
#[tokio::test]
async fn a_dropped_connection_is_taken_up_again_with_its_turn_output_and_approval() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let Some(host) = Host::start(dir) else { return };
    let ws = agent(dir, "yn279-exact", host.attach()).await;
    assert!(ws.store.detail("a").unwrap().agent.remote.unwrap().host_resumable, "its host keeps a dropped Turn");
    let id = send(&ws, "Look around").await;
    step(dir, 1, json!({"ask":"r1"})).await;
    until("Claude to ask", || answerable(&ws).len() == 1).await;

    drop_ssh(&ws).await;
    let d = ws.store.detail("a").unwrap();
    assert_eq!(d.agent.status, "uncertain");
    assert_eq!(turn(&d, &id)["status"], "inProgress", "the Turn goes on there");
    assert!(d.pending.len() == 1 && d.pending[0].stale && d.pending[0].params["_responseSent"] == false, "{:?}", d.pending);
    assert!(d.agent.error.as_deref().unwrap().contains("不会被代为批准或拒绝"));
    assert!(d.agent.remote.as_ref().unwrap().host_holds, "what recovery connects for");
    step(dir, 2, json!({"id":"msg-away","say":"Output while away."})).await;
    assert!(ops(dir, "respond").is_empty(), "the drop answered nothing");

    // The machine can't be reached yet: the attempt's error is added to what
    // still holds, not put in its place.
    let attach = reach("yn279-exact", vec!["refuse-ensure".into()]);
    assert!(ws.reconnect("a").await.is_err());
    let error = ws.store.detail("a").unwrap().agent.error.unwrap();
    assert!(error.contains("不会被代为批准或拒绝") && error.contains("上次重试没能连上："), "{error}");
    assert_eq!(ws.store.detail("a").unwrap().agent.status, "uncertain");
    reach("yn279-exact", attach);

    ws.start_remote_recovery();
    until("Core to take it up again, with what Claude said while away", || {
        let d = ws.store.detail("a").unwrap();
        d.agent.connection_state == "connected" && says(&d, &id, "Output while away.")
    }).await;
    let d = ws.store.detail("a").unwrap();
    assert_eq!((d.agent.connection_state.as_str(), d.agent.error.as_deref()), ("connected", None));
    assert!(!d.agent.remote.as_ref().unwrap().host_holds, "taken up: nothing held any more");
    assert_eq!(turn(&d, &id)["status"], "inProgress", "the same Turn");
    assert!(says(&d, &id, "Looking."));
    assert_eq!(ops(dir, "start").len(), 1, "no second start, no new query");
    let waiting = answerable(&ws);
    assert_eq!(waiting.len(), 1, "the same approval, answerable again");
    assert_eq!(waiting[0].params["requestId"], "r1");

    ws.respond(&waiting[0].id, json!({"decision":"allow"})).await.unwrap();
    until("the Turn to end", || turn(&ws.store.detail("a").unwrap(), &id)["status"] == "completed").await;
    let _ = ws.respond(&waiting[0].id, json!({"decision":"allow"})).await;
    assert_eq!(ran(dir), ["r1"], "approved once, run once");
    assert_eq!(ops(dir, "respond").len(), 1);
    assert!(says(&ws.store.detail("a").unwrap(), &id, "Ran it."));

    ws.close_agent("a").await.unwrap();
    assert!(host.log().contains(r#""event":"goodbye""#), "{}", host.log());
}

/// The same drop, then Core restarts and connects again by itself: it has
/// no frame number to give, so only the approval still waiting is read
/// again; the Agent says the output between is missing (待核) rather than
/// claim it, until the Turn ends and Claude's saved session is read. Denied,
/// the call never runs.
#[tokio::test]
async fn after_a_core_restart_the_turn_and_its_approval_are_taken_up_without_the_output_between() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let Some(host) = Host::start(dir) else { return };
    let ws = agent(dir, "yn279-restart", host.attach()).await;
    let id = send(&ws, "Look around").await;
    step(dir, 1, json!({"ask":"r1"})).await;
    until("Claude to ask", || answerable(&ws).len() == 1).await;
    drop_ssh(&ws).await;
    step(dir, 2, json!({"id":"msg-away","say":"Output while away."})).await;

    until("the old Workspace to be let go", || Arc::strong_count(&ws) == 1 && Arc::strong_count(&ws.store) == 1).await;
    drop(ws);
    let ws = Workspace::new(dir.join("data"), dir.to_string_lossy().into(), "unused".into()).unwrap();
    let restarted = ws.store.detail("a").unwrap().agent;
    assert_eq!(restarted.status, "uncertain", "its host keeps the Turn: to be taken up again");
    assert!(restarted.error.as_deref().unwrap().contains("自动接回"), "{:?}", restarted.error);
    assert!(restarted.remote.as_ref().unwrap().host_holds);
    ws.start_remote_recovery();
    until("the approval to be read again", || answerable(&ws).len() == 1).await;
    let d = ws.store.detail("a").unwrap();
    assert_eq!(d.agent.connection_state, "connected");
    assert_eq!(turn(&d, &id)["status"], "inProgress", "the same Turn");
    assert!(!says(&d, &id, "Output while away."), "not read again");
    assert!(d.agent.error.as_deref().unwrap().contains("待核"), "{:?}", d.agent.error);
    assert_eq!(d.pending.len(), 1, "read again, not twice: {:?}", d.pending);
    assert_eq!(ops(dir, "start").len(), 1, "no second start, no new query");

    let waiting = answerable(&ws);
    ws.respond(&waiting[0].id, json!({"decision":"deny","message":"not now"})).await.unwrap();
    until("the Turn to end", || turn(&ws.store.detail("a").unwrap(), &id)["status"] == "completed").await;
    assert!(ran(dir).is_empty(), "denied: never run");
    let answers = ops(dir, "respond");
    assert_eq!(answers.len(), 1);
    assert_eq!(answers[0]["decision"], "deny");
    // Once at the start, once for the gap.
    until("Claude's saved session to be read for the gap", || ops(dir, "history_read").len() == 2).await;
    until("the gap to be recorded as filled", || {
        let filled: i64 = ws.store.db.read().unwrap()
            .query_row("SELECT count(*) FROM journal WHERE agent_id='a' AND kind='claude/hostGapFilled'", [], |r| r.get(0))
            .unwrap();
        filled == 1
    })
    .await;
    assert_eq!(ws.store.detail("a").unwrap().agent.error, None);
    drop(host);
}

/// The Turn ends while no one is attached: Core's own next connection reads
/// how it ended, then starts the session again on a fresh bridge.
#[tokio::test]
async fn a_turn_that_ended_while_away_is_read_then_the_session_starts_again() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let Some(host) = Host::start(dir) else { return };
    let ws = agent(dir, "yn279-ended", host.attach()).await;
    let id = send(&ws, "Look around").await;
    until("Claude to say something", || says(&ws.store.detail("a").unwrap(), &id, "Looking.")).await;
    drop_ssh(&ws).await;
    step(dir, 1, json!({"id":"msg-away","say":"Output while away.","end":"Finished while away."})).await;
    until("the host to close its idle bridge", || host.log().contains("\"bridgeEnded\"")).await;

    ws.start_remote_recovery();
    until("Core to connect again", || ws.store.detail("a").unwrap().agent.connection_state == "connected").await;
    let d = ws.store.detail("a").unwrap();
    assert_eq!(turn(&d, &id)["status"], "completed", "how it ended, not unknown");
    assert!(says(&d, &id, "Output while away."));
    assert_eq!((d.agent.connection_state.as_str(), d.agent.status.as_str()), ("connected", "idle"));
    let starts = ops(dir, "start");
    assert_eq!(starts.len(), 2, "the fresh bridge's own start");
    assert_eq!(starts[1]["sessionId"], "session-1", "the same session");
}

/// Claude crashes on the machine mid-turn while Core is attached: the host
/// says it ended (`endFrame`), so the Turn ends as unknown and its approval
/// can no longer be answered, rather than being taken for a dropped SSH
/// session whose Turn goes on there; Core doesn't connect again by itself
/// and resends nothing.
#[tokio::test]
async fn claude_crashing_on_the_machine_ends_the_turn_rather_than_waiting_to_be_taken_up() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let Some(mut host) = Host::start(dir) else { return };
    let ws = agent(dir, "yn279-crash", host.attach()).await;
    let id = send(&ws, "Look around").await;
    step(dir, 1, json!({"ask":"r1"})).await;
    until("Claude to ask", || answerable(&ws).len() == 1).await;
    step(dir, 2, json!({"crash":true})).await;
    until("Core to see it end", || ws.store.detail("a").unwrap().agent.connection_state == "disconnected").await;

    let d = ws.store.detail("a").unwrap();
    assert_eq!(turn(&d, &id)["status"], "outcomeUnknown", "ended, not going on there");
    assert!(d.pending.iter().all(|p| p.stale), "{:?}", d.pending);
    let error = d.agent.error.clone().unwrap();
    assert!(error.contains("已经结束") && error.contains("exit code 3"), "{error}");
    assert!(!d.agent.remote.as_ref().unwrap().host_holds);
    let dropped: i64 = ws.store.db.read().unwrap()
        .query_row("SELECT count(*) FROM journal WHERE agent_id='a' AND kind='claude/hostDropped'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(dropped, 0, "not a drop");
    assert!(ws.claude_hosts.resume.lock().unwrap().is_empty());
    for _ in 0..400 {
        if host.child.try_wait().unwrap().is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(host.child.try_wait().unwrap().is_some(), "nothing held: the host ended: {}", host.log());

    ws.start_remote_recovery();
    tokio::time::sleep(Duration::from_secs(5)).await;
    let d = ws.store.detail("a").unwrap();
    assert_eq!(d.agent.connection_state, "disconnected");
    assert_eq!(d.agent.error.as_deref(), Some(error.as_str()), "no attempt to connect again");
    assert!(ran(dir).is_empty() && ops(dir, "respond").is_empty(), "nothing answered or run");
}

/// Close after a drop: the host that holds the Turn is told goodbye, so the
/// approval no one can answer now is denied, never allowed, and the host
/// ends; the Turn is closed as unknown.
#[tokio::test]
async fn close_after_a_drop_tells_the_host_goodbye() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let Some(mut host) = Host::start(dir) else { return };
    let ws = agent(dir, "yn279-close", host.attach()).await;
    let id = send(&ws, "Look around").await;
    step(dir, 1, json!({"ask":"r1"})).await;
    until("Claude to ask", || answerable(&ws).len() == 1).await;
    drop_ssh(&ws).await;

    let closed = ws.close_agent("a").await.unwrap();
    assert!(closed.agent.closed_at.is_some());
    assert_eq!(turn(&closed, &id)["status"], "unknown");
    assert!(host.log().contains(r#""event":"goodbye""#), "{}", host.log());
    for _ in 0..400 {
        if host.child.try_wait().unwrap().is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(host.child.try_wait().unwrap().is_some(), "the host ended: {}", host.log());
    assert!(ran(dir).is_empty(), "never allowed");
    let answers = ops(dir, "respond");
    assert_eq!((answers.len(), answers[0]["decision"].clone()), (1, json!("deny")));
}

/// A host from before YN-279 passes `host_attach` to its bridge, which
/// doesn't know it: everything goes on as before, and a drop ends the Turn
/// as unknown.
#[tokio::test]
async fn a_host_from_before_yn279_is_used_as_before() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let Some(runtime) = runtime(dir) else { return };
    // An older host relays every line to its bridge and back.
    let relay = vec!["node".into(), runtime.join("bridge.mjs").to_string_lossy().into_owned(), dir.to_string_lossy().into_owned()];
    let ws = agent(dir, "yn279-legacy", relay).await;
    assert_eq!(ops(dir, "host_attach").len(), 1, "asked once");
    assert_eq!(ops(dir, "start").len(), 1, "then started as before");
    let id = send(&ws, "Look around").await;
    until("Claude to say something", || says(&ws.store.detail("a").unwrap(), &id, "Looking.")).await;
    drop_ssh(&ws).await;
    let d = ws.store.detail("a").unwrap();
    assert_ne!(turn(&d, &id)["status"], "inProgress", "as before: not taken up again");
    assert!(ws.claude_hosts.resume.lock().unwrap().is_empty());
    assert!(d.agent.error.as_deref().unwrap().contains("等待中的批准会被拒绝"), "{:?}", d.agent.error);
    assert!(!d.agent.remote.as_ref().unwrap().host_resumable);
    // Nothing keeps its Turn there: Core doesn't connect again by itself.
    ws.start_remote_recovery();
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert_eq!(ws.store.detail("a").unwrap().agent.connection_state, "disconnected");
    assert_eq!(ops(dir, "start").len(), 1);
}

/// A Core update with a remote Claude Turn waiting for an approval
/// (YN-280): the update leaves it running on its machine's host instead of
/// waiting for it (`Keep::Rides`), and only once the candidate says it
/// takes such a session back. Nothing of it is parked or restored as idle.
/// Detach closes its connection without a goodbye, as a dropped one, so the
/// host holds the Turn and the approval and the record says so. The next
/// Core takes the same Turn and approval back by itself; answered once, the
/// approval runs its call once.
#[tokio::test]
async fn an_update_leaves_a_remote_turn_on_its_host_and_the_next_core_takes_it_back() {
    use crate::updates::{controller::Runtime, handoff::Keep, lifecycle::WorkspaceRuntime};
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let Some(host) = Host::start(dir) else { return };
    let ws = agent(dir, "yn280-update", host.attach()).await;
    let id = send(&ws, "Look around").await;
    step(dir, 1, json!({"ask":"u1"})).await;
    until("Claude to ask", || answerable(&ws).len() == 1).await;

    let keep = |ws: &Arc<Workspace>| {
        let (agent, activity) = ws.store.update_readiness("a").unwrap();
        ws.handoff_keep(&agent, activity)
    };
    assert_eq!(keep(&ws), Keep::Unplanned, "no update planned");
    ws.handoff_plan(Some("op"));
    assert_eq!(keep(&ws), Keep::Waits("remote"), "a candidate that doesn't say it takes such a session back");
    ws.handoff_plan_remote(crate::updates::handoff::Adopts { remote_claude: true, ..Default::default() });
    assert_eq!(keep(&ws), Keep::Rides);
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
    assert_eq!((d.agent.connection_state.as_str(), d.agent.status.as_str()), ("disconnected", "uncertain"));
    assert!(d.agent.remote.as_ref().unwrap().host_holds, "the host holds the Turn");
    assert_eq!(turn(&d, &id)["status"], "inProgress", "not marked unknown");
    assert!(!host.log().contains(r#""event":"goodbye""#), "no goodbye: {}", host.log());
    assert!(ws.claudes.lock().unwrap().is_empty(), "nothing of it produces after detach");

    // The next Core, on the same data.
    until("the old Workspace to be let go", || Arc::strong_count(&ws) == 1 && Arc::strong_count(&ws.store) == 1).await;
    drop(ws);
    let ws = Workspace::new(dir.join("data"), dir.to_string_lossy().into(), "unused".into()).unwrap();
    assert!(ws.store.detail("a").unwrap().agent.remote.as_ref().unwrap().host_holds);
    ws.start_remote_recovery();
    until("the approval to be read again", || answerable(&ws).len() == 1).await;
    let d = ws.store.detail("a").unwrap();
    assert_eq!(d.agent.connection_state, "connected");
    assert_eq!(turn(&d, &id)["status"], "inProgress", "the same Turn");
    assert_eq!(d.pending.len(), 1, "read again, not twice: {:?}", d.pending);
    assert_eq!(ops(dir, "start").len(), 1, "no second start, no new query");
    let waiting = answerable(&ws);
    ws.respond(&waiting[0].id, json!({"decision":"allow"})).await.unwrap();
    until("the Turn to end", || turn(&ws.store.detail("a").unwrap(), &id)["status"] == "completed").await;
    assert_eq!(ran(dir), ["u1"], "allowed once: run once");
    assert_eq!(ops(dir, "respond").len(), 1, "one answer reached Claude");
    drop(host);
}
