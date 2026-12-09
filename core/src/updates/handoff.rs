//! Busy local Claude sessions kept running through a Core update (YN-266).
//!
//! When the user allows it (`Settings`) and the candidate release says it
//! takes them over (`candidate_adopts`), a local Claude Agent whose Turn is
//! running or waiting for an approval does not hold the update until it
//! ends. At Seal its bridge stops taking requests, its I/O stops on a line
//! boundary and is parked (`Parking`), the bridge process left running; a
//! park stopped partway puts the session back as it was. At Stop this Core
//! writes what the next one needs to know into `updates/handoff-<operation>/`
//! and sends the bridges' pipes with its Stop answer over the update socket
//! (control.rs). The update helper, the same release as this Core, keeps
//! them only until it starts the candidate, which inherits them
//! (`take_inherited`) and takes each session over (`adopt`) before it
//! restores the others. A session whose bridge, record or credential does
//! not check out has its pipes closed and is marked restarted, as any Core
//! start marks a session it did not keep: the bridge ends with its input,
//! and its Turn's outcome stays unknown. Nothing is sent to it again.
//!
//! Neither a failed update nor a rollback hands a session over again: one
//! parked when the update does not reach Stop is resumed here (`unpark`);
//! one handed to a candidate that fails ends with that candidate.
//!
//! A remote Claude Agent rides the update instead (YN-280, `Keep::Rides`),
//! when the candidate says it takes such a session back (`remoteClaude` in
//! its capabilities) and the Agent's host on its machine has shown it keeps
//! a Turn across a dropped connection (`RemoteAgent::host_resumable`, a host
//! of protocol 2, YN-279). Nothing of it is parked or handed over: at Detach
//! its connection to that host closes without a goodbye, as a dropped one,
//! so the host keeps the Turn running and its approvals waiting, and the
//! record says it holds them (claude_remote.rs `dropped`). The next Core
//! takes it back as after any restart (store.rs `mark_restarted`,
//! `start_remote_recovery`).
//!
//! A remote Codex Agent rides it too, but only in what YN-280 showed across
//! a Core stop (acceptance/yn280-update-remote/codex_restart.py, Codex
//! 0.169): a Turn waiting for a command's approval, nothing else of it
//! running, on the app-server its machine's helper started (`runtime`).
//! That app-server runs in a session of its own, so closing this Core's
//! tunnel leaves the thread, the Turn and the approval with it, and the
//! next Core's recovery reconnects to the same app-server, which asks for
//! the approval again. The candidate must say it takes such a session back
//! (`remoteCodex`). A remote Codex Turn doing anything else, or waiting for
//! another kind of answer, is waited for (`codexRunning`), as is any other
//! remote Agent.
use super::{
    controller::Refusal,
    package::{self, Bundle, Manifest as Release},
    state::{Layout, Operation, Phase, ProcessIdentity},
};
use crate::{
    claude::{Bridge, Connection},
    claude_io::{Io, Owner, Parked},
    model::Agent,
    store::Activity,
    workspace::Workspace,
};
use anyhow::{anyhow, bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Arc},
    time::Duration,
};
use tokio::sync::{mpsc, watch};

/// What a manifest and a candidate's `handoff-capabilities` say they are.
pub const FORMAT: u32 = 1;
/// Names the inherited pipes for the candidate: `<operation>:<fd>,<fd>,...`,
/// three a session in the manifest's order (stdin, stdout, stderr).
pub const ENV: &str = "YUZUNO_UPDATE_HANDOFF";
/// SCM_MAX_FD (253) descriptors go in one message: three a session.
pub const MAX_SESSIONS: usize = 84;
/// Only on Linux (WSL included) has this been tried with real releases;
/// elsewhere every busy session is waited for, as before.
pub const SUPPORTED: bool = cfg!(target_os = "linux");
/// The most a bridge's unread output may be; a pipe holds 64 KiB, and a
/// line being read can be long.
const RESIDUAL_LIMIT: u64 = 64 * 1024 * 1024;
/// What the Agent of a kept session says once its bridge ended as this Core
/// parked it: the update stopped there, before handing anything over.
const LOST_WHILE_PARKING: &str =
    "Core 更新暂停这个 Claude 会话时连接中断，更新没有继续；上次执行是否完成尚未确认，不会自动重发。发送新消息时将恢复原会话。";
/// ... once the new Core, after the handover, did not take it over.
const NOT_TAKEN_OVER: &str =
    "Core 更新时没能接回这个 Claude 会话；上次执行是否完成尚未确认，不会自动重发。发送新消息时将恢复原会话。";
/// How long parking the busy sessions may take at Seal, well within the
/// Seal's own time (control.rs): past it, the session being parked is put
/// back as it was, those parked before run on, and the seal waits as when
/// one cannot be kept.
const PARK_BUDGET: Duration = Duration::from_secs(30);
/// How long putting a session back waits for its bridge's I/O to answer
/// what it was asked before: past it, a park asked for gives up the pipes.
const UNDO_WAIT: Duration = Duration::from_secs(10);

/// The user's choice, off until they turn it on.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    pub enabled: bool,
}

fn settings_path(layout: &Layout) -> PathBuf {
    layout.updates().join("handoff-settings.json")
}

/// The saved choice; off when none is saved or it cannot be read.
pub fn settings(layout: &Layout) -> Settings {
    fs::read(settings_path(layout))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

pub fn save_settings(layout: &Layout, settings: &Settings) -> Result<()> {
    package::atomic_json(&settings_path(layout), settings)
}

/// The way this release takes a remote Codex session back after an update
/// left it on its machine (YN-280): reconnect to the app-server recorded for
/// the Agent and resume its thread, which asks again for what waits.
pub(crate) const REMOTE_CODEX: u64 = 1;

/// What this release's helper answers to `handoff-capabilities`.
/// `remoteClaude`: after it starts, it takes back a remote Claude Agent
/// whose host of this protocol holds its Turn (YN-279), so an update to it
/// may leave such sessions running (YN-280). `remoteCodex`: likewise a
/// remote Codex Agent whose app-server holds a Turn waiting for approval.
pub fn capabilities() -> Value {
    json!({"format":FORMAT,"harnesses":["claude"],"supported":SUPPORTED,"platform":package::platform(),
        "remoteClaude":{"hostProtocol":crate::claude_remote::PROTOCOL},
        "remoteCodex":{"appServer":REMOTE_CODEX}})
}

/// Why `candidate` cannot take over what this release hands over, if it
/// cannot: it must say it can (its helper's `handoff-capabilities`, which no
/// release before YN-266 has), on this platform, and run the same Claude
/// bridge as this one, since it talks to bridges this release started.
pub fn candidate_adopts(running: &Bundle, candidate: &Bundle) -> std::result::Result<Adopts, Refusal> {
    if !SUPPORTED {
        return Err(("platform", "keeping sessions through an update is available on Linux and WSL only".into()));
    }
    same_bridge(&running.manifest, &candidate.manifest).map_err(|error| ("bridge", format!("{error:#}")))?;
    let mut command = std::process::Command::new(candidate.path.join("bin/yuzuno-update-helper"));
    command.arg("handoff-capabilities");
    let said = capable(command).map_err(|error| ("release", format!("{error:#}")))?;
    Ok(adopts(&said))
}

/// What a candidate that can take sessions over says it takes back: a
/// remote Claude session only by the host protocol this release speaks, a
/// remote Codex one only the way this release leaves it.
fn adopts(said: &Value) -> Adopts {
    Adopts {
        remote_claude: said["remoteClaude"]["hostProtocol"].as_u64() == Some(crate::claude_remote::PROTOCOL),
        remote_codex: said["remoteCodex"]["appServer"].as_u64() == Some(REMOTE_CODEX),
    }
}

fn same_bridge(running: &Release, candidate: &Release) -> Result<()> {
    let ours = bridge_files(running);
    ensure!(
        !ours.is_empty() && ours == bridge_files(candidate),
        "the new release runs a different Claude bridge"
    );
    Ok(())
}

/// What a candidate's helper answers to `handoff-capabilities` says it can.
fn capable(command: std::process::Command) -> Result<Value> {
    let said = super::helper::run_verifier(command, Duration::from_secs(10))
        .context("the new release cannot take sessions over")?;
    ensure!(
        said["format"] == FORMAT
            && said["supported"] == true
            && said["harnesses"].as_array().is_some_and(|names| names.iter().any(|name| name == "claude")),
        "the new release cannot take Claude sessions over"
    );
    Ok(said)
}

/// The Claude bridge's own modules, by their digests.
fn bridge_files(release: &Release) -> BTreeMap<&str, &str> {
    release
        .files
        .iter()
        .filter(|(path, _)| {
            path.starts_with("runtimes/claude/")
                && path.ends_with(".mjs")
                && !path.ends_with(".test.mjs")
                && !path.contains("/node_modules/")
        })
        .map(|(path, asset)| (path.as_str(), asset.sha256.as_str()))
        .collect()
}

/// What the next Core is told of the sessions handed to it.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Manifest {
    pub format: u32,
    pub operation_id: String,
    pub workspace_id: String,
    pub old_process: ProcessIdentity,
    pub sessions: Vec<Session>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Session {
    pub agent_id: String,
    pub session_id: String,
    /// The bridge's Turn when it was parked: Yuzuno's, and Claude's own.
    pub turn_id: Option<String>,
    pub native_turn_id: Option<String>,
    pub bridge: ProcessIdentity,
    /// The next request number: an earlier one may still be answered.
    pub next_request: u64,
    /// The runtime generation its approval requests were shown under.
    pub generation: u64,
    /// Its approval requests then, by Yuzuno's request ID.
    pub pending: Vec<String>,
    /// Whether it was started with the Workspace MCP, whose credential the
    /// next Core replaces (it revokes every earlier one when it starts).
    pub collaboration: bool,
    /// The end of its stderr.
    pub diagnostics: String,
}

fn directory(layout: &Layout, operation: &str) -> Result<PathBuf> {
    uuid::Uuid::parse_str(operation).context("Invalid update operation ID")?;
    Ok(layout.updates().join(format!("handoff-{operation}")))
}

fn residual_path(dir: &Path, index: usize) -> PathBuf {
    dir.join(format!("{index}.out"))
}

/// The handoff directories of other updates: what they held has ended.
fn prune(layout: &Layout, keep: Option<&str>) {
    let Ok(entries) = fs::read_dir(layout.updates()) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(operation) = name.strip_prefix("handoff-") else { continue };
        if Some(operation) == keep || uuid::Uuid::parse_str(operation).is_err() {
            continue;
        }
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

/// What becomes of a busy Agent's session in the update planned now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Keep {
    /// The update keeps no session: all are waited for, as before.
    Unplanned,
    Kept,
    /// A remote session left running on its machine (a Claude host, a
    /// Codex app-server), which holds its Turn for the next Core (YN-280):
    /// not waited for, not parked.
    Rides,
    /// Waited for, and why, in a code the UI words.
    Waits(&'static str),
}

/// What a candidate release takes over (`candidate_adopts`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Adopts {
    /// It takes back a remote Claude session whose host holds its Turn,
    /// by the host protocol this release speaks (YN-280, `Keep::Rides`).
    pub remote_claude: bool,
    /// It takes back a remote Codex session whose app-server holds a Turn
    /// waiting for a command's approval (`REMOTE_CODEX`).
    pub remote_codex: bool,
}

/// Whether a Codex Agent's open Turn waits for command approvals and does
/// nothing else: each answer it waits for is a command's approval, and no
/// item of an open Turn runs but the commands asked about (YN-280).
pub(crate) fn codex_waits_for_approval_only(detail: &crate::model::AgentDetail) -> bool {
    let open = detail.pending.iter().filter(|p| !p.stale).collect::<Vec<_>>();
    if open.is_empty() || open.iter().any(|p| p.method != "item/commandExecution/requestApproval") {
        return false;
    }
    let asked = open.iter().filter_map(|p| p.params["itemId"].as_str()).collect::<HashSet<_>>();
    detail.turns.iter().filter(|turn| turn["status"] == "inProgress").all(|turn| {
        turn["items"].as_array().is_none_or(|items| {
            items.iter().all(|item| item["status"] != "inProgress" || item["id"].as_str().is_some_and(|id| asked.contains(id)))
        })
    })
}

/// A session parked for the update, in this Core.
struct Kept {
    agent_id: String,
    generation: u64,
    events: Arc<crate::updates::events::EventBarrier>,
    sender: crate::backlog::EventSender,
    fds: [OwnedFd; 3],
    residual: Vec<u8>,
    owner: Owner,
    session: Session,
}

#[derive(Default)]
struct Inner {
    /// The update whose busy Claude sessions may be kept, when Apply allowed it.
    plan: Option<String>,
    /// What that update's candidate takes back of the remote sessions left
    /// on their machines (`Keep::Rides`).
    remote: Adopts,
    parked: Vec<Kept>,
    /// Handed to the helper at Stop: in the moments before this Core exits,
    /// not its own to wait for, reconnect or start another bridge for.
    handed: HashSet<String>,
    /// Left on their machines at Detach (`Keep::Rides`): no longer waited
    /// for here, the next Core's remote recovery takes them back. They stay
    /// left while the update goes on, a seal that met new work and waits
    /// again included (nothing of them is in this Core to restore); once it
    /// ends here (`handoff_plan(None)`, admission reopened) they are this
    /// Core's again, and its remote recovery takes their Turns back.
    left: HashSet<String>,
    /// Taken over from the Core this one replaced: not handed over again.
    adopted: HashSet<String>,
    /// Being taken over now: no other bridge may start for them.
    adopting: HashSet<String>,
    /// The update this Core took sessions over in, until it has ended here:
    /// those sessions are kept, not waited for, while it finishes.
    adopted_in: Option<String>,
    /// Agents whose next park fails as their pipes are converted.
    #[cfg(test)]
    fail_conversion: HashSet<String>,
    /// Where an Agent's next park stops, and who is told it got there.
    #[cfg(test)]
    stops: Vec<(String, &'static str, tokio::sync::oneshot::Sender<()>)>,
}

/// A busy session on its way out of this Core's hands at Seal (YN-266). Each
/// step is recorded before it is waited for, and what is waited for is kept
/// here, so that whatever stops the parking partway (an error, its time
/// running out, the Seal's caller giving up) leaves one of two outcomes: the
/// connection as it was, reading and taking requests; or, its pipes gone,
/// that connection out of the map and its Turn marked unconfirmed. Undoing
/// runs in a task of its own, in full whoever stops waiting for it, and only
/// ever puts back: nothing parks once what parked it has stopped.
struct Parking(Option<Undo>);

struct Undo {
    ws: Arc<Workspace>,
    id: String,
    connection: Connection,
    /// The Agent's gate, held until the parking is registered or undone.
    _gate: tokio::sync::OwnedMutexGuard<()>,
    step: Step,
}

enum Step {
    /// Nothing changed yet.
    Open,
    /// The bridge refuses requests (`Bridge::hold`).
    Held,
    /// ... and was asked to stop reading.
    Pausing(tokio::sync::oneshot::Receiver<Result<()>>),
    /// ... and stopped reading, or answered it could not.
    Paused,
    /// ... and was asked to park: the answer holds its pipes.
    Parking(tokio::sync::oneshot::Receiver<Result<Parked>>),
    /// Parked, not yet registered.
    Parked(Parked),
    /// Its pipes were lost on the way: the bridge ends with its input.
    Lost(String),
}

impl Parking {
    fn step(&mut self) -> &mut Step {
        &mut self.0.as_mut().expect("parking not ended").step
    }

    fn at(&mut self, step: Step) {
        *self.step() = step;
    }

    /// Waits for the answer to the pause asked.
    async fn paused(&mut self) -> Result<()> {
        let Step::Pausing(answer) = self.step() else { bail!("Claude bridge was not asked to pause") };
        let answer = answer.await;
        // Answered: paused, or reading on or ended as it says.
        self.at(Step::Paused);
        answer.map_err(|_| anyhow!("Claude bridge 已关闭"))?
    }

    /// Waits for the park asked: what it hands over is kept here until it
    /// is registered.
    async fn parked(&mut self, bridge: &Bridge) -> Result<()> {
        let Step::Parking(answer) = self.step() else { bail!("Claude bridge was not asked to park") };
        match answer.await {
            Ok(Ok(mut parked)) => {
                parked.next = bridge.next_request();
                self.at(Step::Parked(parked));
                Ok(())
            }
            // Not parked: it reads on, or ended and says so itself.
            Ok(Err(error)) => {
                self.at(Step::Paused);
                Err(error)
            }
            Err(_) => {
                self.at(Step::Paused);
                Err(anyhow!("Claude bridge 已关闭"))
            }
        }
    }

    /// What was parked, to register now.
    fn take(&mut self) -> Option<Parked> {
        match std::mem::replace(self.step(), Step::Open) {
            Step::Parked(parked) => Some(parked),
            step => {
                self.at(step);
                None
            }
        }
    }

    /// Registered: nothing to undo.
    fn finish(&mut self) {
        self.0 = None;
    }

    /// Undoes what was done before this returns, in a task of its own.
    async fn undo(mut self) {
        if let Some(undo) = self.0.take() {
            let _ = tokio::spawn(undo.run()).await;
        }
    }
}

impl Drop for Parking {
    fn drop(&mut self) {
        let Some(undo) = self.0.take() else { return };
        if matches!(undo.step, Step::Open) {
            return;
        }
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(undo.run());
        }
    }
}

impl Undo {
    async fn run(self) {
        let Undo { ws, id, connection, _gate, step } = self;
        let bridge = connection.bridge.clone();
        let step = match step {
            // The I/O carries out each command asked, answered or not: the
            // answer is waited for, and a park's holds the pipes.
            Step::Pausing(answer) => {
                let _ = tokio::time::timeout(UNDO_WAIT, answer).await;
                Step::Paused
            }
            Step::Parking(answer) => match tokio::time::timeout(UNDO_WAIT, answer).await {
                Ok(Ok(Ok(mut parked))) => {
                    parked.next = bridge.next_request();
                    Step::Parked(parked)
                }
                // Not parked: it reads on, or ended and says so itself.
                Ok(_) => Step::Paused,
                // Given up: the pipes go with the answer, when it comes.
                Err(_) => Step::Lost("its Claude bridge did not answer while it was being parked".into()),
            },
            step => step,
        };
        match step {
            Step::Open => {}
            Step::Held => bridge.release(),
            Step::Paused => {
                // Its output is read on from the line boundary it stopped at.
                let _ = tokio::time::timeout(UNDO_WAIT, bridge.resume_reading()).await;
                bridge.release();
            }
            Step::Parked(parked) => ws.restore_parked(&id, connection.generation, parked).await,
            Step::Lost(error) => {
                ws.forget_connection(&id, connection.generation).await;
                bridge.close();
                ws.handoff_lost(&id, &error, LOST_WHILE_PARKING).await;
            }
            Step::Pausing(_) | Step::Parking(_) => unreachable!("answered above"),
        }
    }
}

/// Those parked so far run on should what parks them stop partway, as the
/// update does not go on: in a task of its own, as `Parking`.
struct Resume(Option<Arc<Workspace>>);

impl Drop for Resume {
    fn drop(&mut self) {
        if let (Some(ws), Ok(runtime)) = (self.0.take(), tokio::runtime::Handle::try_current()) {
            runtime.spawn(async move {
                ws.unpark_for_update().await;
            });
        }
    }
}

pub(crate) struct State {
    inner: std::sync::Mutex<Inner>,
    /// False while this Core takes sessions over (`adopt`).
    settled: watch::Sender<bool>,
}

impl Default for State {
    fn default() -> Self {
        Self { inner: Default::default(), settled: watch::channel(true).0 }
    }
}

/// The pipes an update helper left this process, by `ENV`.
pub struct Inherited {
    pub operation: String,
    pub fds: Vec<OwnedFd>,
}

/// Takes the pipes an update helper left this process, before any thread
/// or child exists, so that none goes further whatever comes of them: each
/// one named is made close-on-exec, and `ENV` is removed. A Core that is not
/// a managed release takes none over.
pub fn take_inherited(managed: bool) -> Option<Inherited> {
    let value = std::env::var(ENV).ok()?;
    // Edition 2021: safe, and no other thread exists yet (main.rs).
    std::env::remove_var(ENV);
    inherit(&value, managed)
}

/// `take_inherited` of `ENV`'s value.
fn inherit(value: &str, managed: bool) -> Option<Inherited> {
    let (operation, list) = value.split_once(':')?;
    let mut fds = vec![];
    for raw in list.split(',').filter(|raw| !raw.is_empty()) {
        let Ok(fd) = raw.parse::<RawFd>() else { continue };
        if fd < 3 || fds.iter().any(|kept: &OwnedFd| kept.as_raw_fd() == fd) {
            continue;
        }
        // SAFETY: only read whether the number is open; not owned yet.
        let borrowed = unsafe { std::os::fd::BorrowedFd::borrow_raw(fd) };
        if rustix::io::fcntl_getfd(borrowed).is_err() {
            continue;
        }
        let _ = rustix::io::fcntl_setfd(borrowed, rustix::io::FdFlags::CLOEXEC);
        let fifo = rustix::fs::fstat(borrowed)
            .is_ok_and(|stat| rustix::fs::FileType::from_raw_mode(stat.st_mode as _) == rustix::fs::FileType::Fifo);
        if managed && fifo {
            // SAFETY: the helper opened this pipe for this process alone and
            // names it here; nothing else in this process refers to it.
            fds.push(unsafe { OwnedFd::from_raw_fd(fd) });
        }
    }
    managed.then(|| Inherited { operation: operation.to_owned(), fds })
}

/// What `adopt` takes over: the manifest, when it is this update's, the
/// pipes match it, and the candidate is the release starting now. Else the
/// pipes are closed and nothing is kept.
pub fn plan(layout: &Layout, inherited: Inherited) -> Option<(Manifest, Vec<OwnedFd>)> {
    let read = || -> Result<Manifest> {
        let op = layout.journal()?.operation.context("No update operation")?;
        ensure!(op.id == inherited.operation && op.phase == Phase::Starting, "Not this update's sessions");
        let dir = directory(layout, &op.id)?;
        let manifest: Manifest = serde_json::from_slice(&fs::read(dir.join("manifest.json"))?)?;
        ensure!(
            manifest.format == FORMAT
                && manifest.operation_id == op.id
                && manifest.workspace_id == op.workspace_id
                && manifest.old_process == op.old_process
                && manifest.sessions.len() * 3 == inherited.fds.len(),
            "Handed-over sessions do not match their pipes"
        );
        Ok(manifest)
    };
    match read() {
        Ok(manifest) => Some((manifest, inherited.fds)),
        Err(error) => {
            eprintln!("Update {}: no session is taken over: {error:#}", inherited.operation);
            None
        }
    }
}

impl Workspace {
    /// The update whose busy sessions may be kept, or none.
    pub(crate) fn handoff_plan(&self, operation: Option<&str>) {
        let mut inner = self.handoff.inner.lock().unwrap();
        inner.plan = operation.map(str::to_owned);
        if operation.is_none() {
            inner.remote = Adopts::default();
            inner.left.clear();
        }
        // Any update planned or ended here comes after the one it took
        // sessions over in.
        inner.adopted_in = None;
    }

    /// As `handoff_take` leaves an Agent it handed over.
    #[cfg(test)]
    pub(crate) fn handoff_handed(&self, id: &str) {
        self.handoff.inner.lock().unwrap().handed.insert(id.to_owned());
    }

    /// This Agent's next park fails as its pipes are converted, as
    /// `into_blocking_fd` can, the pipes closed with it.
    #[cfg(test)]
    pub(crate) fn handoff_fail_conversion(&self, id: &str) {
        self.handoff.inner.lock().unwrap().fail_conversion.insert(id.to_owned());
    }

    /// This Agent's next park stops at `step` ("held", "paused" or
    /// "parked") until it is undone; the receiver is told once it is there.
    #[cfg(test)]
    pub(crate) fn handoff_stop_at(&self, id: &str, step: &'static str) -> tokio::sync::oneshot::Receiver<()> {
        let (reached, told) = tokio::sync::oneshot::channel();
        self.handoff.inner.lock().unwrap().stops.push((id.to_owned(), step, reached));
        told
    }

    #[cfg(test)]
    async fn stop_here(&self, id: &str, step: &str) {
        let reached = {
            let mut inner = self.handoff.inner.lock().unwrap();
            let at = inner.stops.iter().position(|(agent, at, _)| agent == id && *at == step);
            at.map(|at| inner.stops.remove(at).2)
        };
        if let Some(reached) = reached {
            let _ = reached.send(());
            std::future::pending::<()>().await;
        }
    }

    /// As `adopt_handoff` leaves an Agent it took over in `operation`.
    #[cfg(test)]
    pub(crate) fn handoff_taken_over(&self, operation: &str, id: &str) {
        let mut inner = self.handoff.inner.lock().unwrap();
        inner.adopted.insert(id.to_owned());
        inner.adopted_in = Some(operation.to_owned());
    }

    pub(crate) fn handoff_planned(&self) -> Option<String> {
        self.handoff.inner.lock().unwrap().plan.clone()
    }

    /// What the planned update's candidate takes back of the remote
    /// sessions left on their machines (`Adopts`).
    pub(crate) fn handoff_plan_remote(&self, adopts: Adopts) {
        self.handoff.inner.lock().unwrap().remote = adopts;
    }

    /// Whether this Agent's bridge is parked, handed over or being taken
    /// over: no other bridge may start for it meanwhile.
    pub(crate) fn handoff_holds(&self, id: &str) -> bool {
        let inner = self.handoff.inner.lock().unwrap();
        inner.adopting.contains(id) || inner.handed.contains(id) || inner.parked.iter().any(|kept| kept.agent_id == id)
    }

    /// Whether this Agent's session is parked for the update or was handed
    /// over at Stop: its bridge runs on, and this Core neither waits for it
    /// nor reconnects it.
    pub(crate) fn handoff_parked(&self, id: &str) -> bool {
        let inner = self.handoff.inner.lock().unwrap();
        inner.handed.contains(id) || inner.parked.iter().any(|kept| kept.agent_id == id)
    }

    /// Whether Detach left `id` on its machine, riding the update
    /// (`Keep::Rides`): its Turn goes on there, not waited for here.
    pub(crate) fn handoff_left(&self, id: &str) -> bool {
        self.handoff.inner.lock().unwrap().left.contains(id)
    }

    /// Detach left `id` on its machine (lifecycle.rs `detach_for_update`).
    pub(crate) fn handoff_leave(&self, id: &str) {
        self.handoff.inner.lock().unwrap().left.insert(id.to_owned());
    }


    /// Whether a busy Agent's session is kept through the update planned now
    /// instead of waited for: a local Claude session of this Core's own,
    /// connected, with nothing being sent or uncertain, and no approval
    /// request held in this Core only. Background shells are the caller's.
    pub(crate) fn handoff_keep(&self, agent: &Agent, activity: Activity) -> Keep {
        let adopts = {
            let inner = self.handoff.inner.lock().unwrap();
            let taken = inner.adopted.contains(&agent.id) || inner.adopting.contains(&agent.id);
            if taken && inner.adopted_in.is_some() {
                // The update that handed it over is still finishing here.
                return Keep::Kept;
            }
            if inner.plan.is_none() {
                return Keep::Unplanned;
            }
            if taken {
                return Keep::Waits("takenOver");
            }
            inner.remote
        };
        if agent.harness == "dsh" {
            // dsh takes its Workspace credential only when a session starts.
            return Keep::Waits("dsh");
        }
        if agent.harness == "codex" {
            if let Some(remote) = &agent.remote {
                return self.remote_codex_keep(agent, remote, activity, adopts.remote_codex);
            }
        }
        if agent.harness != "claude" {
            return Keep::Waits("harness");
        }
        if let Some(remote) = &agent.remote {
            return self.remote_keep(agent, remote, activity, adopts.remote_claude);
        }
        if agent.status == "uncertain" || activity.uncertain {
            return Keep::Waits("uncertain");
        }
        if activity.sending {
            return Keep::Waits("sending");
        }
        if agent.closed_at.is_some() || agent.connection_state != "connected" || agent.claude_session_id.is_none() {
            return Keep::Waits("notReady");
        }
        let Some(generation) = self
            .claudes
            .lock()
            .unwrap()
            .get(&agent.id)
            .filter(|c| c.remote_instance.is_none() && c.events.is_some())
            .map(|c| c.generation)
        else {
            return Keep::Waits("notReady");
        };
        let held = self
            .deferred_permissions
            .lock()
            .unwrap()
            .iter()
            .any(|(id, shown, _)| *id == agent.id && *shown == generation);
        if held {
            Keep::Waits("heldApproval")
        } else {
            Keep::Kept
        }
    }

    /// A remote Claude session rides the update (`Keep::Rides`) only when
    /// the candidate takes it back (`allowed`), its host has shown it keeps a
    /// Turn across a dropped connection (`host_resumable`), and this Core's
    /// connection to that host now numbers its frames (a protocol 2 bridge,
    /// `HostLink::resume`): exactly what makes a drop leave the host holding
    /// the Turn and approvals. Anything else is waited for, as before.
    fn remote_keep(&self, agent: &Agent, remote: &crate::model::RemoteAgent, activity: Activity, allowed: bool) -> Keep {
        if !allowed || !remote.host_resumable {
            return Keep::Waits("remote");
        }
        if agent.status == "uncertain" || activity.uncertain {
            return Keep::Waits("uncertain");
        }
        if activity.sending {
            return Keep::Waits("sending");
        }
        if agent.closed_at.is_some() || agent.connection_state != "connected" || agent.claude_session_id.is_none() {
            return Keep::Waits("notReady");
        }
        let generation = self
            .claudes
            .lock()
            .unwrap()
            .get(&agent.id)
            .filter(|c| c.remote_instance.is_some() && c.events.is_some())
            .map(|c| c.generation);
        let holds_on_drop = generation
            .and_then(|generation| self.claude_hosts.link(&agent.id, generation))
            .is_some_and(|link| link.resume().is_some());
        if holds_on_drop {
            Keep::Rides
        } else {
            Keep::Waits("remote")
        }
    }

    /// A remote Codex session rides the update (`Keep::Rides`) only as YN-280
    /// showed one survives a Core stop: the candidate takes it back
    /// (`allowed`); its app-server is the one its machine's helper started
    /// and recorded (`runtime`, never on a contained machine); this Core is
    /// connected to it; and its Turn waits for a command's approval with
    /// nothing else of it running. Anything else is waited for.
    fn remote_codex_keep(&self, agent: &Agent, remote: &crate::model::RemoteAgent, activity: Activity, allowed: bool) -> Keep {
        if !allowed || remote.machine.contained || remote.runtime.is_none() {
            return Keep::Waits("remote");
        }
        if agent.status == "uncertain" || activity.uncertain {
            return Keep::Waits("uncertain");
        }
        if activity.sending {
            return Keep::Waits("sending");
        }
        if agent.closed_at.is_some() || agent.connection_state != "connected" || agent.thread_id.is_none()
            || !self.rpcs.lock().unwrap().get(&agent.id).is_some_and(|c| !c.closing) {
            return Keep::Waits("notReady");
        }
        if agent.status != "waiting" || !activity.pending {
            return Keep::Waits("codexRunning");
        }
        // What a send checks: its pending requests and its open Turns, not the whole record (T-140).
        let Ok(detail) = self.store.view(&agent.id, crate::store::Sel::Open) else {
            return Keep::Waits("notReady");
        };
        if codex_waits_for_approval_only(&detail) {
            Keep::Rides
        } else {
            Keep::Waits("codexRunning")
        }
    }

    pub(crate) fn handoff_eligible(&self, agent: &Agent, activity: Activity) -> bool {
        matches!(self.handoff_keep(agent, activity), Keep::Kept)
    }

    /// At Seal, with admission sealed: parks every busy session the update
    /// may keep, within `PARK_BUDGET`. One that cannot be parked in time is
    /// put back as it was and fails the seal, and those parked before run on
    /// (`unpark_for_update`), as they do should the Seal stop waiting.
    pub(crate) async fn park_for_update(self: &Arc<Self>) -> Result<usize> {
        let runtime = super::lifecycle::WorkspaceRuntime(self.clone());
        let ids = crate::db::blocking(move || super::controller::Runtime::blockers(&runtime))
            .await?
            .into_iter()
            // One that rides the update on its machine's host has nothing here to park.
            .filter(|blocker| blocker.handoff && !blocker.rides)
            .filter_map(|blocker| blocker.agent_id)
            .collect::<Vec<_>>();
        ensure!(ids.len() <= MAX_SESSIONS, "More than {MAX_SESSIONS} busy sessions to keep");
        let deadline = tokio::time::Instant::now() + PARK_BUDGET;
        let mut resume = Resume(Some(self.clone()));
        for id in &ids {
            if let Err(error) = self.park_one(id, deadline).await {
                self.unpark_for_update().await;
                resume.0 = None;
                return Err(error.context(format!("Agent {id} could not be kept through the update")));
            }
        }
        resume.0 = None;
        Ok(ids.len())
    }

    /// Parks one busy session by `deadline` (`Parking`). Not parked, it is
    /// put back before this returns.
    async fn park_one(self: &Arc<Self>, id: &str, deadline: tokio::time::Instant) -> Result<()> {
        let mut parking = None;
        let parked = tokio::time::timeout_at(deadline, self.park_steps(id, &mut parking)).await;
        let error = match parked {
            Ok(Ok(())) => return Ok(()),
            Ok(Err(error)) => error,
            Err(_) => anyhow!("parking its Claude session took too long"),
        };
        if let Some(parking) = parking {
            parking.undo().await;
        }
        Err(error)
    }

    async fn park_steps(self: &Arc<Self>, id: &str, parking: &mut Option<Parking>) -> Result<()> {
        let gate = self.gate(id).await.lock_owned().await;
        let agent_id = id.to_owned();
        let (agent, activity) = self.stored(move |store| store.update_readiness(&agent_id)).await?;
        ensure!(
            super::lifecycle::blocked_activity(&agent, activity).is_some() && self.handoff_eligible(&agent, activity),
            "its session can no longer be kept"
        );
        let connection = self.claudes.lock().unwrap().get(id).cloned().context("its Claude connection has ended")?;
        let events = connection.events.clone().context("Native event barrier is missing")?;
        let session_id = agent.claude_session_id.clone().context("no Claude session")?;
        let process = ProcessIdentity::read(connection.bridge.pid().context("Claude bridge has exited")?)?;
        let status = connection.bridge.request(json!({"op":"status"})).await?;
        ensure!(
            status["ready"] == true
                && status["sessionId"] == session_id.as_str()
                && status["configuring"] == false
                && status["interrupting"] == false,
            "its Claude bridge is changing its session"
        );
        let bridge = connection.bridge.clone();
        let parking = parking.insert(Parking(Some(Undo {
            ws: self.clone(),
            id: id.to_owned(),
            connection: connection.clone(),
            _gate: gate,
            step: Step::Open,
        })));
        // 1. Requests: one already sent gets its answer first; from here on
        // they are refused before they are sent.
        parking.at(Step::Held);
        bridge.hold().await?;
        #[cfg(test)]
        self.stop_here(id, "held").await;
        // 2. Output stops on a line boundary, and what was read is applied
        // before the connection leaves this Core's map: claude_event drops
        // events of a connection not in it.
        parking.at(Step::Pausing(bridge.ask(crate::claude_io::Control::PauseReading)));
        parking.paused().await?;
        #[cfg(test)]
        self.stop_here(id, "paused").await;
        events.drain().await?;
        let pending = {
            let agent_id = id.to_owned();
            self.stored(move |store| store.pending(&agent_id)).await
        };
        // 3. What is queued is written, and the pipes, process and state are
        // handed over, the bridge left running.
        parking.at(Step::Parking(bridge.ask(crate::claude_io::Control::Park)));
        parking.parked(&bridge).await?;
        #[cfg(test)]
        self.stop_here(id, "parked").await;
        // 4. Registered under the Agent's ownership, with nothing waited for
        // from taking what was parked to its connection leaving the map.
        let _owned = self.owner(id).await;
        let Parked { io, owner, next, diagnostics, events: sender } = parking.take().context("Claude bridge was not parked")?;
        let converted = io.into_fds();
        #[cfg(test)]
        let converted = converted.and_then(|fds| {
            ensure!(!self.handoff.inner.lock().unwrap().fail_conversion.remove(id), "a test's pipe conversion failed");
            Ok(fds)
        });
        let (fds, residual) = match converted {
            Ok(fds) => fds,
            Err(error) => {
                // Its pipes are gone with the conversion: the bridge ends
                // with its input, as when a Core stops. Parked, it reports no
                // exit: undoing takes its connection out of the map, and the
                // next send starts another bridge that resumes the session.
                parking.at(Step::Lost(format!("{error:#}")));
                return Err(error);
            }
        };
        let kept = Kept {
            agent_id: id.to_owned(),
            generation: connection.generation,
            events,
            sender,
            fds,
            residual,
            owner,
            session: Session {
                agent_id: id.to_owned(),
                session_id,
                turn_id: status["turnId"].as_str().map(str::to_owned),
                native_turn_id: status["nativeTurnId"].as_str().map(str::to_owned),
                bridge: process,
                next_request: next,
                generation: connection.generation,
                pending: pending
                    .map(|pending| pending.into_iter().filter(|p| !p.stale).map(|p| p.id).collect())
                    .unwrap_or_default(),
                collaboration: self.collaboration_url.get().is_some(),
                diagnostics,
            },
        };
        let mut connections = self.claudes.lock().unwrap();
        if connections.get(id).is_some_and(|c| c.generation == connection.generation) {
            connections.remove(id);
        }
        self.handoff.inner.lock().unwrap().parked.push(kept);
        parking.finish();
        Ok(())
    }

    /// Takes this Agent's connection of `generation` out of the map, as a
    /// close does (claude.rs); one made since, under another generation,
    /// stays.
    async fn forget_connection(&self, id: &str, generation: u64) {
        let _owned = self.owner(id).await;
        let mut connections = self.claudes.lock().unwrap();
        if connections.get(id).is_some_and(|c| c.generation == generation) {
            connections.remove(id);
        }
    }

    /// A parked bridge reads and takes requests again under its connection
    /// of `generation`, while that is still the Agent's: never two writers,
    /// so one made meanwhile keeps it, and the parked one ends.
    async fn restore_parked(&self, id: &str, generation: u64, parked: Parked) {
        let _owned = self.owner(id).await;
        let Parked { io, owner, next, diagnostics, events } = parked;
        let bridge = Bridge::start(events, io, owner, next, diagnostics);
        match self.claudes.lock().unwrap().get_mut(id) {
            Some(connection) if connection.generation == generation => connection.bridge = bridge,
            _ => bridge.close(),
        }
    }

    /// The parked sessions run on in this Core, each under its connection
    /// as before: the update did not reach Stop. Each is taken out of those
    /// parked only under its Agent's ownership, and run again with nothing
    /// waited for in between: stopped partway, this leaves the rest parked
    /// for whatever resumes them next.
    pub(crate) async fn unpark_for_update(self: &Arc<Self>) -> usize {
        let mut resumed = 0;
        loop {
            let Some(id) = self.handoff.inner.lock().unwrap().parked.first().map(|kept| kept.agent_id.clone()) else {
                break;
            };
            let _owned = self.owner(&id).await;
            let kept = {
                let mut inner = self.handoff.inner.lock().unwrap();
                let Some(index) = inner.parked.iter().position(|kept| kept.agent_id == id) else { continue };
                inner.parked.remove(index)
            };
            let io = match Io::from_fds(kept.fds, kept.residual) {
                Ok(io) => io,
                Err(error) => {
                    eprintln!("Update: Agent {id}'s kept Claude session could not resume: {error:#}");
                    // Marked in full, whoever stops waiting for it.
                    let ws = self.clone();
                    let error = format!("{error:#}");
                    let _ = tokio::spawn(async move { ws.handoff_lost(&id, &error, LOST_WHILE_PARKING).await }).await;
                    continue;
                }
            };
            let bridge = Bridge::start(kept.sender, io, kept.owner, kept.session.next_request, kept.session.diagnostics);
            let mut connections = self.claudes.lock().unwrap();
            if connections.contains_key(&id) {
                // Never two writers: a connection made meanwhile keeps it.
                bridge.close();
                continue;
            }
            connections.insert(
                id,
                Connection { remote_instance: None, generation: kept.generation, bridge, events: Some(kept.events) },
            );
            resumed += 1;
        }
        resumed
    }

    /// At Stop, before its phase is recorded: writes what the next Core
    /// needs to take the parked sessions over. Nothing is handed over yet.
    pub(crate) fn handoff_write(&self, layout: &Layout, op: &Operation) -> Result<usize> {
        let inner = self.handoff.inner.lock().unwrap();
        prune(layout, Some(&op.id));
        if inner.parked.is_empty() {
            return Ok(0);
        }
        let dir = directory(layout, &op.id)?;
        // A Stop of this update that came back without stopping left one.
        if dir.exists() {
            fs::remove_dir_all(&dir)?;
        }
        fs::create_dir(&dir)?;
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
        }
        for (index, kept) in inner.parked.iter().enumerate() {
            use std::io::Write;
            let mut file = super::state::private_file(&residual_path(&dir, index))?;
            file.write_all(&kept.residual)?;
            file.sync_all()?;
        }
        let manifest = Manifest {
            format: FORMAT,
            operation_id: op.id.clone(),
            workspace_id: op.workspace_id.clone(),
            old_process: op.old_process.clone(),
            sessions: inner.parked.iter().map(|kept| kept.session.clone()).collect(),
        };
        package::atomic_json(&dir.join("manifest.json"), &manifest)?;
        Ok(manifest.sessions.len())
    }

    /// Once Stop is recorded: the parked sessions' pipes, in the manifest's
    /// order, for the helper. From here this Core never touches them or their
    /// processes; it does not kill those it started when it ends.
    pub(crate) fn handoff_take(&self) -> Vec<OwnedFd> {
        let kept = {
            let mut inner = self.handoff.inner.lock().unwrap();
            let kept = std::mem::take(&mut inner.parked);
            inner.handed.extend(kept.iter().map(|kept| kept.agent_id.clone()));
            kept
        };
        let mut fds = Vec::with_capacity(kept.len() * 3);
        for kept in kept {
            if let Owner::Child(child) = kept.owner {
                // Dropping it would kill the bridge (kill_on_drop).
                std::mem::forget(child);
            }
            fds.extend(kept.fds);
        }
        fds
    }

    /// In the candidate, before it serves: takes the handed-over sessions
    /// over in the background (each needs this Core's Workspace MCP to answer
    /// for its new credential). Restore waits for it (`handoff_settled`).
    pub fn adopt_handoff(self: &Arc<Self>, layout: Layout, plan: Option<(Manifest, Vec<OwnedFd>)>) {
        let Some((manifest, fds)) = plan else { return };
        {
            let mut inner = self.handoff.inner.lock().unwrap();
            inner.adopting.extend(manifest.sessions.iter().map(|s| s.agent_id.clone()));
            inner.adopted_in = Some(manifest.operation_id.clone());
        }
        self.handoff.settled.send_replace(false);
        let ws = self.clone();
        tokio::spawn(async move {
            let dir = directory(&layout, &manifest.operation_id).ok();
            let mut outcomes = vec![];
            let mut fds = fds.into_iter();
            for (index, session) in manifest.sessions.iter().enumerate() {
                let triple = (fds.next(), fds.next(), fds.next());
                let result = match (triple, &dir) {
                    ((Some(stdin), Some(stdout), Some(stderr)), Some(dir)) => {
                        ws.adopt_one(&manifest.operation_id, session, [stdin, stdout, stderr], &residual_path(dir, index)).await
                    }
                    _ => Err(anyhow::anyhow!("its pipes are missing")),
                };
                let outcome = match result {
                    Ok(()) => {
                        ws.handoff.inner.lock().unwrap().adopted.insert(session.agent_id.clone());
                        json!({"agentId":session.agent_id,"adopted":true})
                    }
                    Err(error) => {
                        let message = format!("{error:#}");
                        eprintln!("Update {}: Agent {} was not taken over: {message}", manifest.operation_id, session.agent_id);
                        ws.handoff_lost(&session.agent_id, &message, NOT_TAKEN_OVER).await;
                        json!({"agentId":session.agent_id,"adopted":false,"error":message})
                    }
                };
                ws.handoff.inner.lock().unwrap().adopting.remove(&session.agent_id);
                outcomes.push(outcome);
            }
            if let Some(dir) = &dir {
                for index in 0..manifest.sessions.len() {
                    let _ = fs::remove_file(residual_path(dir, index));
                }
                let written = package::atomic_json(
                    &dir.join("outcome.json"),
                    &json!({"operationId":manifest.operation_id,"at":super::state::now(),"sessions":outcomes}),
                );
                if let Err(error) = written {
                    eprintln!("Update {}: handoff outcome not saved: {error:#}", manifest.operation_id);
                }
            }
            prune(&layout, Some(&manifest.operation_id));
            ws.handoff.settled.send_replace(true);
        });
    }

    /// Waits until every handed-over session is taken over or marked
    /// restarted.
    pub(crate) async fn handoff_settled(&self) {
        let mut settled = self.handoff.settled.subscribe();
        let _ = settled.wait_for(|settled| *settled).await;
    }

    async fn adopt_one(self: &Arc<Self>, operation: &str, session: &Session, fds: [OwnedFd; 3], residual: &Path) -> Result<()> {
        let id = session.agent_id.as_str();
        let agent_id = id.to_owned();
        let agent = self.stored(move |store| store.agent(&agent_id)).await?;
        ensure!(
            agent.closed_at.is_none()
                && agent.harness == "claude"
                && agent.remote.is_none()
                && agent.claude_session_id.as_deref() == Some(session.session_id.as_str()),
            "its record no longer names this Claude session"
        );
        ensure!(session.bridge.alive(), "its Claude bridge has exited");
        ensure!(fs::metadata(residual)?.len() <= RESIDUAL_LIMIT, "its unread output is too large");
        let io = Io::from_fds(fds, fs::read(residual)?)?;
        let generation = self.next_generation.fetch_add(1, Ordering::Relaxed);
        // Its approval requests answer to this connection now; one whose
        // answer was recorded but may not have reached Claude is not offered
        // again: whether it did is unknown.
        let (old, data) = (session.generation, json!({"operationId":operation,"from":session.generation,"to":generation}));
        self.record_meta(id, "claude/handedOver", data, move |m| {
            for p in m.pending.iter_mut().filter(|p| !p.stale) {
                if p.params["_responseSent"] == true {
                    p.stale = true;
                } else if p.params["_runtimeGeneration"].as_u64() == Some(old) {
                    p.params["_runtimeGeneration"] = generation.into();
                }
            }
        })
        .await?;
        let (tx, rx) = mpsc::channel(256);
        let events = crate::updates::events::EventBarrier::new(tx.clone());
        let backlog = Arc::new(crate::backlog::Backlog::default());
        let sender = crate::backlog::EventSender::observed(tx, backlog.clone());
        let connection = {
            // Held until the connection is in the map: no event of the new
            // generation is applied before (claude_event checks it).
            let _owned = self.owner(id).await;
            let bridge = Bridge::start(
                sender,
                io,
                Owner::Adopted(session.bridge.clone()),
                session.next_request,
                session.diagnostics.clone(),
            );
            let connection = Connection { remote_instance: None, generation, bridge, events: Some(events.clone()) };
            self.claudes.lock().unwrap().insert(id.to_owned(), connection.clone());
            self.backlogs.track(id, generation, backlog.clone());
            connection
        };
        self.claude_event_loop(id, generation, rx, &events, backlog, None);
        let checked = async {
            let status = connection.bridge.request(json!({"op":"status"})).await?;
            ensure!(
                status["ready"] == true && status["sessionId"] == session.session_id.as_str(),
                "its Claude bridge answers for another session"
            );
            ensure!(
                status["turnId"].is_null() || status["turnId"].as_str() == session.turn_id.as_deref(),
                "its Claude bridge runs another Turn"
            );
            if session.collaboration {
                // This Core revoked the credential it started with.
                let config = self
                    .collaboration_http_config(&agent)
                    .await?
                    .context("this Core has no Workspace MCP for its new credential")?;
                connection
                    .bridge
                    .request(json!({"op":"set_collaboration","collaborationMcp":config}))
                    .await
                    .context("its Workspace MCP credential could not be replaced")?;
            }
            Ok::<_, anyhow::Error>(())
        }
        .await;
        if let Err(error) = checked {
            {
                let _owned = self.owner(id).await;
                let mut connections = self.claudes.lock().unwrap();
                if connections.get(id).is_some_and(|c| c.generation == generation) {
                    connections.remove(id);
                }
            }
            if let Err(closed) = connection.bridge.close_and_wait().await {
                eprintln!("Update: Agent {id}'s Claude bridge did not end by itself: {closed:#}");
            }
            return Err(error);
        }
        if session.collaboration {
            self.collaboration_started(id, generation).await;
        }
        self.changed(id);
        Ok(())
    }

    /// A kept session that ended, before it was handed over or as it was
    /// taken over: its record says what a Core that stopped leaves it saying
    /// (`store::mark_restarted`), with `notice` if a Turn was running. It is
    /// written as an event is, through the record a running Core holds for a
    /// busy Agent; `Store::mark_restarted` writes only the rows, for a Core
    /// that is opening.
    async fn handoff_lost(&self, id: &str, error: &str, notice: &'static str) {
        let (agent, data) = (id.to_owned(), json!({"error":error}));
        let marked = self
            .stored(move |store| {
                store.record_event(&agent, "claude/handoffFailed", &data, crate::store::Sel::Open, |d| {
                    let running = d.turns.iter().any(|turn| turn["status"] == "inProgress");
                    crate::store::mark_restarted(d, false);
                    // A Turn was running: not taken over, nor sent again.
                    if running {
                        d.agent.error = Some(notice.into());
                    }
                })
            })
            .await;
        if let Err(error) = marked {
            eprintln!("Update: Agent {id} could not be marked restarted: {error:#}");
        }
        self.changed(id);
    }
}

/// This update's handoff, for the update status: whether it is planned, and
/// what came of the sessions handed over.
pub fn status(layout: &Layout, op: Option<&Operation>, planned: Option<String>, reason: Option<Value>) -> Value {
    let settings = settings(layout);
    let outcome = op
        .and_then(|op| directory(layout, &op.id).ok())
        .and_then(|dir| fs::read(dir.join("outcome.json")).ok())
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    let planned = op.is_some_and(|op| planned.as_deref() == Some(op.id.as_str()));
    json!({"supported":SUPPORTED,"enabled":settings.enabled,"planned":planned,"outcome":outcome,"reason":reason})
}

/// A Stop answer's pipes, checked against what it says it hands over.
pub fn received(answer: &Value, fds: Vec<OwnedFd>) -> Result<Vec<OwnedFd>> {
    let sessions = answer["handoff"].as_u64().unwrap_or(0) as usize;
    if sessions == 0 && fds.is_empty() {
        return Ok(fds);
    }
    if sessions > MAX_SESSIONS || fds.len() != sessions * 3 {
        bail!("Core handed over {} pipe(s) for {sessions} session(s)", fds.len());
    }
    Ok(fds)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::fd::IntoRawFd;

    fn open(fd: RawFd) -> bool {
        // SAFETY: only asks whether the number is open.
        rustix::io::fcntl_getfd(unsafe { std::os::fd::BorrowedFd::borrow_raw(fd) }).is_ok()
    }

    fn close_on_exec(fd: RawFd) -> bool {
        // SAFETY: as above.
        rustix::io::fcntl_getfd(unsafe { std::os::fd::BorrowedFd::borrow_raw(fd) })
            .is_ok_and(|flags| flags.contains(rustix::io::FdFlags::CLOEXEC))
    }

    /// Only open pipes it names are taken, once each, in their order; the
    /// standard streams, files and numbers not open are left alone.
    #[test]
    fn a_managed_core_takes_only_the_open_pipes_it_was_named() {
        let (read, write) = std::io::pipe().unwrap();
        let (read, write) = (read.into_raw_fd(), write.into_raw_fd());
        let file = tempfile::tempfile().unwrap();
        // Above any descriptor limit: never open, whatever other tests do.
        let closed = 999_999;
        let value = format!("op-1:{write},{read},1,{},{write},{closed},x,", file.as_raw_fd());
        let taken = inherit(&value, true).unwrap();
        assert_eq!(taken.operation, "op-1");
        assert_eq!(taken.fds.iter().map(|fd| fd.as_raw_fd()).collect::<Vec<_>>(), vec![write, read]);
        assert!(close_on_exec(read) && close_on_exec(write) && close_on_exec(file.as_raw_fd()));
        assert!(open(1) && open(file.as_raw_fd()), "what is not taken stays open");
        drop(taken);
        assert!(!open(read) && !open(write), "taken pipes close with what took them");
        assert!(inherit("no separator", true).is_none());
    }

    /// A Core that is not a managed release takes nothing over: what it was
    /// named stays open but goes no further than this process.
    #[test]
    fn a_core_that_is_not_managed_takes_nothing_over() {
        let (read, write) = std::io::pipe().unwrap();
        // Inheritable first, to see close-on-exec come back.
        rustix::io::fcntl_setfd(&read, rustix::io::FdFlags::empty()).unwrap();
        assert!(inherit(&format!("op-1:{}", read.as_raw_fd()), false).is_none());
        assert!(open(read.as_raw_fd()) && close_on_exec(read.as_raw_fd()));
        drop(write);
    }

    /// A Stop answer's pipes must be three a session it names.
    #[test]
    fn a_stop_answer_hands_over_three_pipes_a_session_or_none() {
        let pipes = |count: usize| {
            (0..count).map(|_| OwnedFd::from(std::io::pipe().unwrap().0)).collect::<Vec<_>>()
        };
        assert!(received(&json!({"stopping":true}), vec![]).unwrap().is_empty());
        assert_eq!(received(&json!({"stopping":true,"handoff":2}), pipes(6)).unwrap().len(), 6);
        assert!(received(&json!({"stopping":true,"handoff":2}), pipes(5)).is_err());
        assert!(received(&json!({"stopping":true}), pipes(3)).is_err(), "pipes the answer does not name");
        assert!(received(&json!({"stopping":true,"handoff":1}), vec![]).is_err());
        assert!(received(&json!({"handoff":MAX_SESSIONS + 1}), pipes(3 * (MAX_SESSIONS + 1))).is_err());
    }

    /// Only a release running the same bridge modules takes sessions over;
    /// tests and installed packages are not the bridge's.
    #[test]
    fn a_candidate_must_run_the_same_claude_bridge() {
        let temp = tempfile::tempdir().unwrap();
        let running = package::fixture(&temp.path().join("a"), "a").manifest;
        let mut candidate = package::fixture(&temp.path().join("b"), "b").manifest;
        same_bridge(&running, &candidate).unwrap();
        let mut asset = candidate.files["runtimes/claude/bridge.mjs"].clone();
        asset.sha256 = "0".repeat(64);
        for path in ["runtimes/claude/bridge.test.mjs", "runtimes/claude/node_modules/x/index.mjs"] {
            candidate.files.insert(path.into(), asset.clone());
        }
        same_bridge(&running, &candidate).unwrap();
        candidate.files.insert("runtimes/claude/credentials.mjs".into(), asset.clone());
        assert!(same_bridge(&running, &candidate).unwrap_err().to_string().contains("different Claude bridge"));
        candidate.files.remove("runtimes/claude/credentials.mjs");
        candidate.files.insert("runtimes/claude/bridge.mjs".into(), asset);
        assert!(same_bridge(&running, &candidate).is_err());
        let mut none = running.clone();
        none.files.retain(|path, _| !path.starts_with("runtimes/claude/"));
        assert!(same_bridge(&none, &none).is_err(), "a release without the bridge hands nothing over");
    }

    /// Why a candidate keeps no session, in a code the UI words: a release
    /// before YN-266 has no handoff-capabilities; another bridge is refused
    /// first.
    #[test]
    fn a_candidate_that_cannot_take_sessions_over_says_why() {
        let temp = tempfile::tempdir().unwrap();
        let running = package::fixture(&temp.path().join("a"), "a");
        let mut candidate = package::fixture(&temp.path().join("b"), "b");
        let code = |candidate: &Bundle| candidate_adopts(&running, candidate).unwrap_err().0;
        assert_eq!(code(&candidate), if SUPPORTED { "release" } else { "platform" });
        let mut asset = candidate.manifest.files["runtimes/claude/bridge.mjs"].clone();
        asset.sha256 = "0".repeat(64);
        candidate.manifest.files.insert("runtimes/claude/bridge.mjs".into(), asset);
        assert_eq!(code(&candidate), if SUPPORTED { "bridge" } else { "platform" });
    }

    fn says(answer: &str) -> std::process::Command {
        let mut command = std::process::Command::new("python3");
        command.args(["-I", "-c", &format!("print({answer:?})")]);
        command
    }

    /// A candidate takes sessions over only when its helper says it can,
    /// in this format and for Claude; a helper before YN-266 has no such
    /// command and fails.
    #[test]
    fn a_candidate_helper_must_say_it_takes_claude_sessions_over() {
        capable(says(r#"{"format":1,"supported":true,"harnesses":["codex","claude"]}"#)).unwrap();
        for answer in [
            r#"{"format":2,"supported":true,"harnesses":["claude"]}"#,
            r#"{"format":1,"supported":false,"harnesses":["claude"]}"#,
            r#"{"format":1,"supported":true,"harnesses":["codex"]}"#,
            r#"{"format":1,"supported":true}"#,
        ] {
            assert!(capable(says(answer)).is_err(), "{answer}");
        }
        let mut older = std::process::Command::new("python3");
        older.args(["-I", "-c", "raise SystemExit('unrecognized subcommand')"]);
        assert!(format!("{:#}", capable(older).unwrap_err()).contains("cannot take sessions over"));
    }

    /// A candidate takes back a remote Claude session its machine's host
    /// holds only when it says so for the host protocol this release speaks
    /// (YN-280); a candidate that says nothing of it takes local sessions
    /// over as before. This release says so.
    #[test]
    fn a_candidate_takes_remote_claude_sessions_back_only_by_this_host_protocol() {
        let ours = crate::claude_remote::PROTOCOL;
        assert!(adopts(&json!({"remoteClaude":{"hostProtocol":ours}})).remote_claude);
        for said in [
            json!({}),
            json!({"remoteClaude":true}),
            json!({"remoteClaude":{"hostProtocol":ours + 1}}),
            json!({"remoteClaude":{"hostProtocol":ours.to_string()}}),
        ] {
            assert!(!adopts(&said).remote_claude, "{said}");
        }
        let said = capable(says(r#"{"format":1,"supported":true,"harnesses":["claude"]}"#)).unwrap();
        assert_eq!(adopts(&said), Adopts::default(), "an earlier release: local sessions only");
        assert!(adopts(&capabilities()).remote_claude);
        if SUPPORTED {
            assert!(adopts(&capable(says(&capabilities().to_string())).unwrap()).remote_claude);
        }
    }

    /// Likewise a remote Codex session, only the way this release leaves it
    /// (YN-280); this release says so, and says it apart from Claude's.
    #[test]
    fn a_candidate_takes_remote_codex_sessions_back_only_as_this_release_leaves_them() {
        assert!(adopts(&json!({"remoteCodex":{"appServer":REMOTE_CODEX}})).remote_codex);
        assert!(!adopts(&json!({"remoteCodex":{"appServer":REMOTE_CODEX}})).remote_claude);
        for said in [json!({}), json!({"remoteCodex":true}), json!({"remoteCodex":{"appServer":REMOTE_CODEX + 1}}),
                     json!({"remoteClaude":{"hostProtocol":crate::claude_remote::PROTOCOL}})] {
            assert!(!adopts(&said).remote_codex, "{said}");
        }
        assert_eq!(adopts(&capabilities()), Adopts { remote_claude: true, remote_codex: true });
    }

    /// A Codex Turn waits for approval only, as YN-280 showed one survives a
    /// Core stop: command approvals alone, and nothing of an open Turn
    /// running but the commands asked about.
    #[test]
    fn a_codex_turn_rides_only_while_it_waits_for_command_approvals_alone() {
        let detail = |pending: Vec<(&str, &str)>, items: Value| {
            let mut d: crate::model::AgentDetail = serde_json::from_value(json!({"agent":{"id":"a","name":"a","cwd":"/w","model":"m",
                "color":"sage","harness":"codex","threadId":"t","claudeSessionId":null,"status":"waiting","connectionState":"connected",
                "createdAt":"","updatedAt":"","unreadCount":0,"pendingCount":0,"lastSeq":0,"reviewedSeq":0},
                "turns":[{"id":"turn","status":"inProgress","items":items}],"pending":[],"artifacts":[]})).unwrap();
            d.pending = pending.into_iter().map(|(method, item)| crate::model::PendingRequest {
                id: format!("r-{item}"), agent_id: "a".into(), method: method.into(),
                params: json!({"turnId":"turn","itemId":item}), created_at: String::new(), stale: false }).collect();
            d
        };
        let command = "item/commandExecution/requestApproval";
        let asked = json!([{"id":"m1","type":"agentMessage","text":"Running it."},{"id":"c1","type":"commandExecution","status":"inProgress"}]);
        assert!(codex_waits_for_approval_only(&detail(vec![(command, "c1")], asked.clone())));
        assert!(codex_waits_for_approval_only(&detail(vec![(command, "c1")], json!([]))), "asked before its item started");
        assert!(!codex_waits_for_approval_only(&detail(vec![], asked.clone())), "nothing asked");
        assert!(!codex_waits_for_approval_only(&detail(vec![("item/fileChange/requestApproval", "c1")], asked.clone())), "a file change");
        assert!(!codex_waits_for_approval_only(&detail(vec![(command, "c1"), ("item/tool/requestUserInput", "q1")], asked)), "a question too");
        let running = json!([{"id":"c1","type":"commandExecution","status":"inProgress"},{"id":"c2","type":"commandExecution","status":"inProgress"}]);
        assert!(!codex_waits_for_approval_only(&detail(vec![(command, "c1")], running)), "another command runs");
        let mut stale = detail(vec![(command, "c1")], json!([]));
        stale.pending[0].stale = true;
        assert!(!codex_waits_for_approval_only(&stale), "an approval from before a restart is no answer it waits for here");
    }

    /// Handoff directories of other updates go; this update's, and what is
    /// not a handoff directory, stay.
    #[test]
    fn only_other_updates_handoff_directories_are_pruned() {
        let temp = tempfile::tempdir().unwrap();
        let layout = Layout::open(temp.path()).unwrap();
        let (keep, other) = (uuid::Uuid::new_v4().to_string(), uuid::Uuid::new_v4().to_string());
        for name in [format!("handoff-{keep}"), format!("handoff-{other}"), "handoff-notes".into()] {
            fs::create_dir(layout.updates().join(name)).unwrap();
        }
        fs::write(layout.updates().join("handoff-settings.json"), b"{\"enabled\":true}").unwrap();
        prune(&layout, Some(&keep));
        assert!(layout.updates().join(format!("handoff-{keep}")).is_dir());
        assert!(!layout.updates().join(format!("handoff-{other}")).exists());
        assert!(layout.updates().join("handoff-notes").is_dir());
        assert!(settings(&layout).enabled);
        prune(&layout, None);
        assert!(!layout.updates().join(format!("handoff-{keep}")).exists());
        assert!(directory(&layout, "../x").is_err());
    }

    /// Off until the user turns it on; an unreadable choice is off.
    #[test]
    fn keeping_sessions_is_off_until_turned_on() {
        let temp = tempfile::tempdir().unwrap();
        let layout = Layout::open(temp.path()).unwrap();
        assert!(!settings(&layout).enabled);
        save_settings(&layout, &Settings { enabled: true }).unwrap();
        assert!(settings(&layout).enabled);
        fs::write(settings_path(&layout), b"{\"enabled\":true,\"extra\":1}").unwrap();
        assert!(!settings(&layout).enabled);
        assert_eq!(status(&layout, None, None, None)["enabled"], false);
        assert_eq!(capabilities()["harnesses"], json!(["claude"]));
    }

    /// A session the new Core did not take over is marked through the record
    /// it holds: a running Core holds a busy Agent's, and a mark written only
    /// to the rows would be lost behind it (YN-266).
    #[tokio::test]
    async fn a_session_not_taken_over_is_marked_through_the_record_held() {
        let root = tempfile::tempdir().unwrap();
        let ws = Workspace::new(root.path().into(), "/fixture".into(), "must-not-run".into()).unwrap();
        let mut detail = super::super::storage::tests::record();
        detail.agent.harness = "claude".into();
        detail.agent.status = "working".into();
        detail.agent.connection_state = "connected".into();
        detail.agent.claude_session_id = Some("session".into());
        detail.turns[0]["status"] = "inProgress".into();
        ws.store.insert(&detail).unwrap();
        ws.store.hold_for_test("a").unwrap();
        ws.handoff_lost("a", "its Claude bridge answers for another session", NOT_TAKEN_OVER).await;
        let agent = ws.store.agent("a").unwrap();
        assert_eq!((agent.connection_state.as_str(), agent.status.as_str()), ("disconnected", "offline"));
        assert_eq!(agent.error.as_deref(), Some(NOT_TAKEN_OVER), "unconfirmed, not sent again");
        assert!(ws.store.release_for_test("a"), "the record was held throughout");
    }

    /// Lines in `prompts` in an Agent's folder, one a prompt its bridge
    /// gave the scripted SDK, once no more come.
    async fn prompts(folder: &Path, expected: usize) -> usize {
        let count = || fs::read_to_string(folder.join("prompts")).map_or(0, |text| text.lines().count());
        for _ in 0..400 {
            if count() >= expected {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        count()
    }

    fn soon() -> tokio::time::Instant {
        tokio::time::Instant::now() + PARK_BUDGET
    }

    struct Restore(Option<std::ffi::OsString>);

    impl Drop for Restore {
        fn drop(&mut self) {
            match &self.0 {
                Some(value) => std::env::set_var("YUZUNO_CLAUDE_BRIDGE", value),
                None => std::env::remove_var("YUZUNO_CLAUDE_BRIDGE"),
            }
        }
    }

    /// Agents on the real bridge over a scripted SDK, each connected and in
    /// a Turn of its own session, as an update keeps them: each start adds
    /// the session it resumes to `starts.jsonl` in the Agent's folder, each
    /// prompt a line to `prompts`.
    struct Lab {
        ws: Arc<Workspace>,
        /// Each Agent's ID, folder and session.
        agents: Vec<(String, PathBuf, String)>,
        _root: tempfile::TempDir,
        _restore: Restore,
        _env: tokio::sync::MutexGuard<'static, ()>,
    }

    impl Lab {
        async fn new(names: &[&str]) -> Option<Self> {
            if !SUPPORTED || std::process::Command::new("node").arg("--version").output().is_err() {
                eprintln!("sessions are not kept on this platform, or node is not installed; skipped");
                return None;
            }
            let env = crate::claude::BRIDGE_ENV.lock().await;
            let restore = Restore(std::env::var_os("YUZUNO_CLAUDE_BRIDGE"));
            std::env::set_var("YUZUNO_CLAUDE_BRIDGE", concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/session_notice_bridge.mjs"));
            let root = tempfile::tempdir().unwrap();
            let ws = Workspace::new(root.path().join("data"), root.path().to_string_lossy().into(), "unused".into()).unwrap();
            let mut agents = vec![];
            for (index, name) in names.iter().enumerate() {
                let session = format!("e0e0e0e0-0000-4000-8000-{:012}", 266 + index);
                let folder = root.path().join(name);
                fs::create_dir(&folder).unwrap();
                let id = ws
                    .claude_create((*name).into(), String::new(), folder.to_string_lossy().into(), "fixture".into(), None)
                    .await
                    .unwrap()
                    .id;
                for _ in 0..400 {
                    if ws.store.agent(&id).unwrap().connection_state == "connected" {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                drop(ws.gate(&id).await.lock().await);
                // Its first Turn named the session, as Claude does; a bridge
                // started again resumes it.
                ws.store.update(&id, "test/session", &json!({}), |d| d.agent.claude_session_id = Some(session.clone())).unwrap();
                ws.disconnect_agent(&id).await.unwrap();
                ws.reconnect(&id).await.unwrap();
                ws.claude_send(&id, format!("{name}'s task")).await.unwrap();
                assert_eq!(prompts(&folder, 1).await, 1);
                agents.push((id, folder, session));
            }
            ws.handoff_plan(Some("op"));
            Some(Self { ws, agents, _root: root, _restore: restore, _env: env })
        }

        fn generation(&self, id: &str) -> Option<u64> {
            self.ws.claudes.lock().unwrap().get(id).map(|c| c.generation)
        }

        fn bridge(&self, id: &str) -> Arc<Bridge> {
            self.ws.claudes.lock().unwrap().get(id).expect("connected").bridge.clone()
        }

        /// Its bridge's status, once its connection answers again.
        async fn answered(&self, id: &str) -> Value {
            for _ in 0..400 {
                let bridge = self.ws.claudes.lock().unwrap().get(id).map(|c| c.bridge.clone());
                if let Some(Ok(status)) = match bridge {
                    Some(bridge) => Some(bridge.request(json!({"op":"status"})).await),
                    None => None,
                } {
                    return status;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            panic!("Agent {id}'s connection does not answer");
        }
    }

    /// A kept session whose pipes cannot be converted as it is parked ends
    /// there, and its connection leaves the map with it: the next send
    /// starts another bridge, which resumes the session, and the Turn that
    /// was running stays unconfirmed, never sent again. The session parked
    /// before it runs on, as the update stops there, and the next update
    /// keeps and hands over both (YN-266).
    #[tokio::test]
    async fn a_session_lost_while_parked_leaves_no_dead_connection() {
        let Some(lab) = Lab::new(&["kept", "lost"]).await else { return };
        let ws = &lab.ws;
        let [(kept, kept_folder, kept_session), (lost, lost_folder, lost_session)] =
            <[_; 2]>::try_from(lab.agents.clone()).ok().unwrap();
        let (kept_generation, lost_generation) = (lab.generation(&kept).unwrap(), lab.generation(&lost).unwrap());

        ws.park_one(&kept, soon()).await.unwrap();
        ws.handoff_fail_conversion(&lost);
        ws.park_one(&lost, soon()).await.unwrap_err();
        assert_eq!(lab.generation(&lost), None, "no dead connection is left in the map");
        assert!(!ws.handoff_holds(&lost), "nothing holds it: the next send may start a bridge");
        let agent = ws.store.agent(&lost).unwrap();
        assert_eq!(agent.connection_state, "disconnected");
        assert_eq!(agent.error.as_deref(), Some(LOST_WHILE_PARKING), "unconfirmed, before any handover");

        // The update stops there: the session parked before runs on under
        // its own connection, in the Turn it was in.
        assert_eq!(ws.unpark_for_update().await, 1);
        assert_eq!(lab.generation(&kept), Some(kept_generation));
        let status = lab.bridge(&kept).request(json!({"op":"status"})).await.unwrap();
        assert_eq!(status["sessionId"], kept_session.as_str(), "{status}");
        assert!(status["turnId"].is_string(), "still in its Turn: {status}");

        // The next send starts another bridge, which resumes the session; the
        // Turn that was running is not sent again.
        ws.claude_send(&lost, "lost's next task".into()).await.unwrap();
        assert!(lab.generation(&lost).is_some_and(|generation| generation > lost_generation));
        let starts = fs::read_to_string(lost_folder.join("starts.jsonl")).unwrap();
        let last: Value = serde_json::from_str(starts.lines().last().unwrap()).unwrap();
        assert_eq!(last["resume"], lost_session.as_str(), "{starts}");
        assert_eq!(prompts(&lost_folder, 2).await, 2, "its next task only");
        assert_eq!(prompts(&kept_folder, 1).await, 1);

        // The next update keeps both and hands them over.
        ws.park_one(&kept, soon()).await.unwrap();
        ws.park_one(&lost, soon()).await.unwrap();
        let fds = ws.handoff_take();
        assert_eq!(fds.len(), 6, "three pipes a session");
        for id in [&kept, &lost] {
            assert_eq!(lab.generation(id), None);
            assert!(ws.handoff_parked(id));
            assert!(ws.claude_ensure(id).await.is_err(), "no second bridge for a session handed over");
        }
        // The bridges end with their input.
        drop(fds);
        assert_eq!(prompts(&kept_folder, 1).await, 1, "nothing sent again");
        assert_eq!(prompts(&lost_folder, 2).await, 2, "nothing sent again");
    }

    /// A park stopped at any step, by its time running out or by the Seal
    /// no longer waiting for it, puts the session back as it was: the same
    /// connection and bridge process, reading where it stopped and taking
    /// requests, in its Turn, nothing sent again. While it is held, a
    /// request is refused before it is sent. It parks as before afterwards
    /// (YN-266).
    #[tokio::test]
    async fn a_park_stopped_partway_puts_the_session_back_as_it_was() {
        let Some(lab) = Lab::new(&["kept"]).await else { return };
        let ws = &lab.ws;
        let (id, folder, session) = lab.agents[0].clone();
        let (generation, pid) = (lab.generation(&id).unwrap(), lab.bridge(&id).pid());
        for step in ["held", "paused", "parked"] {
            for cancelled in [false, true] {
                let before = lab.bridge(&id);
                let mut reached = ws.handoff_stop_at(&id, step);
                if cancelled {
                    let parking = tokio::spawn({
                        let (ws, id) = (ws.clone(), id.clone());
                        async move { ws.park_one(&id, soon()).await }
                    });
                    reached.await.unwrap();
                    let refused = before.request(json!({"op":"status"})).await.unwrap_err();
                    assert!(format!("{refused:#}").contains("请求未发送"), "{step}: {refused:#}");
                    parking.abort();
                    assert!(parking.await.unwrap_err().is_cancelled());
                } else {
                    let deadline = tokio::time::Instant::now() + Duration::from_millis(1500);
                    let error = ws.park_one(&id, deadline).await.unwrap_err();
                    assert!(format!("{error:#}").contains("too long"), "{step}: {error:#}");
                    assert!(reached.try_recv().is_ok(), "{step}: stopped there");
                }
                let status = lab.answered(&id).await;
                assert_eq!(status["sessionId"], session.as_str(), "{step}: {status}");
                assert!(status["turnId"].is_string(), "{step}: still in its Turn: {status}");
                assert_eq!(lab.generation(&id), Some(generation), "{step}: the same connection");
                assert_eq!(lab.bridge(&id).pid(), pid, "{step}: the same bridge process");
                // Parked, the bridge's I/O ran again from what was handed over.
                assert_eq!(Arc::ptr_eq(&lab.bridge(&id), &before), step != "parked", "{step}");
                assert!(!ws.handoff_holds(&id), "{step}");
                assert_eq!(ws.store.agent(&id).unwrap().connection_state, "connected", "{step}");
            }
        }
        assert_eq!(prompts(&folder, 1).await, 1, "nothing sent again");
        ws.park_one(&id, soon()).await.unwrap();
        assert_eq!(ws.handoff_take().len(), 3);
    }

    /// The Seal stops waiting while the second of two sessions is parked but
    /// not yet registered: the first, parked and registered, runs on under
    /// its connection, the second is put back, both in their Turns, nothing
    /// sent again; the next seal parks both (YN-266).
    #[tokio::test]
    async fn a_seal_stopped_partway_leaves_every_session_running() {
        let Some(lab) = Lab::new(&["first", "second"]).await else { return };
        let ws = &lab.ws;
        let runtime = super::super::lifecycle::WorkspaceRuntime(ws.clone());
        let order = crate::db::blocking(move || super::super::controller::Runtime::blockers(&runtime))
            .await
            .unwrap()
            .into_iter()
            .filter(|blocker| blocker.handoff)
            .filter_map(|blocker| blocker.agent_id)
            .collect::<Vec<_>>();
        assert_eq!(order.len(), 2, "both are kept");
        let before = order.iter().map(|id| (lab.generation(id).unwrap(), lab.bridge(id).pid())).collect::<Vec<_>>();
        let reached = ws.handoff_stop_at(&order[1], "parked");
        let seal = tokio::spawn({
            let ws = ws.clone();
            async move { ws.park_for_update().await }
        });
        reached.await.unwrap();
        assert!(ws.handoff_parked(&order[0]), "the first is parked and registered");
        assert_eq!(lab.generation(&order[0]), None);
        seal.abort();
        assert!(seal.await.unwrap_err().is_cancelled());
        for (id, (generation, pid)) in order.iter().zip(before) {
            let status = lab.answered(id).await;
            assert!(status["turnId"].is_string(), "still in its Turn: {status}");
            assert_eq!(lab.generation(id), Some(generation));
            assert_eq!(lab.bridge(id).pid(), pid);
            assert!(!ws.handoff_holds(id));
        }
        for (_, folder, _) in &lab.agents {
            assert_eq!(prompts(folder, 1).await, 1, "nothing sent again");
        }
        assert_eq!(ws.park_for_update().await.unwrap(), 2);
        assert_eq!(ws.handoff_take().len(), 6);
    }
}
