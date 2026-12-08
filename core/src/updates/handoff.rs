//! Busy local Claude sessions kept running through a Core update (YN-266).
//!
//! When the user allows it (`Settings`) and the candidate release says it
//! takes them over (`candidate_adopts`), a local Claude Agent whose Turn is
//! running or waiting for an approval does not hold the update until it
//! ends. At Seal its bridge's I/O stops on a line boundary and is parked
//! (`Bridge::park`), the bridge process left running. At Stop this Core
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
use super::{
    controller::Refusal,
    package::{self, Bundle, Manifest as Release},
    state::{Layout, Operation, Phase, ProcessIdentity},
};
use crate::{
    claude::{Bridge, Connection},
    claude_io::{Io, Owner},
    model::Agent,
    store::Activity,
    workspace::Workspace,
};
use anyhow::{bail, ensure, Context, Result};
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

/// What this release's helper answers to `handoff-capabilities`.
pub fn capabilities() -> Value {
    json!({"format":FORMAT,"harnesses":["claude"],"supported":SUPPORTED,"platform":package::platform()})
}

/// Why `candidate` cannot take over what this release hands over, if it
/// cannot: it must say it can (its helper's `handoff-capabilities`, which no
/// release before YN-266 has), on this platform, and run the same Claude
/// bridge as this one, since it talks to bridges this release started.
pub fn candidate_adopts(running: &Bundle, candidate: &Bundle) -> std::result::Result<(), Refusal> {
    if !SUPPORTED {
        return Err(("platform", "keeping sessions through an update is available on Linux and WSL only".into()));
    }
    same_bridge(&running.manifest, &candidate.manifest).map_err(|error| ("bridge", format!("{error:#}")))?;
    let mut command = std::process::Command::new(candidate.path.join("bin/yuzuno-update-helper"));
    command.arg("handoff-capabilities");
    capable(command).map_err(|error| ("release", format!("{error:#}")))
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
fn capable(command: std::process::Command) -> Result<()> {
    let said = super::helper::run_verifier(command, Duration::from_secs(10))
        .context("the new release cannot take sessions over")?;
    ensure!(
        said["format"] == FORMAT
            && said["supported"] == true
            && said["harnesses"].as_array().is_some_and(|names| names.iter().any(|name| name == "claude")),
        "the new release cannot take Claude sessions over"
    );
    Ok(())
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
    /// Waited for, and why, in a code the UI words.
    Waits(&'static str),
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
    parked: Vec<Kept>,
    /// Handed to the helper at Stop: in the moments before this Core exits,
    /// not its own to wait for, reconnect or start another bridge for.
    handed: HashSet<String>,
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

    /// Whether a busy Agent's session is kept through the update planned now
    /// instead of waited for: a local Claude session of this Core's own,
    /// connected, with nothing being sent or uncertain, and no approval
    /// request held in this Core only. Background shells are the caller's.
    pub(crate) fn handoff_keep(&self, agent: &Agent, activity: Activity) -> Keep {
        {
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
        }
        if agent.harness == "dsh" {
            // dsh takes its Workspace credential only when a session starts.
            return Keep::Waits("dsh");
        }
        if agent.harness != "claude" {
            return Keep::Waits("harness");
        }
        if agent.remote.is_some() {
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

    pub(crate) fn handoff_eligible(&self, agent: &Agent, activity: Activity) -> bool {
        matches!(self.handoff_keep(agent, activity), Keep::Kept)
    }

    /// At Seal, with admission sealed: parks every busy session the update
    /// may keep. One that cannot be parked fails the seal, and those parked
    /// are resumed (`unpark_for_update`).
    pub(crate) async fn park_for_update(self: &Arc<Self>) -> Result<usize> {
        let runtime = super::lifecycle::WorkspaceRuntime(self.clone());
        let ids = crate::db::blocking(move || super::controller::Runtime::blockers(&runtime))
            .await?
            .into_iter()
            .filter(|blocker| blocker.handoff)
            .filter_map(|blocker| blocker.agent_id)
            .collect::<Vec<_>>();
        ensure!(ids.len() <= MAX_SESSIONS, "More than {MAX_SESSIONS} busy sessions to keep");
        for id in &ids {
            if let Err(error) = self.park_one(id).await {
                self.unpark_for_update().await;
                return Err(error.context(format!("Agent {id} could not be kept through the update")));
            }
        }
        Ok(ids.len())
    }

    async fn park_one(self: &Arc<Self>, id: &str) -> Result<()> {
        let gate = self.gate(id).await;
        let _held = gate.lock().await;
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
        connection.bridge.pause_reading().await?;
        // What was read is applied before the connection leaves this Core's
        // map: claude_event drops events of a connection not in it.
        let parked = async {
            events.drain().await?;
            connection.bridge.park().await
        }
        .await;
        let parked = match parked {
            Ok(parked) => parked,
            Err(error) => {
                let _ = connection.bridge.resume_reading().await;
                return Err(error);
            }
        };
        let pending = {
            let agent_id = id.to_owned();
            self.stored(move |store| store.pending(&agent_id)).await
        };
        let crate::claude_io::Parked { io, owner, next, diagnostics, events: sender } = parked;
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
                // exit, so its connection leaves the map here, and the next
                // send starts another bridge that resumes the session.
                self.forget_connection(id, connection.generation, || {}).await;
                self.handoff_lost(id, &format!("{error:#}"), LOST_WHILE_PARKING).await;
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
        self.forget_connection(id, connection.generation, || self.handoff.inner.lock().unwrap().parked.push(kept))
            .await;
        Ok(())
    }

    /// Takes this Agent's connection of `generation` out of the map, as a
    /// close does (claude.rs); one made since, under another generation,
    /// stays. `then` runs before the map is let go of.
    async fn forget_connection(&self, id: &str, generation: u64, then: impl FnOnce()) {
        let _owned = self.owner(id).await;
        let mut connections = self.claudes.lock().unwrap();
        if connections.get(id).is_some_and(|c| c.generation == generation) {
            connections.remove(id);
        }
        then();
    }

    /// The parked sessions run on in this Core, each under its connection
    /// as before: the update did not reach Stop.
    pub(crate) async fn unpark_for_update(self: &Arc<Self>) -> usize {
        let kept = std::mem::take(&mut self.handoff.inner.lock().unwrap().parked);
        let mut resumed = 0;
        for kept in kept {
            let id = kept.agent_id.clone();
            let io = match Io::from_fds(kept.fds, kept.residual) {
                Ok(io) => io,
                Err(error) => {
                    eprintln!("Update: Agent {id}'s kept Claude session could not resume: {error:#}");
                    self.handoff_lost(&id, &format!("{error:#}"), LOST_WHILE_PARKING).await;
                    continue;
                }
            };
            let _owned = self.owner(&id).await;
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
        self.claude_event_loop(id, generation, rx, &events, backlog);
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

    /// A kept session whose pipes cannot be converted as it is parked ends
    /// there, and its connection leaves the map with it: the next send
    /// starts another bridge, which resumes the session, and the Turn that
    /// was running stays unconfirmed, never sent again. The session parked
    /// before it runs on, as the update stops there, and the next update
    /// keeps and hands over both (YN-266).
    #[tokio::test]
    async fn a_session_lost_while_parked_leaves_no_dead_connection() {
        struct Restore(Option<std::ffi::OsString>);
        impl Drop for Restore {
            fn drop(&mut self) {
                match &self.0 {
                    Some(value) => std::env::set_var("YUZUNO_CLAUDE_BRIDGE", value),
                    None => std::env::remove_var("YUZUNO_CLAUDE_BRIDGE"),
                }
            }
        }
        if !SUPPORTED || std::process::Command::new("node").arg("--version").output().is_err() {
            eprintln!("sessions are not kept on this platform, or node is not installed; skipped");
            return;
        }
        const SESSIONS: [&str; 2] = ["e0e0e0e0-0000-4000-8000-000000000266", "e0e0e0e0-0000-4000-8000-000000000267"];
        let _env = crate::claude::BRIDGE_ENV.lock().await;
        let _restore = Restore(std::env::var_os("YUZUNO_CLAUDE_BRIDGE"));
        // The real bridge over a scripted SDK: each start adds the session it
        // resumes to `starts.jsonl`, each prompt a line to `prompts`.
        std::env::set_var("YUZUNO_CLAUDE_BRIDGE", concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/session_notice_bridge.mjs"));
        let root = tempfile::tempdir().unwrap();
        let ws = Workspace::new(root.path().join("data"), root.path().to_string_lossy().into(), "unused".into()).unwrap();
        let mut agents = vec![];
        for (name, session) in ["kept", "lost"].into_iter().zip(SESSIONS) {
            let folder = root.path().join(name);
            fs::create_dir(&folder).unwrap();
            let id = ws
                .claude_create(name.into(), String::new(), folder.to_string_lossy().into(), "fixture".into(), None)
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
            ws.store.update(&id, "test/session", &json!({}), |d| d.agent.claude_session_id = Some(session.into())).unwrap();
            ws.disconnect_agent(&id).await.unwrap();
            ws.reconnect(&id).await.unwrap();
            ws.claude_send(&id, format!("{name}'s task")).await.unwrap();
            assert_eq!(prompts(&folder, 1).await, 1);
            agents.push((id, folder));
        }
        let [(kept, kept_folder), (lost, lost_folder)] = <[_; 2]>::try_from(agents).ok().unwrap();
        let generation = |id: &str| ws.claudes.lock().unwrap().get(id).map(|c| c.generation);
        let (kept_generation, lost_generation) = (generation(&kept).unwrap(), generation(&lost).unwrap());
        ws.handoff_plan(Some("op"));

        ws.park_one(&kept).await.unwrap();
        ws.handoff_fail_conversion(&lost);
        ws.park_one(&lost).await.unwrap_err();
        assert_eq!(generation(&lost), None, "no dead connection is left in the map");
        assert!(!ws.handoff_holds(&lost), "nothing holds it: the next send may start a bridge");
        let agent = ws.store.agent(&lost).unwrap();
        assert_eq!(agent.connection_state, "disconnected");
        assert_eq!(agent.error.as_deref(), Some(LOST_WHILE_PARKING), "unconfirmed, before any handover");

        // The update stops there: the session parked before runs on under
        // its own connection, in the Turn it was in.
        assert_eq!(ws.unpark_for_update().await, 1);
        assert_eq!(generation(&kept), Some(kept_generation));
        let bridge = ws.claudes.lock().unwrap().get(&kept).unwrap().bridge.clone();
        let status = bridge.request(json!({"op":"status"})).await.unwrap();
        assert_eq!(status["sessionId"], SESSIONS[0], "{status}");
        assert!(status["turnId"].is_string(), "still in its Turn: {status}");

        // The next send starts another bridge, which resumes the session; the
        // Turn that was running is not sent again.
        ws.claude_send(&lost, "lost's next task".into()).await.unwrap();
        assert!(generation(&lost).is_some_and(|generation| generation > lost_generation));
        let starts = fs::read_to_string(lost_folder.join("starts.jsonl")).unwrap();
        let last: Value = serde_json::from_str(starts.lines().last().unwrap()).unwrap();
        assert_eq!(last["resume"], SESSIONS[1], "{starts}");
        assert_eq!(prompts(&lost_folder, 2).await, 2, "its next task only");
        assert_eq!(prompts(&kept_folder, 1).await, 1);

        // The next update keeps both and hands them over.
        ws.park_one(&kept).await.unwrap();
        ws.park_one(&lost).await.unwrap();
        let fds = ws.handoff_take();
        assert_eq!(fds.len(), 6, "three pipes a session");
        for id in [&kept, &lost] {
            assert_eq!(generation(id), None);
            assert!(ws.handoff_parked(id));
            assert!(ws.claude_ensure(id).await.is_err(), "no second bridge for a session handed over");
        }
        // The bridges end with their input.
        drop(fds);
        assert_eq!(prompts(&kept_folder, 1).await, 1, "nothing sent again");
        assert_eq!(prompts(&lost_folder, 2).await, 2, "nothing sent again");
    }
}
