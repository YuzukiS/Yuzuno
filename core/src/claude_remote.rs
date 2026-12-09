//! A Claude Agent on an SSH machine, taken up again after its connection
//! dropped (YN-279). Its host there (runtimes/claude/remote-host.mjs) keeps
//! the turn running when SSH or this Core goes away without saying goodbye:
//! an approval waits, neither allowed nor denied, and every frame of the
//! bridge is numbered and kept. This Core reads each frame's number as it
//! applies it (`HostLink`), and when the connection drops without its own
//! word it keeps the last one (`Resume`) and leaves the Turn running and
//! the approvals waiting, unanswerable for now. The Agent's record says the
//! host holds them (`RemoteAgent::host_holds`, also after this Core
//! restarted with a Turn or approval open), which is what remote recovery
//! connects again by itself for. Claude ending there is no drop: the host
//! says so with an `exit` frame, even for a crash, and the Turn ends.
//!
//! The next connection (recovery, Reconnect or the next message) asks the host first
//! (`host_attach`), naming the Agent's native session and that last frame:
//!
//! - A host from before YN-279 doesn't know the question (its bridge
//!   answers `Unknown operation`): everything goes on as before.
//! - A bridge still running that session is taken over: the record first
//!   (`take_over`: the approvals the host says Claude still waits for answer
//!   to this connection again; one whose answer reached Claude is resolved;
//!   any other answer this Core sent is unknown, kept unanswerable and said
//!   so, never sent again), then the frames this Core missed, in order
//!   (`host_replay`). With no last frame to give (this Core restarted) or one
//!   no longer kept, only the approvals still waiting are read again and the
//!   output between is not: the Agent then says so, and the next fresh start
//!   reads Claude's saved session for it.
//! - A bridge running another session, or one whose session can't be told,
//!   is refused and left as it is.
//! - A bridge that ended while no one was attached: its last frames are read
//!   as above, then a fresh bridge starts the session again, as before.
//!
//! This Core's own end of a session (Close) says goodbye (`host_detach`)
//! before closing, so its host then does what it did before YN-279. A Close
//! after the connection dropped reaches the host to say it, if one runs.
use crate::{
    claude::{Bridge, Connection, Rejected},
    model::AgentDetail,
    remote::RemoteMachine,
    store::Sel,
    workspace::Workspace,
};
use anyhow::{anyhow, bail, Context, Result};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

/// The host protocol this Core speaks (remote-host.mjs `PROTOCOL`).
pub(crate) const PROTOCOL: u64 = 2;
/// How long a goodbye may take before the connection is closed anyway: as
/// long as a bridge has to end by itself once its input closes
/// (claude_io.rs GRACE).
const GOODBYE: Duration = Duration::from_secs(8);
/// How long a Close after a drop may spend reaching the machine to say
/// goodbye: SSH's connect (remote.rs ConnectTimeout=10) and the helper's
/// look, then the goodbye itself.
const GOODBYE_REACH: Duration = Duration::from_secs(30);

/// One connection to a machine's Claude host: which bridge it reads and the
/// last frame it took.
#[derive(Default)]
pub(crate) struct HostLink {
    /// The host's bridge, once it said it serves protocol 2.
    bridge: Mutex<Option<String>>,
    seq: AtomicU64,
    /// This Core is ending the session (Close): nothing to take up again.
    leaving: AtomicBool,
    /// Reading what an ended bridge left: its own `exit` is not this
    /// connection's.
    replaying_ended: AtomicBool,
    /// Taken over without the frames since the last one this Core applied:
    /// what Claude saved of them is read once the Turn ends.
    gap: AtomicBool,
}

impl HostLink {
    /// A frame applied (`claude_event_loop`): its number, if it has one.
    pub(crate) fn took(&self, event: &Value) {
        if let Some(seq) = event["hostSeq"].as_u64() {
            self.seq.fetch_max(seq, Ordering::AcqRel);
        }
    }

    fn reads(&self, bridge: Option<String>, after: u64) {
        *self.bridge.lock().unwrap() = bridge;
        self.seq.store(after, Ordering::Release);
    }

    pub(crate) fn replaying_ended(&self) -> bool {
        self.replaying_ended.load(Ordering::Acquire)
    }

    /// Whether `event` ends the Turn taken over with a gap, once.
    pub(crate) fn gap_ends(&self, event: &Value) -> bool {
        event["type"] == "event" && event["event"]["type"] == "result" && self.gap.swap(false, Ordering::AcqRel)
    }

    /// What a later connection may take up again from, unless this Core
    /// itself ended the session or the host is from before YN-279.
    pub(crate) fn resume(&self) -> Option<Resume> {
        if self.leaving.load(Ordering::Acquire) {
            return None;
        }
        let bridge = self.bridge.lock().unwrap().clone()?;
        Some(Resume { bridge_id: bridge, after: self.seq.load(Ordering::Acquire) })
    }
}

/// The last frame a dropped connection took from its host's bridge.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Resume {
    pub(crate) bridge_id: String,
    pub(crate) after: u64,
}

/// This Core's remote Claude connections and what dropped ones left.
#[derive(Default)]
pub(crate) struct State {
    links: Mutex<HashMap<String, (u64, Arc<HostLink>)>>,
    resume: Mutex<HashMap<String, Resume>>,
}

impl State {
    pub(crate) fn link(&self, id: &str, generation: u64) -> Option<Arc<HostLink>> {
        self.links.lock().unwrap().get(id).filter(|(g, _)| *g == generation).map(|(_, link)| link.clone())
    }

    pub(crate) fn open(&self, id: &str, generation: u64) -> Arc<HostLink> {
        let link = Arc::new(HostLink::default());
        self.links.lock().unwrap().insert(id.to_owned(), (generation, link.clone()));
        link
    }

    fn take_resume(&self, id: &str) -> Option<Resume> {
        self.resume.lock().unwrap().remove(id)
    }

    pub(crate) fn keep_resume(&self, id: &str, resume: Resume) {
        self.resume.lock().unwrap().insert(id.to_owned(), resume);
    }

    pub(crate) fn forget(&self, id: &str) {
        self.resume.lock().unwrap().remove(id);
        self.links.lock().unwrap().remove(id);
    }
}

/// How a connection to a machine's host went on from `host_attach`.
#[derive(Debug, PartialEq)]
pub(crate) enum Attached {
    /// A host from before YN-279: start as before.
    Legacy,
    /// A fresh bridge waits for this connection's start.
    Fresh,
    /// A running bridge of the Agent's session was taken over.
    Resumed,
}

/// The bridge's answer to an operation it doesn't know: a host from before
/// YN-279 passes `host_attach` on to it.
fn unknown_operation(error: &anyhow::Error) -> bool {
    error.downcast_ref::<Rejected>().is_some_and(|e| e.to_string() == "Unknown operation")
}

fn strings(value: &Value) -> HashSet<String> {
    value.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect()
}

/// What a dropped connection leaves the record saying (`dropped`): the Turn
/// running on and its approvals waiting there, unanswerable until a
/// connection takes them up again. Nothing is marked unknown yet.
pub(crate) fn dropped(d: &mut AgentDetail, machine: &str) {
    d.agent.connection_state = "disconnected".into();
    let held = d.turns.iter().any(|t| t["status"] == "inProgress") || !d.pending.is_empty();
    d.agent.status = if held { "uncertain" } else { "offline" }.into();
    if let Some(remote) = &mut d.agent.remote {
        remote.host_holds = held;
    }
    for p in &mut d.pending {
        p.stale = true;
    }
    d.agent.error = Some(if held {
        held_notice(machine)
    } else {
        format!("与 {machine} 的连接意外断开。重连（Reconnect 或发送新消息）后接回同一会话。")
    });
}

/// What the Agent says while its machine's host holds its Turn or approval
/// and Core's remote recovery connects again by itself.
fn held_notice(machine: &str) -> String {
    format!("与 {machine} 的连接意外断开。正在执行的一轮在那台机器上继续，等待中的批准保持待答，不会被代为批准或拒绝。\
        机器能连上后会自动接回同一会话和这一轮，并补上断开期间的输出；也可以点 Reconnect 立即重试。")
}

/// The same, after an attempt to connect again failed (`record_failure`):
/// the attempt's error is added, never put in place of what still holds.
pub(crate) fn held_retry_failed(machine: &str, error: &str) -> String {
    format!("{}（上次重试没能连上：{error}）", held_notice(machine))
}

/// What the Agent says while the output of a Turn taken over is missing.
fn gap_notice(machine: &str) -> String {
    format!("已接回 {machine} 上仍在执行的这一轮，但连接中断期间的输出没能补回（待核）；这一轮结束后会从 Claude 保存的会话补齐，不会重发任何操作。")
}

/// The record taken over by connection `generation` from a running bridge
/// (`take_over`), before any of its frames is applied. `waiting`: the
/// approvals Claude still waits for, by native request ID; `answered`: those
/// whose answer reached it. `gap`: the frames since the last one this Core
/// took can't be read again. Returns how many answers this Core sent that
/// may or may not have reached Claude.
pub(crate) fn take_over(d: &mut AgentDetail, generation: u64, waiting: &HashSet<String>, answered: &HashSet<String>, gap: bool, machine: &str) -> usize {
    d.agent.connection_state = "connected".into();
    d.agent.status = "idle".into();
    d.agent.error = None;
    let mut unknown = 0;
    d.pending.retain_mut(|p| {
        let native = p.params["requestId"].as_str().unwrap_or_default();
        let sent = p.params["_responseSent"] == true;
        if waiting.contains(native) {
            // Claude still waits for it: no answer of this Core's reached it,
            // and it can take one answer, once.
            p.stale = false;
            p.params["_responseSent"] = false.into();
            p.params["_runtimeGeneration"] = generation.into();
            return true;
        }
        if sent && answered.contains(native) {
            return false;
        }
        // Not waiting any more: Claude ended it (a replayed
        // `permission_cancelled` of this generation removes it) or took an
        // answer this Core can't tell reached it.
        p.stale = true;
        p.params["_runtimeGeneration"] = generation.into();
        if sent {
            unknown += 1;
        }
        true
    });
    if gap {
        crate::claude::settle_unconfirmed_messages(d);
    }
    crate::claude::refresh_status(d);
    let mut notes = vec![];
    if gap && d.turns.iter().any(|t| t["status"] == "inProgress") {
        notes.push(gap_notice(machine));
    }
    if unknown > 0 {
        notes.push(format!("有 {unknown} 个批准的回答不确定是否送达了 Claude（待核）；不会重发。"));
    }
    if !notes.is_empty() {
        d.agent.error = Some(notes.join(" "));
    }
    unknown
}

impl Workspace {
    /// The first step of a connection to a machine's Claude host, before the
    /// session starts (`claude_ensure`): see the module's documentation.
    pub(crate) async fn claude_host_attach(self: &Arc<Self>, id: &str, c: &Connection, link: &Arc<HostLink>, machine: &RemoteMachine) -> Result<Attached> {
        let agent = self.send_view(id).await?.agent;
        let (was, held) = agent.remote.as_ref().map_or((false, false), |r| (r.host_resumable, r.host_holds));
        let attached = self.claude_host_reach(id, c, link, machine, agent.claude_session_id, was).await?;
        // Taken up, or found ended or gone: the host holds nothing for this
        // Agent any more, and recovery has nothing left to connect for (a
        // connected Agent it skips anyway, so this is best effort).
        if held {
            let _ = self
                .record_meta(id, "claude/hostTakenUp", json!({}), |m| {
                    if let Some(remote) = &mut m.agent.remote {
                        remote.host_holds = false;
                    }
                })
                .await;
        }
        Ok(attached)
    }

    async fn claude_host_reach(self: &Arc<Self>, id: &str, c: &Connection, link: &Arc<HostLink>, machine: &RemoteMachine, session: Option<String>, was: bool) -> Result<Attached> {
        let resume = self.claude_hosts.take_resume(id);
        let keep = |ws: &Self| {
            if let Some(resume) = resume.clone() {
                ws.claude_hosts.keep_resume(id, resume);
            }
        };
        let asked = json!({"op":"host_attach","protocol":PROTOCOL,"sessionId":session,
            "resume":resume.as_ref().map(|r| json!({"bridgeId":r.bridge_id,"after":r.after}))});
        let answer = match c.bridge.request(asked).await {
            Ok(answer) => answer,
            Err(error) if unknown_operation(&error) => {
                self.claude_host_resumable(id, was, false).await?;
                return Ok(Attached::Legacy);
            }
            Err(error) => {
                keep(self);
                return Err(error);
            }
        };
        if let Some(reason) = answer["refused"].as_str().filter(|_| answer["protocol"].as_u64() == Some(PROTOCOL)) {
            keep(self);
            bail!("{} 上的 Claude 仍在执行另一会话的一轮，或无法确认它运行的会话（{reason}）；没有接管，也没有改动它。那一轮结束后再重连。", machine.name);
        }
        if answer["protocol"].as_u64() != Some(PROTOCOL) {
            // Answered without taking it up: not a host of this protocol.
            self.claude_host_resumable(id, was, false).await?;
            return Ok(Attached::Legacy);
        }
        self.claude_host_resumable(id, was, true).await?;
        // Above every number an earlier connection's request had: its
        // answers may still come.
        if let Some(next) = answer["nextId"].as_u64() {
            c.bridge.skip_to(next);
        }
        let bridge = &answer["bridge"];
        let exact = answer["replay"]["after"].as_u64();
        let working = !crate::updates::lifecycle::claude_idle(&bridge["status"]);
        match bridge["state"].as_str() {
            Some("running") if exact.is_some() || working => {
                self.claude_host_take_over(id, c, link, &answer, machine, resume.is_none()).await?;
                Ok(Attached::Resumed)
            }
            Some("ended") => {
                self.claude_host_replay_ended(id, c, link, &answer).await?;
                self.claude_host_fresh(c, link).await?;
                Ok(Attached::Fresh)
            }
            _ => {
                self.claude_host_fresh(c, link).await?;
                Ok(Attached::Fresh)
            }
        }
    }

    /// Whether the Agent's host keeps a dropped connection's Turn, recorded
    /// when it changes: what a restarted Core goes by.
    async fn claude_host_resumable(&self, id: &str, was: bool, now: bool) -> Result<()> {
        if was == now {
            return Ok(());
        }
        self.record_meta(id, "claude/hostProtocol", json!({"resumable":now}), move |m| {
            if let Some(remote) = &mut m.agent.remote {
                remote.host_resumable = now;
            }
        })
        .await
    }

    async fn claude_host_fresh(&self, c: &Connection, link: &HostLink) -> Result<()> {
        let fresh = c.bridge.request(json!({"op":"host_fresh"})).await?;
        let bridge = fresh["bridgeId"].as_str().context("Claude 主机没有说明新 bridge")?;
        link.reads(Some(bridge.to_owned()), 0);
        Ok(())
    }

    /// A running bridge of the Agent's session, taken over by connection
    /// `c`: the record first, under the Agent's ownership, then the frames
    /// it missed. `restarted`: this Core has no frame number of its own for
    /// it, so it gives the bridge its Workspace MCP credential again.
    async fn claude_host_take_over(self: &Arc<Self>, id: &str, c: &Connection, link: &HostLink, answer: &Value, machine: &RemoteMachine, restarted: bool) -> Result<()> {
        let bridge = answer["bridge"]["id"].as_str().context("Claude 主机没有说明它的 bridge")?.to_owned();
        let after = answer["replay"]["after"].as_u64();
        let (waiting, answered) = (strings(&answer["pending"]), strings(&answer["answered"]));
        let (generation, name) = (c.generation, machine.name.clone());
        let data = json!({"bridgeId":bridge,"after":after,"generation":generation,"pending":answer["pending"],
            "answered":answer["answered"],"turnId":answer["bridge"]["turnId"]});
        link.reads(Some(bridge), after.unwrap_or(0));
        link.gap.store(after.is_none(), Ordering::Release);
        self.record_update(id, "claude/hostResumed", data, Sel::Open, move |d| {
            take_over(d, generation, &waiting, &answered, after.is_none(), &name);
        })
        .await?;
        let replayed = c.bridge.request(json!({"op":"host_replay"})).await?;
        if after.is_none() {
            // What it re-reads is older; what comes next is newer.
            if let Some(through) = replayed["through"].as_u64() {
                link.seq.fetch_max(through, Ordering::AcqRel);
            }
        }
        // The Workspace MCP reaches the machine through Core's reverse
        // forward, which may have dropped with SSH.
        if let Err(error) = self.ensure_collaboration_tunnel(machine).await {
            self.record_meta(id, "claude/hostCollaborationFailed", json!({"error":error.to_string()}), |_| {}).await?;
        }
        if restarted {
            let agent = self.send_view(id).await?.agent;
            if let Some(config) = self.collaboration_http_config(&agent).await? {
                if let Err(error) = c.bridge.request(json!({"op":"set_collaboration","collaborationMcp":config})).await {
                    self.record_meta(id, "claude/hostCollaborationFailed", json!({"error":error.to_string()}), |_| {}).await?;
                }
            }
        }
        self.collaboration_started(id, generation).await;
        self.changed(id);
        Ok(())
    }

    /// A Turn taken over with a gap ended (`HostLink::gap_ends`): what Claude
    /// saved of it is added (claude_backfill), under the Agent's gate so no
    /// new Turn starts meanwhile, and the Agent stops saying it is missing.
    pub(crate) fn claude_host_fill_gap(self: &Arc<Self>, id: &str, generation: u64) {
        let (ws, id) = (self.clone(), id.to_owned());
        tokio::spawn(async move {
            let gate = ws.gate(&id).await;
            let _held = gate.lock().await;
            let open = ws.claudes.lock().unwrap().get(&id).filter(|c| c.generation == generation).cloned();
            let (Some(c), Ok(view)) = (open, ws.send_view(&id).await) else { return };
            let Some(session) = view.agent.claude_session_id else { return };
            let notice = gap_notice(&view.agent.remote.map(|r| r.machine.name).unwrap_or_default());
            let filled = match ws.claude_backfill(&id, &c, &session).await {
                Ok(()) => ws.record_meta(&id, "claude/hostGapFilled", json!({"sessionId":session}), move |m| {
                    m.agent.error = m.agent.error.take().map(|e| e.replace(&notice, "").trim().to_owned()).filter(|e| !e.is_empty());
                }).await,
                // The Turn's end cleared the notice: what is still missing is said again.
                Err(error) => {
                    let missing = format!("这一轮已结束，但连接中断期间的输出没能从 Claude 保存的会话补齐（{error:#}）；没有重发任何操作。");
                    ws.record_meta(&id, "claude/historyFailed", json!({"sessionId":session,"error":error.to_string()}), move |m| {
                        // A failed Turn's own error stays, before it.
                        let ended = m.agent.error.take().map(|e| e.replace(&notice, "").trim().to_owned()).filter(|e| !e.is_empty());
                        m.agent.error = Some(ended.map_or(missing.clone(), |e| format!("{e} {missing}")));
                    }).await
                }
            };
            if let Err(error) = filled {
                eprintln!("Claude Agent {id}: the gap's history was not recorded: {error:#}");
            }
            ws.changed(&id);
        });
    }

    /// What a bridge that ended while no one was attached left after the
    /// last frame this Core took, applied before a fresh bridge starts: its
    /// Turn's end, if it ended. Its approvals answer to this connection, so a
    /// replayed cancel finds them.
    async fn claude_host_replay_ended(&self, id: &str, c: &Connection, link: &HostLink, answer: &Value) -> Result<()> {
        let bridge = answer["bridge"]["id"].as_str().map(str::to_owned);
        let after = answer["replay"]["after"].as_u64();
        link.reads(bridge, after.unwrap_or(0));
        if after.is_none() {
            return Ok(());
        }
        let generation = c.generation;
        self.record_meta(id, "claude/hostEndedReplay", json!({"bridgeId":answer["bridge"]["id"],"after":after}), move |m| {
            for p in m.pending.iter_mut() {
                p.params["_runtimeGeneration"] = generation.into();
            }
        })
        .await?;
        link.replaying_ended.store(true, Ordering::Release);
        let replayed = c.bridge.request(json!({"op":"host_replay"})).await;
        // Applied before the fresh bridge's start: its claude/ready settles
        // what they leave open.
        if let Some(events) = &c.events {
            let _ = events.drain().await;
        }
        link.replaying_ended.store(false, Ordering::Release);
        replayed.map(drop)
    }

    /// This Core ends the session (Close): its host is told, so it does what
    /// it did before YN-279 once this connection closes. Best effort: a host
    /// that doesn't answer in time is closed on anyway.
    pub(crate) async fn claude_host_leave(&self, id: &str, c: &Connection) {
        self.claude_hosts.resume.lock().unwrap().remove(id);
        let Some(link) = self.claude_hosts.link(id, c.generation) else { return };
        link.leaving.store(true, Ordering::Release);
        if link.bridge.lock().unwrap().is_some() {
            let _ = tokio::time::timeout(GOODBYE, c.bridge.request(json!({"op":"host_detach"}))).await;
        }
    }

    /// Close with no connection open: one dropped, and the machine's host
    /// may hold the Turn for a connection that will never come. That host,
    /// only if it runs, is told goodbye as an open connection's Close tells
    /// it, so it does what it did before YN-279: an approval still waiting
    /// is denied, never allowed, and the bridge ends once idle. A host from
    /// before YN-279 did so when SSH dropped. Best effort: a host this Core
    /// can't reach in GOODBYE_REACH holds the Turn until its hold ends, and
    /// the record says so; the Close goes on.
    pub(crate) async fn claude_host_goodbye(&self, id: &str) -> Result<()> {
        let resume = self.claude_hosts.take_resume(id);
        self.claude_hosts.forget(id);
        let view = self.send_view(id).await?;
        let Some(remote) = view.agent.remote.clone() else { return Ok(()) };
        // Held only for a Turn or an approval this Core left open; after a
        // restart, the record is all it has to tell.
        let held = resume.is_some() || view.agent.status == "uncertain" || view.turns.iter().any(|t| t["status"] == "inProgress");
        if !held {
            return Ok(());
        }
        let machine = remote.machine;
        let said = tokio::time::timeout(GOODBYE_REACH, self.claude_host_say_goodbye(id, &machine, view.agent.claude_session_id))
            .await
            .unwrap_or_else(|_| Err(anyhow!("it didn't answer in {} s", GOODBYE_REACH.as_secs())));
        if let Err(error) = said {
            let message = format!("Close 没能通知 {} 上的 Claude 主机（{error:#}）：那一轮可能仍在那台机器上执行；等待中的批准不会被执行，主机最迟 24 小时后拒绝它并结束。", machine.name);
            self.record_meta(id, "claude/hostGoodbyeFailed", json!({"error":format!("{error:#}")}), move |m| {
                m.agent.error = Some(message);
            })
            .await?;
        }
        Ok(())
    }

    async fn claude_host_say_goodbye(&self, id: &str, machine: &RemoteMachine, session: Option<String>) -> Result<()> {
        let Some(command) = self.claude_host_found(machine, id).await? else {
            return Ok(());
        };
        // Nothing comes before the goodbye's answers: the host holds a new
        // client's frames until it says how to go on.
        let (events, _kept) = tokio::sync::mpsc::channel::<Value>(16);
        let bridge = Bridge::spawn_command(events, command)?;
        let said = async {
            let answer = match bridge.request(json!({"op":"host_attach","protocol":PROTOCOL,"sessionId":session,"resume":null})).await {
                Ok(answer) => answer,
                Err(error) if unknown_operation(&error) => return Ok(()),
                Err(error) => return Err(error),
            };
            if answer["protocol"].as_u64() != Some(PROTOCOL) || answer["refused"].is_string() {
                return Ok(());
            }
            bridge.request(json!({"op":"host_detach"})).await.map(drop)
        }
        .await;
        let _ = bridge.close_and_wait().await;
        said
    }

    /// SSH joined to this Agent's host on `machine`, if one runs there:
    /// none is started for it.
    async fn claude_host_found(&self, machine: &RemoteMachine, id: &str) -> Result<Option<tokio::process::Command>> {
        #[cfg(test)]
        {
            let stand_in = crate::claude::REMOTE_ATTACH.lock().unwrap().iter().find(|(machine_id, _)| *machine_id == machine.id).map(|(_, argv)| argv.clone());
            if let Some(argv) = stand_in {
                if matches!(argv[0].as_str(), "refuse-ensure" | "never-ensure") {
                    bail!("a test's machine can't be reached");
                }
                let mut command = tokio::process::Command::new(&argv[0]);
                command.args(&argv[1..]);
                return Ok(Some(command));
            }
        }
        let workspace = self.stored(|store| store.workspace_id()).await?;
        let Some(host) = crate::remote::claude_find(machine, &workspace, id).await? else {
            return Ok(None);
        };
        crate::remote::claude_attach_command(machine, &host).map(Some)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::PendingRequest;

    fn pending(id: &str, native: &str, stale: bool, sent: bool) -> PendingRequest {
        PendingRequest {
            id: id.into(),
            agent_id: "a".into(),
            method: "item/permissions/requestApproval".into(),
            params: json!({"requestId":native,"turnId":"t","_runtimeGeneration":7,"_responseSent":sent}),
            created_at: String::new(),
            stale,
        }
    }

    fn detail() -> AgentDetail {
        serde_json::from_value(json!({"agent":{"id":"a","name":"A","cwd":"/tmp","model":"m","color":"sage","harness":"claude",
            "claudeSessionId":"s","threadId":null,"status":"waiting","connectionState":"connected","createdAt":"","updatedAt":"",
            "unreadCount":0,"pendingCount":0,"lastSeq":0,"reviewedSeq":0},
            "turns":[{"id":"t","status":"inProgress","items":[{"id":"m","type":"userMessage","_yuzunoDelivery":"queued"}]}],
            "pending":[],"artifacts":[]})).unwrap()
    }

    fn set(items: &[&str]) -> HashSet<String> {
        items.iter().map(|s| (*s).to_owned()).collect()
    }

    /// A drop leaves the Turn running and its approvals waiting, only
    /// unanswerable: nothing is marked unknown or denied.
    #[test]
    fn a_dropped_connection_leaves_the_turn_running_and_its_approvals_unanswerable() {
        let mut d = detail();
        d.pending = vec![pending("p1", "r1", false, false)];
        dropped(&mut d, "lab");
        assert_eq!(d.turns[0]["status"], "inProgress");
        assert_eq!(d.agent.connection_state, "disconnected");
        assert_eq!(d.agent.status, "uncertain");
        assert!(d.pending[0].stale);
        assert_eq!(d.pending[0].params["_responseSent"], false, "no answer was given for it");
        assert!(d.agent.error.as_deref().unwrap().contains("不会被代为批准或拒绝"));
    }

    /// Taken over: what Claude still waits for answers again, once, to the
    /// new connection, even an answer this Core sent that never reached it;
    /// one that reached it is resolved; an answer it can't tell is kept
    /// unanswerable and said so, never sent again.
    #[test]
    fn taking_over_answers_only_what_claude_still_waits_for() {
        let mut d = detail();
        d.pending = vec![
            pending("waiting", "r1", true, false),
            pending("lost-answer", "r2", true, true),
            pending("answered", "r3", true, true),
            pending("unknown", "r4", true, true),
            pending("ended", "r5", true, false),
        ];
        dropped(&mut d, "lab");
        let unknown = take_over(&mut d, 9, &set(&["r1", "r2"]), &set(&["r3"]), false, "lab");
        assert_eq!(unknown, 1);
        let by_id: HashMap<_, _> = d.pending.iter().map(|p| (p.id.as_str(), p)).collect();
        assert!(!by_id.contains_key("answered"));
        for live in ["waiting", "lost-answer"] {
            let p = by_id[live];
            assert!(!p.stale, "{live}");
            assert_eq!(p.params["_responseSent"], false, "{live}");
            assert_eq!(p.params["_runtimeGeneration"], 9, "{live}");
        }
        for kept in ["unknown", "ended"] {
            assert!(by_id[kept].stale, "{kept}");
            assert_eq!(by_id[kept].params["_runtimeGeneration"], 9, "{kept}: a replayed cancel of this connection finds it");
        }
        assert_eq!(by_id["unknown"].params["_responseSent"], true, "never offered again");
        assert_eq!(d.agent.connection_state, "connected");
        assert_eq!(d.agent.status, "waiting");
        assert_eq!(d.turns[0]["status"], "inProgress");
        assert!(d.agent.error.as_deref().unwrap().contains("待核"));
    }

    /// Without the frames since the last one this Core took, the running
    /// Turn is kept and the Agent says its output between is missing;
    /// messages no frame confirmed are settled as unknown.
    #[test]
    fn a_gap_says_the_output_between_is_missing() {
        let mut d = detail();
        take_over(&mut d, 9, &set(&[]), &set(&[]), true, "lab");
        assert_eq!(d.turns[0]["status"], "inProgress");
        assert_eq!(d.agent.status, "working");
        assert_eq!(d.turns[0]["items"][0]["_yuzunoDelivery"], "unknown");
        assert!(d.agent.error.as_deref().unwrap().contains("没能补回"));
        let mut exact = detail();
        take_over(&mut exact, 9, &set(&[]), &set(&[]), false, "lab");
        assert_eq!(exact.agent.error, None);
        assert_eq!(exact.turns[0]["items"][0]["_yuzunoDelivery"], "queued", "its frames will say");
    }

    #[test]
    fn a_link_resumes_from_the_last_frame_it_took_unless_core_ends_the_session() {
        let link = HostLink::default();
        assert_eq!(link.resume(), None, "a host from before YN-279 named no bridge");
        link.reads(Some("b1".into()), 4);
        link.took(&json!({"type":"event","hostSeq":9}));
        link.took(&json!({"type":"event","hostSeq":7}));
        link.took(&json!({"type":"event"}));
        assert_eq!(link.resume(), Some(Resume { bridge_id: "b1".into(), after: 9 }));
        link.leaving.store(true, Ordering::Release);
        assert_eq!(link.resume(), None);
    }
}

#[cfg(test)]
#[path = "claude_remote_tests.rs"]
mod host_tests;
