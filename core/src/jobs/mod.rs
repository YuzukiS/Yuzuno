//! Durable local jobs. Core owns admission/reservations; systemd owns processes.
pub(crate) mod disk;
mod gpu;
#[cfg(test)]
mod backfill_tests;
#[cfg(test)]
mod gpu_tests;
#[cfg(test)]
mod limit_tests;
#[cfg(test)]
mod release_tests;
mod checkpoint;
mod cpu;
#[cfg(test)]
mod cpu_tests;
mod host;
mod history;
#[cfg(test)]
mod history_tests;
mod ids;
#[cfg(test)]
mod ids_tests;
mod list;
mod machine_env;
#[cfg(test)]
mod machine_env_tests;
#[cfg(test)]
mod list_tests;
#[cfg(test)]
mod logs_tests;
mod limit;
mod pause;
mod provenance;
#[cfg(test)]
mod provenance_tests;
pub(crate) mod queue;
mod remote;
mod ssh_mux;
#[cfg(all(test, target_os = "linux", target_env = "gnu"))]
#[path = "ssh_mux_tests.rs"]
pub(crate) mod ssh_mux_tests;
pub(crate) use remote::WINDOWS_LEGACY_ROOT;
pub(crate) use ssh_mux::lease as shared_ssh_lease;
pub(crate) use remote::{machine_preflight, python_there, PythonThere};
pub(crate) use remote::{unusable_python, UnusablePython};
/// Tests outside jobs drive remote Jobs themselves: no loop of Core's own
/// runs them, and each tick checks every Job now with a stand-in OpenSSH.
#[cfg(test)]
pub(crate) fn hold_loops_for_tests(ws: &Workspace) {
    let _ = ws.jobs.started.set(());
}
#[cfg(test)]
pub(crate) async fn remote_tick_for_tests(ws: &Arc<Workspace>, ssh: &str) -> anyhow::Result<bool> {
    ws.jobs.remote_seen.lock().unwrap().clear();
    remote::tick(ws, ssh).await
}
/// The OpenSSH program remote Jobs' helper calls use.
pub(crate) const SSH_PROGRAM: &str = remote::SSH;

/// The Job an Agent submitted with this requestId, and that submission as
/// recorded (taskId resolved): for the retry of a submission Core builds
/// itself (cleanup_inventory), before anything is asked of a machine again.
pub(crate) fn submitted(db: &rusqlite::Connection, actor: &str, request_id: &str)
    -> anyhow::Result<Option<(serde_json::Value, serde_json::Value)>> {
    use rusqlite::OptionalExtension as _;
    let row: Option<(String, String)> = db
        .query_row("SELECT input_json,response_json FROM collaboration_requests WHERE actor=?1 AND operation='job_submit' AND request_id=?2",
            rusqlite::params![store::actor_key(Some(actor)), request_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?;
    let Some((input, response)) = row else { return Ok(None) };
    let response: serde_json::Value = serde_json::from_str(&response)?;
    let id = response["jobId"].as_str().ok_or_else(|| anyhow::anyhow!("Invalid job receipt"))?;
    Ok(Some((serde_json::from_str(&input)?, store::get(db, id)?)))
}
mod resource_summary;
#[cfg(test)]
mod resource_tests;
mod suggestion;
#[cfg(test)]
mod suggestion_tests;
#[cfg(test)]
mod remote_tests;
#[cfg(test)]
mod mac_tests;
mod runs;
mod waits;
#[cfg(test)]
mod waits_tests;
/// A run of stages as a Brief's Live Reference shows it (YN-7); None for an unknown id.
pub(crate) fn run_live_ref(db: &rusqlite::Connection, id: &str) -> anyhow::Result<Option<serde_json::Value>> {
    runs::live_ref(db, id)
}
pub(crate) mod store;
mod task_cost;
pub(crate) mod service_control;
mod service_recovery;
#[cfg(test)]
mod pause_tests;
#[cfg(test)]
mod platform_tests;
#[cfg(test)]
mod checkpoint_tests;
#[cfg(test)]
mod run_tests;
// Its Jobs run as watch_tests' do, on Linux's cgroups and boot id.
#[cfg(all(test, target_os = "linux"))]
mod tick_labels_tests;
#[cfg(test)]
mod service_tests;
#[cfg(test)]
mod tests;
mod watch;
// Local Jobs' cgroups: Linux only.
#[cfg(all(test, target_os = "linux"))]
mod watch_tests;

use crate::{server::ApiError, workspace::Workspace};
use anyhow::{bail, ensure, Context, Result};
use axum::{
    extract::{Path, Query, State as AppState},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::{Arc, OnceLock},
    time::Duration,
};
use tokio::sync::{Mutex, Notify};

pub(crate) const COLLECTOR_MEMORY: u64 = 64;
pub(crate) const COLLECTOR_CPU: u64 = 100;
/// How many of this host's own Jobs hold an execution/collector slot at once,
/// unless the user saved another number (T-55, `local_job_slots`).
pub(crate) const DEFAULT_MAX_ACTIVE: usize = 4;
/// What the user may save for it.
pub(crate) const MAX_ACTIVE_RANGE: std::ops::RangeInclusive<u32> = 1..=16;
#[derive(Default)]
pub(crate) struct State {
    started: OnceLock<()>,
    gate: Mutex<()>,
    wake: Arc<Notify>,
    /// The GPU sampler's reading last recorded, by its observedAt (T-58).
    gpu_sampled: std::sync::Mutex<Option<String>>,
    /// The remote executor's own loop (remote.rs): its gate, its wake-up and
    /// when each remote attempt was last checked.
    remote_gate: Mutex<()>,
    remote_wake: Arc<Notify>,
    remote_seen: std::sync::Mutex<std::collections::HashMap<String, std::time::Instant>>,
    /// What each local attempt's files said when the host helper was last
    /// asked about it (T-59): the tick asks only when they call for it.
    watch: watch::Watch,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Resources {
    pub cpu_millis: u64,
    pub memory_mi_b: u64,
    pub swap_mi_b: u64,
}
impl Resources {
    fn reservation(&self) -> Self {
        Self {
            cpu_millis: self.cpu_millis + COLLECTOR_CPU,
            memory_mi_b: self.memory_mi_b + COLLECTOR_MEMORY,
            swap_mi_b: self.swap_mi_b,
        }
    }
    fn fits(&self, available: &Self) -> bool {
        self.cpu_millis <= available.cpu_millis
            && self.memory_mi_b <= available.memory_mi_b
            && self.swap_mi_b <= available.swap_mi_b
    }
    fn add(&mut self, other: &Self) {
        self.cpu_millis += other.cpu_millis;
        self.memory_mi_b += other.memory_mi_b;
        self.swap_mi_b += other.swap_mi_b;
    }
    fn available(&self, used: &Self) -> Self {
        Self {
            cpu_millis: self.cpu_millis.saturating_sub(used.cpu_millis),
            memory_mi_b: self.memory_mi_b.saturating_sub(used.memory_mi_b),
            swap_mi_b: self.swap_mi_b.saturating_sub(used.swap_mi_b),
        }
    }
}

/// How a Job's CPU may grow past its minimum (T-64): `elastic`, the default,
/// takes what the budget leaves free, at its start and while it runs;
/// `fixed` runs at its minimum, for timing-sensitive tests and performance
/// gates.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum CpuPolicy {
    #[default]
    Elastic,
    Fixed,
}

/// A Job's resources as submitted. CPU is one value (`cpuMillis`) or a range
/// (T-64): `cpuMillisMin`, the same field by another name and what admission
/// reserves, up to `cpuMillisMax`, with `cpuPolicy`. Memory and swap are hard
/// limits. Without a range it serializes exactly as before, so an older
/// caller's submission, retry and identity are unchanged.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", try_from = "RequestedWire")]
pub(crate) struct Requested {
    pub cpu_millis: u64,
    pub memory_mi_b: u64,
    pub swap_mi_b: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cpu_millis_max: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cpu_policy: Option<CpuPolicy>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RequestedWire {
    cpu_millis: Option<u64>,
    cpu_millis_min: Option<u64>,
    cpu_millis_max: Option<u64>,
    cpu_policy: Option<CpuPolicy>,
    memory_mi_b: u64,
    /// 0 when left out, as the guide has always said; a Job that names it
    /// serializes the same, so its identity and retries are unchanged.
    #[serde(default)]
    swap_mi_b: u64,
}
impl TryFrom<RequestedWire> for Requested {
    type Error = String;
    fn try_from(wire: RequestedWire) -> Result<Self, String> {
        let cpu_millis = match (wire.cpu_millis, wire.cpu_millis_min) {
            (Some(n), None) | (None, Some(n)) => n,
            (Some(_), Some(_)) => return Err("give cpuMillis or cpuMillisMin, not both: cpuMillisMin is cpuMillis by another name".into()),
            (None, None) => return Err("resources needs cpuMillis, or cpuMillisMin with cpuMillisMax for a range".into()),
        };
        Ok(Self { cpu_millis, memory_mi_b: wire.memory_mi_b, swap_mi_b: wire.swap_mi_b, cpu_millis_max: wire.cpu_millis_max, cpu_policy: wire.cpu_policy })
    }
}
impl Requested {
    /// The request at its minimum: what admission reserves, and what every
    /// path without a range (a remote machine, a lowering) works with.
    pub(crate) fn point(&self) -> Resources {
        Resources { cpu_millis: self.cpu_millis, memory_mi_b: self.memory_mi_b, swap_mi_b: self.swap_mi_b }
    }
    pub(crate) fn cpu(&self) -> cpu::Range {
        cpu::Range { min: self.cpu_millis, max: self.cpu_millis_max.unwrap_or(self.cpu_millis), policy: self.cpu_policy.unwrap_or_default() }
    }
}

/// The free-space verdict for the queued Job that starts next.
pub(crate) struct DiskCheck {
    pub job_id: String,
    pub verdict: disk::Verdict,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DiskReserve {
    /// GiB; null returns to the default.
    reserve_gi_b: Option<u64>,
}

/// A budget save (POST /api/jobs/budget): the budget, and how many of this
/// host's own Jobs run at once (T-55). Without `maxActive` that number stays
/// as it is; null returns it to the default.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BudgetSave {
    cpu_millis: u64,
    memory_mi_b: u64,
    swap_mi_b: u64,
    #[serde(default, deserialize_with = "present")]
    max_active: Option<Option<u32>>,
}

/// A field that is there, null or not: missing stays None.
fn present<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Option<u32>>, D::Error> {
    Option::<u32>::deserialize(d).map(Some)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WindowsJobs {
    /// The most Windows attempts at once, 1–64; null returns to the default (2).
    max_jobs: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Submit {
    request_id: String,
    task_id: String,
    agent_id: Option<String>,
    name: String,
    cwd: String,
    argv: Vec<String>,
    #[serde(default)]
    env: BTreeMap<String, String>,
    resources: Requested,
    #[serde(default)]
    exclusive: bool,
    #[serde(default = "default_timeout")]
    timeout_seconds: u64,
    #[serde(default = "yes")]
    guard_git: bool,
    /// With guardGit, freeze only the tracked content under these paths
    /// (relative to cwd) instead of the whole checkout (T-50).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    guard_paths: Vec<String>,
    #[serde(default)]
    inputs: Vec<String>,
    #[serde(default)]
    outputs: Vec<String>,
    /// Files a clean exit must leave behind, verified before it counts as success.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    artifacts: Vec<Artifact>,
    /// Local NVIDIA GPUs the command needs, admitted with its CPU and RAM.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    gpu: Option<gpu::GpuRequest>,
    /// A registered SSH machine (Linux, or macOS with its limits declared
    /// only) to run on instead of this host, or
    /// `local` (this host) or `agent` (the submitting Agent's machine), which
    /// Core resolves at submit (T-162).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    machine_id: Option<String>,
    /// `machine_id` as the submission named it (Some(None): none), once Core
    /// resolved an alias, or no machine on a macOS Core: what a retry is
    /// matched against and what the Job's target shows.
    #[serde(skip)]
    requested_machine: Option<Option<String>>,
    /// How the command saves and exits when the user stops it at a
    /// checkpoint (T-109). This host's Jobs only: standalone, or a run's
    /// stage (YN-30), whose resume is that stage's next attempt.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    checkpoint: Option<Checkpoint>,
    /// The verified checkpoint a resumed Job continues from: set only by the
    /// user's resume (checkpoint.rs), never accepted in a submission.
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    checkpoint_from: Option<Value>,
    /// The web service this command serves, on this host (T-5): a new
    /// Project service, or an existing one served anew. Not with machineId,
    /// not exclusive, not in a run's stages.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    service: Option<crate::service_jobs::Declared>,
    /// The service it is linked to once Core has registered or named it:
    /// set at submit, never part of the request (as `requested_machine`).
    #[serde(skip)]
    service_link: Option<crate::service_jobs::Link>,
    /// GUI lifecycle CAS only; never deserialized from job_submit or a retained spec.
    #[serde(skip)]
    service_control: Option<service_control::StartGuard>,
    /// The names env took from its machine's Job environment once it was
    /// merged in (YN-194, machine_env::apply), before the Job's identity is
    /// computed; None until then. Never part of the request.
    #[serde(skip)]
    env_from_machine: Option<Vec<String>>,
}

/// A command's own stop protocol: on the user's stop its wrapper sends it
/// `signal`; it saves into the attempt's checkpoint folder, writes the
/// manifest last and exits `stoppedExitCode` within `graceSeconds`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Checkpoint {
    #[serde(default = "default_checkpoint_signal")]
    signal: String,
    grace_seconds: u64,
    stopped_exit_code: i32,
}
fn default_checkpoint_signal() -> String {
    "SIGTERM".into()
}

/// A file a command must produce. Only its structure is checked (a complete
/// regular file inside cwd, at least `minBytes`, whole JSON or JSON lines);
/// whether its content is valid for the experiment is the project's call.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Artifact {
    path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    format: Option<ArtifactFormat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    min_bytes: Option<u64>,
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ArtifactFormat {
    Bytes,
    Json,
    Jsonl,
}

/// A path below cwd: not absolute and never through a parent directory.
fn relative_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 4096
        && !path.contains('\0')
        && !std::path::Path::new(path).is_absolute()
        && !std::path::Path::new(path)
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
}
/// A drive path on Windows, such as C:\work or C:/work, without control
/// characters. Network and device paths are not accepted.
fn windows_absolute(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
        && !path.chars().any(char::is_control)
}
/// A path below a Windows cwd: no drive, not rooted (\ or /), no stream or
/// drive colon, never through a parent directory with either separator.
fn windows_relative(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 4096
        && !path.chars().any(char::is_control)
        && !path.starts_with(['\\', '/'])
        && !path.contains(':')
        && !path.split(['\\', '/']).any(|part| part == "..")
}
fn default_timeout() -> u64 {
    86400
}
fn yes() -> bool {
    true
}
/// `machineId` naming this Core's host, the id its Machines list gives it.
pub(super) const CORE_HOST: &str = "local";
/// `machineId` naming the machine the submitting Agent runs on: resolved by
/// Core from that Agent's own record at submit, never from the request.
pub(super) const AGENT_MACHINE: &str = "agent";

/// A machine's Jobs budget and what Jobs reserve of it now, read in the
/// caller's transaction, for an executor's dispatch choosing its machine
/// (T-35 S3b, collaboration_store/executor_choice.rs): `local` or a
/// registered machine's id. None when it has no budget: an SSH machine
/// without one, or this Core host before one is saved and with no
/// `default_local` (`local_budget_default`).
pub(crate) fn machine_headroom(db: &rusqlite::Connection, machine: &str, default_local: Option<&Value>)
    -> Result<Option<(Resources, Resources)>> {
    if machine == CORE_HOST {
        if !local_budget_saved(db)? && default_local.is_none() {
            return Ok(None);
        }
        return Ok(Some((store::budget(db, default_local)?, store::reserved(db)?.0)));
    }
    let Some(budget) = remote::machine_settings(db, machine)?.and_then(|m| m.budget) else { return Ok(None) };
    let budget = Resources { cpu_millis: budget.cpu_millis.into(), memory_mi_b: budget.memory_mib.into(), swap_mi_b: 0 };
    Ok(Some((budget, remote::machine_reserved(db, machine)?)))
}

/// Whether this Core host's Jobs budget is saved, read in the caller's
/// transaction: until then its default comes from the host itself.
pub(crate) fn local_budget_saved(db: &rusqlite::Connection) -> Result<bool> {
    Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM local_job_settings WHERE id=1)", [], |r| r.get(0))?)
}

/// This Core host's suggested Jobs budget while none is saved, as its first
/// local Job would save it; none once one is. Read before a transaction
/// that needs it (`machine_headroom`).
pub(crate) async fn local_budget_default(ws: &Workspace) -> Result<Option<Value>> {
    if ws.stored(|store| store.job_budget_saved()).await? {
        return Ok(None);
    }
    Ok(Some(host::machine_info().await?["suggestedBudget"].clone()))
}

/// The start record of a local Job's attempt (started.json), if it has one.
pub(crate) fn started_record(data: &std::path::Path, job: &Value) -> Option<Value> {
    let folder = host::folder(data, job).ok()?;
    serde_json::from_slice(&std::fs::read(folder.join("started.json")).ok()?).ok()
}

impl Submit {
    /// The submission as it was sent: what its idempotency record keeps and
    /// a retry is compared with, whatever an alias resolved to.
    pub(super) fn as_requested(&self) -> Result<Value> {
        let mut value = serde_json::to_value(self)?;
        match &self.requested_machine {
            Some(Some(named)) => value["machineId"] = json!(named),
            Some(None) => {
                if let Some(fields) = value.as_object_mut() {
                    fields.remove("machineId");
                }
            }
            None => {}
        }
        Ok(value)
    }
    /// The machine as the submission named it, if it named one.
    pub(super) fn named_machine(&self) -> Option<&str> {
        match &self.requested_machine {
            Some(named) => named.as_deref(),
            None => self.machine_id.as_deref(),
        }
    }
    /// An alias Core still has to resolve (see `Store::resolve_machine`).
    fn alias(&self) -> bool {
        matches!(self.machine_id.as_deref(), Some(CORE_HOST | AGENT_MACHINE))
    }
    /// Linux defaults for a command on this host or a Linux machine; a
    /// Windows command keeps its own environment.
    fn default_env(&mut self) {
        if self.machine_id.as_deref() == Some(remote::WINDOWS) {
            return;
        }
        self.env.entry("PATH".into()).or_insert_with(|| machine_env::DEFAULT_PATH.into());
        self.env.entry("LANG".into()).or_insert_with(|| machine_env::DEFAULT_LANG.into());
    }
    fn validate(&self) -> Result<()> {
        ensure!(
            !self.request_id.trim().is_empty() && self.request_id.len() <= 128,
            "requestId must contain 1–128 bytes"
        );
        self.validate_checkpoint()?;
        self.validate_machine()?;
        if let Some(service) = &self.service {
            ensure!(
                self.machine_id.as_deref() != Some(remote::MAC),
                "service is not available on a macOS Core in this version: a service Job needs Linux with a systemd user manager, and This Mac runs its Jobs in the limited mode; nothing was queued"
            );
            // An alias is checked again once resolved (job_submit).
            ensure!(
                self.machine_id.is_none() || self.alias(),
                "service applies to Jobs on this Core's host only in this version; omit machineId"
            );
            ensure!(
                !self.exclusive,
                "a service Job cannot be exclusive: it serves until it is stopped, and an exclusive Job holds every other Job back"
            );
            // A resume is a new Job of the stopped one's submission, which
            // has no service link: a served service is restarted instead.
            ensure!(
                self.checkpoint.is_none(),
                "a service Job has no stop at a checkpoint: to restart it, cancel it and serve its serviceId again"
            );
            service.validate()?;
        }
        self.validate_command()
    }
    /// What a Job on another machine cannot have, which Core enforces or
    /// sees only on this host; a run's stage on a machine too (YN-83 S2).
    /// An alias is checked again once resolved.
    pub(super) fn validate_machine(&self) -> Result<()> {
        if self.machine_id.as_deref() == Some(remote::MAC) {
            self.validate_mac()?;
        } else if let Some(machine) = self.machine_id.as_ref().filter(|_| !self.alias()) {
            // What Core can enforce or see on this host does not exist there.
            ensure!(!machine.trim().is_empty() && machine.len() <= 128, "machineId must contain 1–128 bytes");
            // An SSH machine's GPUs are admitted there (YN-83 S2 PR6); Windows' are not.
            ensure!(
                machine != remote::WINDOWS || self.gpu.is_none(),
                "GPU admission is not available on Windows on this PC; omit gpu"
            );
            ensure!(
                self.resources.cpu().max == self.resources.cpu_millis,
                "A CPU range up to cpuMillisMax is for this Core's host only: a remote machine runs at cpuMillis. Omit cpuMillisMax for machineId"
            );
            ensure!(!self.exclusive, "exclusive applies to this host's jobs only; omit it for a remote machine");
            // On an SSH machine the helper there reads Git (YN-83 S2); the
            // Windows helper does not.
            ensure!(
                machine != remote::WINDOWS || !self.guard_git,
                "guardGit is not available on Windows on this PC: its helper does not read Git; set guardGit to false and list the files to freeze as inputs"
            );
            ensure!(
                machine != remote::WINDOWS || self.guard_paths.is_empty(),
                "guardPaths narrows guardGit, which is not available on Windows on this PC; omit it"
            );
            // On an SSH machine they are streamed from there when downloaded
            // (YN-83 S2); Windows' helper streams nothing.
            ensure!(
                machine != remote::WINDOWS || self.outputs.is_empty(),
                "outputs are not available on Windows on this PC: its files stay there, so declare them as artifacts instead"
            );
            // On Windows, files of that PC: inputs on a drive or below cwd,
            // artifacts below cwd, with Windows' separators.
            ensure!(
                machine != remote::WINDOWS
                    || self.inputs.iter().all(|p| windows_absolute(p) || windows_relative(p)),
                "inputs on Windows are drive paths such as C:\\data\\a.txt or paths relative to cwd, never through .."
            );
            ensure!(
                machine != remote::WINDOWS || self.artifacts.iter().all(|a| windows_relative(&a.path)),
                "artifacts on Windows are paths relative to cwd, such as out\\result.json, never through .. and without a drive or :"
            );
        }
        Ok(())
    }
    /// What This Mac does not have (YN-108 M2c): a macOS Core's Jobs run
    /// there as on a Mac reached over SSH, so what Core can enforce or see
    /// only on a Linux host is refused, before anything is queued.
    fn validate_mac(&self) -> Result<()> {
        let why = "on This Mac, where a macOS Core runs its Jobs in the limited mode";
        ensure!(self.gpu.is_none(), "GPU admission is not available {why}; omit gpu");
        ensure!(
            self.resources.cpu().max == self.resources.cpu_millis,
            "A CPU range up to cpuMillisMax needs a Linux host's cgroup: {why}, a Job runs at cpuMillis. Omit cpuMillisMax"
        );
        ensure!(!self.exclusive, "exclusive is not available {why}; omit it");
        Ok(())
    }
    /// A declared checkpoint's protocol, for a Job and for a run's stage.
    fn validate_checkpoint(&self) -> Result<()> {
        if let Some(checkpoint) = &self.checkpoint {
            ensure!(
                self.machine_id.as_deref() != Some(remote::MAC),
                "Stop at a checkpoint is not available on a macOS Core in this version: it needs Linux with a systemd user manager; omit checkpoint"
            );
            // On an SSH machine its supervisor there sends the signal, applies
            // the grace period and checks the files (YN-280); an alias is
            // checked again once resolved (job_submit), and a machine that
            // named macOS refuses it at submit (create_remote) or its start.
            ensure!(
                self.machine_id.as_deref() != Some(remote::WINDOWS),
                "Stop at a checkpoint is not available on Windows on this PC in this version; omit checkpoint"
            );
            ensure!(
                matches!(checkpoint.signal.as_str(), "SIGTERM" | "SIGINT" | "SIGUSR1"),
                "checkpoint.signal must be SIGTERM, SIGINT or SIGUSR1"
            );
            ensure!(
                (10..=900).contains(&checkpoint.grace_seconds) && checkpoint.grace_seconds < self.timeout_seconds,
                "checkpoint.graceSeconds must be 10–900 and shorter than timeoutSeconds"
            );
            ensure!(
                (1..=125).contains(&checkpoint.stopped_exit_code),
                "checkpoint.stoppedExitCode must be 1–125, never 0: a stop must not look like a finished run"
            );
        }
        Ok(())
    }
    /// Everything but the request identity, which a run's stage takes from its run.
    fn validate_command(&self) -> Result<()> {
        ensure!(
            !self.name.trim().is_empty() && self.name.len() <= 160,
            "Job name must contain 1–160 bytes"
        );
        if self.machine_id.as_deref() == Some(remote::WINDOWS) {
            ensure!(
                windows_absolute(&self.cwd) && self.cwd.len() <= 4096,
                "cwd must be an absolute Windows directory such as C:\\work for machineId windows"
            );
        } else {
            ensure!(
                std::path::Path::new(&self.cwd).is_absolute() && self.cwd.len() <= 4096,
                "cwd must be an absolute local directory"
            );
        }
        ensure!(
            !self.argv.is_empty()
                && self.argv.len() <= 128
                && !self.argv[0].is_empty()
                && self.argv.iter().all(|s| !s.contains('\0'))
                && self.argv.iter().map(String::len).sum::<usize>() <= 16384,
            "argv must have 1–128 entries, at most 16 KiB, without NUL"
        );
        ensure!(
            self.env.len() <= 64
                && self
                    .env
                    .iter()
                    .all(|(k, v)| !k.is_empty() && !k.contains(['=', '\0']) && !v.contains('\0'))
                && self
                    .env
                    .iter()
                    .map(|(k, v)| k.len() + v.len())
                    .sum::<usize>()
                    <= 16384,
            "env must contain at most 64 valid entries / 16 KiB"
        );
        ensure!(
            (100..=256000).contains(&self.resources.cpu_millis)
                && (64..=1_048_576).contains(&self.resources.memory_mi_b)
                && self.resources.swap_mi_b <= 1_048_576,
            "CPU must be 100–256000 millicores, memory 64–1048576 MiB, swap 0–1048576 MiB"
        );
        let cpu = self.resources.cpu();
        ensure!(
            (cpu.min..=256000).contains(&cpu.max),
            "cpuMillisMax must be at least cpuMillisMin ({}) and at most 256000 millicores",
            cpu.min
        );
        ensure!(
            (1..=604800).contains(&self.timeout_seconds),
            "timeoutSeconds must be 1–604800"
        );
        ensure!(
            self.inputs.len() <= 128
                && self
                    .inputs
                    .iter()
                    .all(|p| !p.is_empty() && p.len() <= 4096 && !p.contains('\0')),
            "At most 128 explicit small input paths are supported"
        );
        ensure!(
            self.guard_paths.len() <= 128
                && self.guard_paths.iter().all(|p| relative_path(p) && !p.chars().any(char::is_control))
                && self.guard_paths.iter().collect::<std::collections::BTreeSet<_>>().len() == self.guard_paths.len(),
            "guardPaths are at most 128 distinct paths relative to cwd, never through .. and without control characters"
        );
        ensure!(
            self.guard_paths.is_empty() || self.guard_git,
            "guardPaths narrows guardGit to those paths: set guardGit to true, or omit guardPaths"
        );
        ensure!(self.outputs.len() <= 20 && self.outputs.iter().all(|p| !p.is_empty() && p.len() <= 4096 && !p.contains('\0') && !std::path::Path::new(p).is_absolute() && !std::path::Path::new(p).components().any(|c|matches!(c,std::path::Component::ParentDir))),"At most 20 output paths relative to cwd are supported; parent traversal is not allowed");
        ensure!(
            self.artifacts.len() <= 20
                && self.artifacts.iter().all(|a| relative_path(&a.path)
                    && a.min_bytes.is_none_or(|n| n <= 1 << 40))
                && self
                    .artifacts
                    .iter()
                    .map(|a| &a.path)
                    .collect::<std::collections::BTreeSet<_>>()
                    .len()
                    == self.artifacts.len(),
            "At most 20 distinct artifact paths relative to cwd are supported; parent traversal is not allowed"
        );
        if let Some(gpu) = &self.gpu {
            gpu.validate()?;
        }
        Ok(())
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct List {
    agent_id: Option<String>,
    task_id: Option<String>,
    before: Option<i64>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Reference {
    job_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LowerMemory {
    job_id: String,
    memory_mi_b: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Log {
    job_id: String,
    offset: Option<u64>,
    /// The last lines only (YN-194), 1–1000.
    tail: Option<usize>,
    /// Only the lines that contain this text (YN-194), 1–200 characters.
    grep: Option<String>,
}

/// At most this many lines, and bytes of them, in one filtered read; each
/// line at most this many characters.
const LOG_LINES: usize = 200;
const LOG_BYTES: usize = 32768;
const LOG_LINE_CHARS: usize = 500;
/// How much of a failed Job's newest output job_list reads for its lastLine.
const LAST_LINE_BYTES: u64 = 8192;

/// The lines of `bytes` (output starting at byte `start`) that contain
/// `grep`, or all of them, then the last `tail` of those: each with the byte
/// offset it starts at, bounded in lines and bytes from the newest back. The
/// first line read is marked mayBeCut when earlier output exists (`start` >
/// 0): it may be the end of a line that started before.
fn log_lines(bytes: &[u8], start: u64, grep: Option<&str>, tail: Option<usize>) -> Value {
    let mut lines = Vec::new();
    let mut at = 0usize;
    for line in bytes.split(|b| *b == b'\n') {
        let offset = start + at as u64;
        at += line.len() + 1;
        let text = String::from_utf8_lossy(line);
        let text = text.trim_end_matches('\r');
        if grep.is_some_and(|needle| !text.contains(needle)) || (grep.is_none() && text.is_empty() && at > bytes.len()) {
            continue;
        }
        lines.push((offset, text.to_owned(), offset == start && start > 0));
    }
    let matched = lines.len();
    let wanted = tail.unwrap_or(LOG_LINES).min(LOG_LINES);
    let mut shown = Vec::new();
    let mut size = 0;
    for (offset, text, cut) in lines.into_iter().rev().take(wanted) {
        let end = text.char_indices().nth(LOG_LINE_CHARS).map_or(text.len(), |(i, _)| i);
        let text = if end < text.len() { format!("{}…", &text[..end]) } else { text };
        size += text.len() + 1;
        if size > LOG_BYTES {
            break;
        }
        let mut line = json!({"offset": offset, "text": text});
        if cut {
            line["mayBeCut"] = json!(true);
        }
        shown.push(line);
    }
    shown.reverse();
    json!({"lines": shown, "linesMatched": matched, "more": matched > shown.len()})
}
/// Another machine's newest page, as its helper gave it: where it starts and
/// ends in the ring, its text as bytes, and whether offsets counted on that
/// text are the ring's. The helper decoded the page lossily, so a replaced
/// sequence (invalid UTF-8, or a character cut at the page's start or end)
/// shifts every offset after it.
fn remote_page(page: &Value) -> (u64, u64, Vec<u8>, bool) {
    let text = page["text"].as_str().unwrap_or_default();
    let from = page["offset"].as_u64().unwrap_or(0);
    let to = page["nextOffset"].as_u64().unwrap_or(from + text.len() as u64);
    (from, to, text.as_bytes().to_vec(), !text.contains('\u{FFFD}'))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GpuAdmission {
    uuid: String,
    open: bool,
    reason: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RunReference {
    run_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TaskReference {
    task_id: String,
}
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RunList {
    awaiting_analysis: Option<bool>,
    agent_id: Option<String>,
    task_id: Option<String>,
    experiment: Option<String>,
    before: Option<i64>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RunRetry {
    request_id: String,
    run_id: String,
    stage: String,
}

pub(crate) fn router() -> Router<Arc<Workspace>> {
    Router::new()
        .route("/api/jobs", get(list).post(submit))
        .route("/api/jobs/budget", get(budget).post(set_budget))
        .route("/api/jobs/disk", post(set_disk_reserve))
        .route("/api/jobs/windows", post(set_windows_jobs))
        .route("/api/jobs/machine-env", get(machine_envs).post(set_machine_env))
        .route("/api/jobs/live", get(live))
        .route("/api/jobs/suggestion", get(suggestion_for))
        .route("/api/jobs/gpus", get(gpus))
        .route("/api/jobs/gpus/{uuid}/admission", post(gpu_admission))
        .route("/api/jobs/gpus/{uuid}/settings", post(gpu_settings))
        .route("/api/jobs/runs", get(list_runs).post(submit_run))
        .route("/api/jobs/runs/{id}", get(run_report))
        .route("/api/jobs/runs/{id}/provenance", get(run_provenance))
        .route("/api/jobs/runs/{id}/cancel", post(cancel_run))
        .route("/api/jobs/runs/{id}/retry", post(retry_run))
        .route("/api/jobs/runs/{id}/decide", post(decide_run))
        .route("/api/jobs/{id}", get(report))
        .route("/api/jobs/{id}/cancel", post(cancel))
        .route("/api/jobs/{id}/pause", post(pause_job))
        .route("/api/jobs/{id}/resume", post(resume_job))
        .route("/api/jobs/{id}/memory", post(lower_memory))
        .route("/api/jobs/{id}/checkpoint", post(checkpoint_stop))
        .route("/api/jobs/{id}/resume-checkpoint", post(checkpoint_resume))
        .route("/api/jobs/gpus/{uuid}/pause", post(pause_gpu))
        .route("/api/jobs/gpus/{uuid}/resume", post(resume_gpu))
        .route("/api/jobs/{id}/provenance", get(job_provenance))
        .route("/api/jobs/{id}/logs", get(logs))
        .route("/api/jobs/{id}/outputs/{index}", get(output))
        .route("/api/jobs/{id}/artifacts/{index}", get(artifact))
}
async fn list(
    AppState(ws): AppState<Arc<Workspace>>,
    Query(input): Query<List>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        call(
            ws,
            None,
            "job_list".into(),
            json!({"agentId":input.agent_id,"taskId":input.task_id,"before":input.before}),
        )
        .await?,
    ))
}
/// The submit form's question: what would this task's earlier runs of the
/// same name or command suggest? argv is a JSON array of strings.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SuggestionFor {
    task_id: String,
    name: String,
    argv: Option<String>,
}
async fn suggestion_for(
    AppState(ws): AppState<Arc<Workspace>>,
    Query(input): Query<SuggestionFor>,
) -> Result<Json<Value>, ApiError> {
    let argv: Vec<String> = match input.argv.as_deref() {
        Some(raw) => serde_json::from_str(raw).context("invalid_input: argv must be a JSON array of strings")?,
        None => Vec::new(),
    };
    Ok(Json(
        call(ws, None, "job_suggestion".into(), json!({"taskId":input.task_id,"name":input.name,"argv":argv})).await?,
    ))
}
async fn submit(
    AppState(ws): AppState<Arc<Workspace>>,
    Json(input): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(call(ws, None, "job_submit".into(), input).await?))
}
async fn report(
    AppState(ws): AppState<Arc<Workspace>>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        call(ws, None, "job_get".into(), json!({"jobId":id})).await?,
    ))
}
async fn cancel(
    AppState(ws): AppState<Arc<Workspace>>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        call(ws, None, "job_cancel".into(), json!({"jobId":id})).await?,
    ))
}
async fn pause_job(
    AppState(ws): AppState<Arc<Workspace>>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        call(ws, None, "job_pause".into(), json!({"jobId":id})).await?,
    ))
}
async fn pause_gpu(
    AppState(ws): AppState<Arc<Workspace>>,
    Path(uuid): Path<String>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        call(ws, None, "job_gpu_pause".into(), json!({"uuid":uuid})).await?,
    ))
}
async fn resume_gpu(
    AppState(ws): AppState<Arc<Workspace>>,
    Path(uuid): Path<String>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        call(ws, None, "job_gpu_resume".into(), json!({"uuid":uuid})).await?,
    ))
}
async fn resume_job(
    AppState(ws): AppState<Arc<Workspace>>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        call(ws, None, "job_resume".into(), json!({"jobId":id})).await?,
    ))
}
/// The user lowers a running Job's memory limit (T-38 B).
async fn lower_memory(
    AppState(ws): AppState<Arc<Workspace>>,
    Path(id): Path<String>,
    Json(input): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        call(ws, None, "job_lower_memory".into(), json!({"jobId":id,"memoryMiB":input["memoryMiB"]})).await?,
    ))
}
async fn checkpoint_stop(
    AppState(ws): AppState<Arc<Workspace>>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        call(ws, None, "job_checkpoint_stop".into(), json!({"jobId":id})).await?,
    ))
}
async fn checkpoint_resume(
    AppState(ws): AppState<Arc<Workspace>>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        call(ws, None, "job_checkpoint_resume".into(), json!({"jobId":id})).await?,
    ))
}
#[derive(Deserialize)]
struct LogQuery {
    offset: Option<u64>,
}
async fn logs(
    AppState(ws): AppState<Arc<Workspace>>,
    Path(id): Path<String>,
    Query(q): Query<LogQuery>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        call(
            ws,
            None,
            "job_logs".into(),
            json!({"jobId":id,"offset":q.offset}),
        )
        .await?,
    ))
}
async fn list_runs(
    AppState(ws): AppState<Arc<Workspace>>,
    Query(input): Query<RunList>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        call(
            ws,
            None,
            "job_run_list".into(),
            json!({"agentId":input.agent_id,"taskId":input.task_id,"experiment":input.experiment,"before":input.before,"awaitingAnalysis":input.awaiting_analysis}),
        )
        .await?,
    ))
}
async fn submit_run(
    AppState(ws): AppState<Arc<Workspace>>,
    Json(input): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(call(ws, None, "job_run_submit".into(), input).await?))
}
async fn run_report(
    AppState(ws): AppState<Arc<Workspace>>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        call(ws, None, "job_run_get".into(), json!({"runId":id})).await?,
    ))
}
async fn run_provenance(
    AppState(ws): AppState<Arc<Workspace>>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        call(ws, None, "job_provenance".into(), json!({"runId":id})).await?,
    ))
}
async fn job_provenance(
    AppState(ws): AppState<Arc<Workspace>>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        call(ws, None, "job_provenance".into(), json!({"jobId":id})).await?,
    ))
}
async fn cancel_run(
    AppState(ws): AppState<Arc<Workspace>>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        call(ws, None, "job_run_cancel".into(), json!({"runId":id})).await?,
    ))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RetryBody {
    request_id: String,
    stage: String,
}
async fn retry_run(
    AppState(ws): AppState<Arc<Workspace>>,
    Path(id): Path<String>,
    Json(input): Json<RetryBody>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        call(
            ws,
            None,
            "job_run_retry".into(),
            json!({"requestId":input.request_id,"runId":id,"stage":input.stage}),
        )
        .await?,
    ))
}
async fn decide_run(
    AppState(ws): AppState<Arc<Workspace>>,
    Path(id): Path<String>,
    Json(mut input): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    if !input.is_object() {
        return Err(anyhow::anyhow!("Expected an analysis decision object").into());
    }
    input["runId"] = json!(id);
    Ok(Json(call(ws, None, "job_run_decide".into(), input).await?))
}
async fn gpus(AppState(ws): AppState<Arc<Workspace>>) -> Result<Json<Value>, ApiError> {
    Ok(Json(call(ws, None, "job_gpus".into(), json!({})).await?))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AdmissionBody {
    open: bool,
    reason: Option<String>,
}
async fn gpu_admission(
    AppState(ws): AppState<Arc<Workspace>>,
    Path(uuid): Path<String>,
    Json(input): Json<AdmissionBody>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        call(ws, None, "job_gpu_admission".into(), json!({"uuid":uuid,"open":input.open,"reason":input.reason})).await?,
    ))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GpuSettings {
    sharing: Option<bool>,
    headroom_mi_b: Option<u64>,
}
/// The user's own choices for a device: sharing among managed jobs and the
/// memory kept free. Not an Agent tool.
async fn gpu_settings(
    AppState(ws): AppState<Arc<Workspace>>,
    Path(uuid): Path<String>,
    Json(input): Json<GpuSettings>,
) -> Result<Json<Value>, ApiError> {
    let _permit = ws.admission.enter_completion()?;
    let value = ws
        .stored(move |s| s.set_gpu_sharing(&uuid, input.sharing, input.headroom_mi_b))
        .await?;
    ws.jobs.wake.notify_one();
    changed(&ws);
    Ok(Json(value))
}
/// Unfinished jobs per Agent, for the Agent list.
async fn live(AppState(ws): AppState<Arc<Workspace>>) -> Result<Json<Value>, ApiError> {
    Ok(Json(call(ws, None, "job_live".into(), json!({})).await?))
}
async fn budget(AppState(ws): AppState<Arc<Workspace>>) -> Result<Json<Value>, ApiError> {
    Ok(Json(call(ws, None, "job_budget".into(), json!({})).await?))
}
async fn output(
    AppState(ws): AppState<Arc<Workspace>>,
    Path((id, index)): Path<(String, usize)>,
    request: axum::extract::Request,
) -> Result<axum::response::Response, ApiError> {
    let job = ws.stored(move |s| s.job(&id)).await?;
    if let Some(response) = remote_download(&ws, &job, false, index).await? {
        return Ok(response);
    }
    let path = host::output_path(&job, index).await?;
    Ok(attachment(path, request).await)
}
/// A verified artifact of one attempt, served only while the file on disk is
/// still the one that attempt produced: a later overwrite is not its result.
async fn artifact(
    AppState(ws): AppState<Arc<Workspace>>,
    Path((id, index)): Path<(String, usize)>,
    request: axum::extract::Request,
) -> Result<axum::response::Response, ApiError> {
    let job = ws.stored(move |s| s.job(&id)).await?;
    if let Some(response) = remote_download(&ws, &job, true, index).await? {
        return Ok(response);
    }
    let path = host::artifact_path(&ws.data_dir, &job, index).await?;
    Ok(attachment(path, request).await)
}
/// A remote Job's artifact or output (YN-83 S2): on an SSH machine or This
/// Mac, streamed from there by its own helper when it is downloaded and
/// copied nowhere (remote::fetch); on Windows refused, as its files stay
/// there. None for a Job of this host.
async fn remote_download(ws: &Arc<Workspace>, job: &Value, artifact: bool, index: usize)
    -> Result<Option<axum::response::Response>, ApiError> {
    match job["executor"]["kind"].as_str() {
        None | Some("local") => Ok(None),
        Some(remote::WINDOWS) => Err(anyhow::anyhow!(remote::WINDOWS_DOWNLOAD).into()),
        Some(_) => {
            let programs = remote::Programs { ssh: remote::SSH, windows: None, mux: None, mac: remote::MAC_TOOLS };
            Ok(Some(download_response(remote::fetch(ws, job, artifact, index, &programs).await)))
        }
    }
}
/// Why an SSH machine takes no GPU Job (YN-83 S2 PR6): a macOS one (its
/// platform as last seen), or one machine-live names the same as this
/// Core's own host or as another registered machine while its session is
/// online. None of these is admitted a second time under another name.
/// A Job on a registered machine (an SSH machine, Windows on this PC or
/// This Mac), created as job_submit creates one: its inputs frozen there, the
/// machine read in the Job's own insert transaction. A resume from a
/// checkpoint on an SSH machine is created the same way (checkpoint.rs).
pub(super) async fn create_remote(ws: &Arc<Workspace>, actor: Option<String>, input: Submit) -> Result<Value> {
    let windows = input.machine_id.as_deref() == Some(remote::WINDOWS);
    let mac = input.machine_id.as_deref() == Some(remote::MAC);
    // A GPU Job on an SSH machine (YN-83 S2 PR6): not on a Mac, and
    // not on a machine that is the same as another record or as this
    // Core's own host, so one card is never admitted twice.
    if let (Some(id), Some(_)) = (input.machine_id.clone().filter(|_| !windows && !mac), &input.gpu) {
        gpu_machine_refusal(ws, &id).await?;
    }
    if let (Some(id), Some(_)) = (input.machine_id.clone().filter(|_| !windows && !mac), &input.checkpoint) {
        checkpoint_machine_refusal(ws, &id).await?;
    }
    if windows || mac {
        // Windows on this PC and This Mac hold this host's
        // budget: make sure there is one, as a first local job would.
        let host = host::machine_info().await?;
        ws.stored(move |s| s.init_job_budget(&host["suggestedBudget"])).await?;
    }
    // Inputs are files on that machine, frozen there now; nothing of
    // this host is read for them (on Windows, nothing through /mnt).
    let machine_id = input.machine_id.clone().unwrap_or_default();
    let helper = if windows { remote::windows_helper() } else { None };
    let programs = remote::Programs { ssh: remote::SSH, windows: helper.as_ref(), mux: Some(ssh_mux::shared()), mac: remote::MAC_TOOLS };
    // With guardGit (SSH machines and This Mac), its Git work tree there too.
    let none: &[String] = &[];
    let git = (input.guard_git && !windows).then_some((input.guard_paths.as_slice(), none));
    let snapshot = remote::remote_snapshot_with(ws, &programs, &machine_id, &input.cwd, &input.inputs, git).await?;
    let author = actor;
    let capabilities = if windows {
        remote::windows_capabilities()
    } else if mac {
        remote::mac_capabilities()
    } else {
        // As the machine last answered; corrected at its hello (T-186).
        let id = machine_id.clone();
        remote::capabilities_for(ws.stored(move |s| s.machine_platform(&id)).await?.as_deref())
    };
    // The machine is read in the Job's own insert transaction.
    let job = ws
        .stored(move |s| {
            // Until it ends, a Core before data roots would start it in its own
            // folder, without this Core's limits (older_cores.rs). None
            // ran on macOS (YN-108 2.2), so none is kept out for This Mac.
            let _kept_out = if mac {
                None
            } else {
                Some(s.keep_older_cores_out(if windows { "a Job is queued for Windows" } else { "a Job is queued for a remote machine" })?)
            };
            s.create_job(author.as_deref(), input, snapshot, Value::Null, capabilities)
        })
        .await?;
    changed(ws);
    ws.jobs.remote_wake.notify_one();
    Ok(job)
}

/// A checkpoint on an SSH machine (YN-280): not on one that named macOS,
/// whose helper has no stop at a checkpoint in this version.
async fn checkpoint_machine_refusal(ws: &Arc<Workspace>, id: &str) -> Result<()> {
    let key = id.to_owned();
    let machine = ws.stored(move |s| s.machine(&key)).await?;
    let key = id.to_owned();
    if ws.stored(move |s| s.machine_platform(&key)).await?.as_deref() == Some("Darwin") {
        bail!("Stop at a checkpoint is not available on {}, a Mac, in this version; omit checkpoint", machine.name);
    }
    Ok(())
}

async fn gpu_machine_refusal(ws: &Arc<Workspace>, id: &str) -> Result<()> {
    let key = id.to_owned();
    let machine = ws.stored(move |s| s.machine(&key)).await?;
    let key = id.to_owned();
    if ws.stored(move |s| s.machine_platform(&key)).await?.as_deref() == Some("Darwin") {
        bail!("GPU admission is not available on {}: it runs macOS, which has no NVIDIA GPU; omit gpu", machine.name);
    }
    let same = crate::remote_service::same_as(ws, id);
    let other = match same.as_deref() {
        Some(other) if other != "local" => {
            let key = other.to_owned();
            ws.stored(move |s| s.machine(&key)).await.ok().map(|m| m.name)
        }
        _ => None,
    };
    match same_machine_refusal(&machine.name, same.as_deref(), other.as_deref()) {
        Some(refusal) => bail!("{refusal}"),
        None => Ok(()),
    }
}

/// The refusal of a GPU Job for a machine machine-live names the same as
/// `same` (`local`: this Core's host; else another machine, `other` its name).
fn same_machine_refusal(name: &str, same: Option<&str>, other: Option<&str>) -> Option<String> {
    Some(match same? {
        "local" => format!("{name} is this Core's own host (machine-live: sameAs local), whose GPUs this Core admits itself: submit the GPU Job without machineId"),
        id => format!("{name} is the same machine as {} (machine-live: sameAs {id}): submit the GPU Job with machineId {id}", other.unwrap_or(id)),
    })
}

/// The whole file with its length, never a range (200), or why not: 404 for
/// no such file of the attempt, 409 for a refusal before any byte, 503 while
/// that machine serves another download.
pub(super) fn download_response(fetched: std::result::Result<remote::Download, remote::FetchRefusal>) -> axum::response::Response {
    use axum::http::{header, StatusCode};
    use axum::response::IntoResponse;
    let (status, why) = match fetched {
        Ok(download) => {
            return axum::response::Response::builder()
                .header(header::CONTENT_LENGTH, download.bytes)
                .header(header::CONTENT_TYPE, "application/octet-stream")
                .header(header::CONTENT_DISPOSITION, "attachment")
                .body(download.body)
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
        }
        Err(remote::FetchRefusal::Missing(why)) => (StatusCode::NOT_FOUND, why),
        Err(remote::FetchRefusal::Refused(why)) => (StatusCode::CONFLICT, why),
        Err(remote::FetchRefusal::Busy(why)) => (StatusCode::SERVICE_UNAVAILABLE, why),
    };
    (status, Json(json!({"error": why}))).into_response()
}
async fn attachment(path: std::path::PathBuf, request: axum::extract::Request) -> axum::response::Response {
    use axum::response::IntoResponse;
    use tower::ServiceExt;
    let mut response = tower_http::services::ServeFile::new(path)
        .oneshot(request)
        .await
        .unwrap()
        .into_response();
    response.headers_mut().insert(
        axum::http::header::CONTENT_DISPOSITION,
        axum::http::HeaderValue::from_static("attachment"),
    );
    response
}
async fn set_budget(
    AppState(ws): AppState<Arc<Workspace>>,
    Json(input): Json<BudgetSave>,
) -> Result<Json<Value>, ApiError> {
    let _permit = ws.admission.enter_work()?;
    let budget = Resources { cpu_millis: input.cpu_millis, memory_mi_b: input.memory_mi_b, swap_mi_b: input.swap_mi_b };
    validate_budget(&budget)?;
    host::budget_host(&ws.data_dir)?;
    let value = ws.stored(move |s| s.set_job_budget_with(budget, input.max_active)).await?;
    ws.start_jobs();
    ws.jobs.wake.notify_one();
    // This Mac's queued Jobs wait for this budget and its maxActive.
    ws.jobs.remote_wake.notify_one();
    changed(&ws);
    Ok(Json(value))
}

/// The most Windows attempts at once on this PC. Only a ceiling: they keep
/// sharing this host's budget. Lowering it stops nothing that holds a slot.
async fn set_windows_jobs(
    AppState(ws): AppState<Arc<Workspace>>,
    Json(input): Json<WindowsJobs>,
) -> Result<Json<Value>, ApiError> {
    let _permit = ws.admission.enter_work()?;
    let max_jobs = ws.stored(move |s| s.set_windows_max_jobs(input.max_jobs)).await?;
    ws.jobs.remote_wake.notify_one();
    changed(&ws);
    Ok(Json(json!({"maxJobs": max_jobs.map_or(remote::SLOTS, i64::from), "set": max_jobs.is_some(), "defaultMaxJobs": remote::SLOTS})))
}

/// Each machine's Job environment (YN-194): the user's, from Settings.
async fn machine_envs(AppState(ws): AppState<Arc<Workspace>>) -> Result<Json<Value>, ApiError> {
    Ok(Json(ws.stored(|s| s.machine_envs()).await?))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MachineEnv {
    machine: String,
    env: BTreeMap<String, String>,
}
/// Save one machine's Job environment, whole; an empty one clears it. Only
/// Jobs created from now on take it.
async fn set_machine_env(
    AppState(ws): AppState<Arc<Workspace>>,
    Json(input): Json<MachineEnv>,
) -> Result<Json<Value>, ApiError> {
    let saved = ws.stored(move |s| s.set_machine_env(&input.machine, &input.env)).await?;
    changed(&ws);
    Ok(Json(saved))
}

async fn set_disk_reserve(
    AppState(ws): AppState<Arc<Workspace>>,
    Json(input): Json<DiskReserve>,
) -> Result<Json<Value>, ApiError> {
    let _permit = ws.admission.enter_work()?;
    let reserve = ws.stored(move |s| s.set_job_disk_reserve(input.reserve_gi_b)).await?;
    ws.start_jobs();
    ws.jobs.wake.notify_one();
    changed(&ws);
    Ok(Json(json!({"reserveGiB":reserve})))
}

/// `YUZUNO_WINDOWS_JOBS_HELPER` and `YUZUNO_WINDOWS_JOBS_HELPER_SHA256` for
/// a managed release: its own verified copy of the Windows Jobs helper and
/// the digest from its signed manifest, or both empty when it has none.
pub fn release_windows_helper(release: &crate::updates::package::Bundle) -> (std::path::PathBuf, String) {
    remote::release_windows_helper(release)
}

/// Free space of Core's data folder and of every queued or running Job's
/// working directory, as the Jobs panel and job_budget show it.
async fn disk_view(ws: &Arc<Workspace>) -> Result<Value> {
    let configured = ws.stored(|s| s.job_disk_reserve()).await?;
    let cwds = ws.stored(|s| s.live_job_cwds()).await?;
    // Read together, so one hung mount costs one timeout, not one per path.
    let mut reads = vec![disk::sample(ws.data_dir.to_string_lossy().into_owned(), disk::DATA)];
    reads.extend(cwds.into_iter().map(|cwd| disk::sample(cwd, disk::WORKDIR)));
    let samples = futures_util::future::join_all(reads).await;
    Ok(disk::view(&samples, configured, &crate::model::now()))
}

/// What a saved budget may hold, whatever the host: all of this host's CPU,
/// RAM and swap, or more, is the user's to budget. The upper bounds only keep
/// the numbers far from overflow.
const BUDGET_MIN: Resources = Resources { cpu_millis: 200, memory_mi_b: 128, swap_mi_b: 0 };
const BUDGET_MAX: Resources = Resources { cpu_millis: 4_096_000, memory_mi_b: 67_108_864, swap_mi_b: 67_108_864 };
fn validate_budget(input: &Resources) -> Result<()> {
    ensure!(BUDGET_MIN.fits(input) && input.fits(&BUDGET_MAX),
        "Budget must be {}–{} mCPU, {}–{} MiB RAM and {}–{} MiB swap (including collectors)",
        BUDGET_MIN.cpu_millis, BUDGET_MAX.cpu_millis, BUDGET_MIN.memory_mi_b, BUDGET_MAX.memory_mi_b,
        BUDGET_MIN.swap_mi_b, BUDGET_MAX.swap_mi_b);
    Ok(())
}

/// Whether `program` names an executable file as a command's argv[0] is
/// found: a path (with a /) from `cwd`, else each directory of `path` in
/// turn. An empty entry of PATH (the current directory) is not looked in.
fn command_found(program: &str, cwd: &std::path::Path, path: &str) -> bool {
    #[cfg(unix)]
    fn executable(file: &std::path::Path) -> bool {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::metadata(file).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    fn executable(file: &std::path::Path) -> bool {
        file.is_file()
    }
    if program.contains('/') {
        return executable(&cwd.join(program));
    }
    path.split(':').filter(|dir| !dir.is_empty()).any(|dir| executable(&std::path::Path::new(dir).join(program)))
}

/// What a new Job on this host is told at submit when its command cannot be
/// found (YN-194): its argv[0] is no executable on its own PATH, so it would
/// most likely end at once with exit code 127. Only a notice: the Job is
/// queued as submitted. Not for another machine, whose files Core does not
/// see, nor for a Job whose env has no PATH.
fn command_notice(job: &Value) -> Option<String> {
    if !matches!(job["target"]["kind"].as_str(), Some("local" | "mac")) {
        return None;
    }
    let program = job["argv"][0].as_str()?;
    let path = job["env"]["PATH"].as_str()?;
    let cwd = std::path::Path::new(job["cwd"].as_str()?);
    (!command_found(program, cwd, path)).then(|| format!(
        "argv[0] {program} is not an executable file {} as Core sees it now, so the command will most likely end with exit code 127. \
         Give PATH in env, or have the user set this machine's Job environment in Settings → Machines. The Job is queued as submitted.",
        if program.contains('/') { format!("from cwd {}", cwd.display()) } else { format!("on its PATH ({path})") }
    ))
}
/// A receipt with the notice beside it, when there is one.
fn with_notice(mut answer: Value, notice: Option<String>) -> Value {
    if let Some(notice) = notice {
        answer["notice"] = json!(notice);
    }
    answer
}
/// A job_submit answer, new or replayed, with what its mail will be and
/// what to do meanwhile (YN-285, waits.rs). A Claude Agent's bridge has its
/// list of unfinished Jobs before the answer reaches the model, whose next
/// call may already wait for this Job (claude_job_waits.rs).
async fn when_done_job(ws: &Arc<Workspace>, mut answer: Value, actor: Option<&str>) -> Value {
    answer["whenDone"] = json!(waits::when_done_job(&answer, actor));
    if let Some(agent) = actor {
        ws.sync_claude_job_waits_of(agent).await;
    }
    answer
}
/// A job_run_submit answer, new or replayed, likewise.
async fn when_done_run(ws: &Arc<Workspace>, mut answer: Value, actor: Option<&str>) -> Value {
    answer["whenDone"] = json!(waits::when_done_run(&answer, actor));
    if let Some(agent) = actor {
        ws.sync_claude_job_waits_of(agent).await;
    }
    answer
}

/// A read-only executor reads only its own task's Jobs (YN-74 ④b, Lead mail
/// 10783): job_get and job_logs refuse it any other, before anything of
/// that Job is read. Anyone else reads as before.
async fn own_task_only(ws: &Arc<Workspace>, actor: Option<&str>, job: &Value) -> Result<()> {
    use rusqlite::OptionalExtension as _;
    let Some(agent) = actor.map(str::to_owned) else { return Ok(()) };
    let (task, id) = (job["taskId"].as_str().unwrap_or_default().to_owned(), job["id"].as_str().unwrap_or_default().to_owned());
    ws.stored(move |s| {
        // The level first, then the role: one read at a time (db.rs, without WAL).
        if s.permission_level(&agent)?.as_deref() != Some(crate::permission_levels::READ_ONLY) {
            return Ok(());
        }
        let db = s.db.read()?;
        let own: Option<Option<String>> = db
            .query_row("SELECT task_id FROM agent_roles WHERE agent_id=?1 AND kind='executor' AND archived_at IS NULL", [&agent], |r| r.get(0))
            .optional()?;
        ensure!(!task.is_empty() && own.flatten().as_deref() == Some(task.as_str()),
            "not_own_job: you run at the permission level Read only and read only your own task's Jobs; Job {id} is not of your task");
        Ok(())
    }).await
}

pub async fn call(
    ws: Arc<Workspace>,
    actor: Option<String>,
    operation: String,
    input: Value,
) -> Result<Value> {
    let identity = actor.clone();
    ws.stored(move |s| s.collaboration_call(identity.as_deref(), "projects_list", json!({})))
        .await?;
    let decision = if operation == "job_run_decide" {
        Some(serde_json::from_value::<runs::AnalysisDecision>(input.clone())?)
    } else { None };
    // Continuing a frozen DAG admits new work, including while update drain is active.
    // A resume from a checkpoint queues a new Job, as a submit does.
    let _permit = if matches!(operation.as_str(), "job_submit" | "job_run_submit" | "job_run_retry" | "job_checkpoint_resume")
        || decision.as_ref().is_some_and(|d| d.continues()) {
        ws.admission.enter_work()?
    } else {
        ws.admission.enter_completion()?
    };
    ws.start_jobs();
    match operation.as_str() {
        "job_submit" => {
            let mut input: Submit = serde_json::from_value(input)?;
            input.validate()?;
            input.default_env();
            // What earlier runs suggest, shown beside the answer (T-38 C).
            let query = suggestion::Query { task_id: input.task_id.clone(), name: input.name.clone(), argv: input.argv.clone() };
            let prior = input.clone();
            let author = actor.clone();
            if let Some(job) = ws
                .stored(move |s| s.previous_job(author.as_deref(), &prior))
                .await?
            {
                return Ok(when_done_job(&ws, suggestion::beside(&ws, job, query).await, actor.as_deref()).await);
            }
            // A retry above named its Job however its alias resolves now. A
            // new one runs where the alias resolves now, from the submitting
            // Agent's record, and keeps that machine (T-162). On a macOS Core
            // this host is This Mac, also when no machine is named.
            let mac_core = host::mac_core(&ws.data_dir);
            if input.alias() || mac_core && input.machine_id.is_none() {
                let author = actor.clone();
                input = ws.stored(move |s| s.resolve_machine(author.as_deref(), input, mac_core)).await?;
                input.validate()?;
            }
            if input.machine_id.is_some() {
                let job = create_remote(&ws, actor.clone(), input).await?;
                // This Mac is this host: its files are Core's to look at.
                let notice = command_notice(&job);
                return Ok(when_done_job(&ws, with_notice(suggestion::beside(&ws, job, query).await, notice), actor.as_deref()).await);
            }
            // On a host that cannot run local Jobs, writing the helper is
            // refused (host::local_host): after the retry and the alias above,
            // before anything is written, run or queued here.
            let helper = host::helper(&ws.data_dir).await?;
            let capability = host::invoke(&helper, "capabilities", None, None).await?;
            let machine = host::machine_info().await?;
            // Capture an explicit safe baseline instead of copying Core credentials.
            let snapshot = host::invoke(
                &helper,
                "snapshot",
                None,
                Some(serde_json::to_value(&input)?),
            )
            .await?;
            // Last before the insert, so that little is refused after a new
            // service was registered for it (service_jobs::prepare).
            if let Some(declared) = input.service.clone() {
                input.service_link = Some(
                    crate::service_jobs::prepare(&ws, actor.as_deref(), &input.task_id, &input.request_id, &declared).await?,
                );
            }
            let author = actor.clone();
            let job = ws
                .stored(move |s| {
                    s.create_job(author.as_deref(), input, snapshot, machine, capability)
                })
                .await?;
            changed(&ws);
            ws.jobs.wake.notify_one();
            let notice = command_notice(&job);
            Ok(when_done_job(&ws, with_notice(suggestion::beside(&ws, job, query).await, notice), actor.as_deref()).await)
        }
        "job_list" => {
            let agent = actor.clone();
            let mut page = ws.stored(move |s| s.list_jobs_for(agent.as_deref(), input)).await?;
            // An Agent's compact rows: a failed Job on this host says the last
            // line it printed (YN-194); another machine's would need its helper.
            if actor.is_some() && page["compact"] == true {
                for key in ["jobs", "liveJobs"] {
                    for row in page[key].as_array_mut().into_iter().flatten() {
                        if row["status"] == "failed" && row["machineId"].is_null() {
                            // Only the end of its output, never the whole ring.
                            let tail = host::newest(&ws.data_dir, &json!({"id": row["id"]}), LAST_LINE_BYTES).await;
                            if let Some(line) = tail.ok().and_then(|t| list::last_line(&String::from_utf8_lossy(&t))) {
                                row["lastLine"] = json!(line);
                            }
                        }
                    }
                }
            }
            Ok(page)
        }
        "job_get" => {
            let q: Reference = serde_json::from_value(input)?;
            // The whole ID, or a unique prefix of it (T-30).
            let mut job = ws.stored(move |s| s.job(&s.resolve_id(ids::Kind::Job, &q.job_id)?)).await?;
            own_task_only(&ws, actor.as_deref(), &job).await?;
            if actor.as_deref().is_some_and(|a| job["agentId"] != a) {
                job["env"] = json!({"redacted":"Another Agent's explicit environment is private"});
            }
            if job["executor"].is_null() {
                job["usage"] = host::usage(&ws.data_dir, &job).await.unwrap_or(Value::Null);
                // What a live attempt has reported so far; a finished one keeps it in its result.
                job["reports"] = host::reports(&ws.data_dir, &job).await.unwrap_or(Value::Null);
            }
            job["resourceSummary"] = resource_summary::attempt(&job);
            // What became of its mail (T-50): "delivery failed: <reason>"
            // when the wake-up did not simply go through.
            let notifications = job["notifications"].clone();
            job["mail"] = ws.stored(move |s| s.mail_notifications(&notifications)).await?;
            Ok(job)
        }
        "job_cancel" => {
            let q: Reference = serde_json::from_value(input)?;
            let id = q.job_id;
            let job = ws
                .stored(move |s| s.request_job_cancel(actor.as_deref(), &s.resolve_id(ids::Kind::Job, &id)?))
                .await?;
            changed(&ws);
            ws.jobs.wake.notify_one();
            ws.jobs.remote_wake.notify_one();
            Ok(job)
        }
        "job_lower_memory" => {
            let q: LowerMemory = serde_json::from_value(input)?;
            limit::lower(&ws, actor, q.job_id, q.memory_mi_b).await
        }
        "job_pause" | "job_resume" => {
            let q: Reference = serde_json::from_value(input)?;
            pause::control(&ws, actor, q.job_id, operation == "job_resume").await
        }
        "job_checkpoint_stop" => {
            let q: Reference = serde_json::from_value(input)?;
            checkpoint::stop(&ws, actor, q.job_id).await
        }
        "job_checkpoint_resume" => {
            let q: Reference = serde_json::from_value(input)?;
            checkpoint::resume(&ws, actor, q.job_id).await
        }
        "job_gpu_pause" | "job_gpu_resume" => {
            let uuid = input["uuid"].as_str().context("uuid is required")?.to_owned();
            let value = pause::device(&ws, actor, uuid, operation == "job_gpu_resume").await?;
            ws.jobs.wake.notify_one();
            Ok(value)
        }
        "job_logs" => {
            let q: Log = serde_json::from_value(input)?;
            let filtered = q.tail.is_some() || q.grep.is_some();
            ensure!(!filtered || q.offset.is_none(), "tail and grep read the newest output; omit offset with them");
            ensure!(q.tail.is_none_or(|n| (1..=1000).contains(&n)), "tail must be 1–1000 lines");
            ensure!(q.grep.as_deref().is_none_or(|g| !g.is_empty() && g.chars().count() <= 200), "grep must contain 1–200 characters");
            let id = q.job_id;
            let job = ws.stored(move |s| s.job(&s.resolve_id(ids::Kind::Job, &id)?)).await?;
            own_task_only(&ws, actor.as_deref(), &job).await?;
            if !filtered {
                if job["executor"].is_object() {
                    return remote::logs(&ws, &job, q.offset).await;
                }
                return host::logs(&ws.data_dir, &job, q.offset).await;
            }
            // This host's whole ring; another machine's newest page, as its
            // helper gives it (YN-194).
            let (oldest, total, from, to, bytes, exact) = if job["executor"].is_object() {
                let page = remote::logs(&ws, &job, None).await?;
                let (from, to, bytes, exact) = remote_page(&page);
                (page["oldestOffset"].as_u64().unwrap_or(0), page["totalBytes"].as_u64().unwrap_or(0), from, to, bytes, exact)
            } else {
                // The raw bytes: offsets are the ring's.
                let (oldest, total, bytes) = host::retained(&ws.data_dir, &job).await?;
                (oldest, total, oldest, oldest + bytes.len() as u64, bytes, true)
            };
            let mut answer = log_lines(&bytes, from, q.grep.as_deref(), q.tail);
            answer["jobId"] = job["id"].clone();
            answer["oldestOffset"] = json!(oldest);
            answer["totalBytes"] = json!(total);
            answer["truncated"] = json!(oldest > 0);
            answer["searched"] = json!({"fromOffset": from, "toOffset": to, "offsetsExact": exact});
            Ok(answer)
        }
        "job_provenance" => {
            let scope = serde_json::from_value::<provenance::Request>(input)?.scope()?;
            // The records as they read now: each with its task's key now (T-56).
            let (run, jobs) = ws.stored(move |s| {
                let (mut run, mut jobs) = s.provenance_records(&scope)?;
                let db = s.db.read()?;
                run.iter_mut().for_each(|run| crate::task_keys::refresh(&db, run));
                jobs.iter_mut().for_each(|job| crate::task_keys::refresh(&db, job));
                Ok((run, jobs))
            }).await?;
            let mut extents = Vec::with_capacity(jobs.len());
            for job in &jobs {
                extents.push(if job["executor"].is_null() {
                    host::log_extent(&ws.data_dir, job).await.map_err(|e| e.to_string())
                } else {
                    Ok(Value::Null)
                });
            }
            Ok(provenance::export(run.as_ref(), &jobs, &extents, provenance::Known::host(&ws.data_dir, std::env::var("HOME").ok())))
        }
        "job_live" => ws.stored(|s| s.live_job_counts()).await,
        "job_suggestion" => {
            // Read before submitting (YN-6 S2): by an Agent, another Agent's
            // Jobs in it by their numbers and IDs only.
            let query: suggestion::Query = serde_json::from_value(input)?;
            let suggestion = ws.stored(move |s| s.resource_suggestion_for(&query, actor.as_deref())).await?;
            Ok(json!({"suggestion": suggestion}))
        }
        "job_run_submit" => {
            let mut input: runs::RunSubmit = serde_json::from_value(input)?;
            for stage in &mut input.stages {
                stage
                    .env
                    .entry("PATH".into())
                    .or_insert_with(|| machine_env::DEFAULT_PATH.into());
                stage.env.entry("LANG".into()).or_insert_with(|| machine_env::DEFAULT_LANG.into());
            }
            input.validate()?;
            // The runs it waits for by whole ID, so a repeat naming them by
            // a prefix is the same submission (YN-30).
            let input = ws.stored(move |s| s.resolve_after_runs(input)).await?;
            let queries: Vec<_> = input
                .stages
                .iter()
                .map(|stage| {
                    let submit = input.submit(stage);
                    (stage.key().to_owned(), suggestion::Query { task_id: submit.task_id, name: submit.name, argv: submit.argv })
                })
                .collect();
            let prior = input.clone();
            let author = actor.clone();
            if let Some(run) = ws
                .stored(move |s| s.previous_run(author.as_deref(), &prior))
                .await?
            {
                return Ok(when_done_run(&ws, suggestion::beside_run(&ws, run, queries).await, actor.as_deref()).await);
            }
            // A stage's machine as named, resolved now from the submitting
            // Agent's record as a Job's is (T-162), then checked again; a
            // retry above was matched as sent (YN-83 S2).
            let input = {
                let author = actor.clone();
                ws.stored(move |s| s.resolve_stage_machines(author.as_deref(), input)).await?
            };
            input.validate()?;
            // A GPU stage on an SSH machine (YN-280), checked as a GPU Job's
            // machine is: not a Mac, nor the same as another record or as
            // this Core's own host, so one card is never admitted twice.
            for stage in &input.stages {
                let submit = input.submit(stage);
                if let (Some(id), Some(_)) = (submit.machine_id.as_deref().filter(|m| !matches!(*m, remote::WINDOWS | remote::MAC)), &submit.gpu) {
                    gpu_machine_refusal(&ws, id).await.map_err(|error| anyhow::anyhow!("Stage {}: {error:#}", stage.key()))?;
                }
                if let (Some(id), Some(_)) = (submit.machine_id.as_deref().filter(|m| !matches!(*m, remote::WINDOWS | remote::MAC)), &submit.checkpoint) {
                    checkpoint_machine_refusal(&ws, id).await.map_err(|error| anyhow::anyhow!("Stage {}: {error:#}", stage.key()))?;
                }
            }
            let remote_stages = input.stages.iter().any(|stage| input.submit(stage).machine_id.is_some());
            let programs = remote::Programs { ssh: remote::SSH, windows: None, mux: Some(ssh_mux::shared()), mac: remote::MAC_TOOLS };
            let helper = host::helper(&ws.data_dir).await?;
            let capability = host::invoke(&helper, "capabilities", None, None).await?;
            let machine = host::machine_info().await?;
            // What the runs it waits for declare: its root stages' guards
            // leave those files out, as a stage's leaves out what its
            // upstream stages declare, and every later stage inherits that
            // through `produced` (YN-30).
            let after_paths = {
                let named = input.clone();
                ws.stored(move |s| s.after_run_artifacts(&named)).await?
            };
            let mut prepared = Vec::new();
            let mut reused = std::collections::HashMap::new();
            // Artifacts each stage and its ancestors declare, by stage.
            let mut produced: std::collections::HashMap<String, std::collections::BTreeSet<String>> =
                std::collections::HashMap::new();
            for stage in &input.stages {
                let mut submit = input.submit(stage);
                // Its machine's Job environment, merged now (YN-194): the
                // stage's identity, and whether an earlier attempt can be
                // reused, are of the env it will run with.
                let machine_key = machine_env::key_of(submit.machine_id.as_deref()).to_owned();
                let from = ws.stored(move |s| s.machine_env(&machine_key)).await?;
                machine_env::apply(&mut submit, &from).map_err(|error| anyhow::anyhow!("Stage {}: {error:#}", stage.key()))?;
                let key = stage.key().to_owned();
                let mut exclude = std::collections::BTreeSet::new();
                for need in stage.needs() {
                    exclude.extend(produced.get(need).into_iter().flatten().cloned());
                }
                if stage.needs().is_empty() {
                    exclude.extend(after_paths.iter().cloned());
                }
                // Each stage freezes its own inputs now, as a submitted job does,
                // except the artifacts its earlier stages will write. A stage on
                // a machine freezes them there, through its helper (YN-83 S2).
                let (snapshot, remote_capability) = match submit.machine_id.as_deref() {
                    Some(machine_id) => {
                        let excluded: Vec<String> = exclude.iter().cloned().collect();
                        let git = submit.guard_git.then_some((submit.guard_paths.as_slice(), excluded.as_slice()));
                        let snapshot = remote::remote_snapshot_with(&ws, &programs, machine_id, &submit.cwd, &submit.inputs, git)
                            .await
                            .map_err(|error| anyhow::anyhow!("Stage {key}: {error:#}"))?;
                        let id = machine_id.to_owned();
                        let platform = ws.stored(move |s| s.machine_platform(&id)).await?;
                        (snapshot, Some(remote::capabilities_for(platform.as_deref())))
                    }
                    None => {
                        let mut request = serde_json::to_value(&submit)?;
                        if !exclude.is_empty() {
                            request["guardExclude"] = json!(exclude);
                        }
                        let snapshot = host::invoke(&helper, "snapshot", None, Some(request))
                            .await
                            .map_err(|error| anyhow::anyhow!("Stage {key}: {error:#}"))?;
                        (snapshot, None)
                    }
                };
                let mut own = exclude.clone();
                own.extend(submit.artifacts.iter().map(|a| {
                    format!("{}/{}", submit.cwd.trim_end_matches('/'), a.path)
                }));
                produced.insert(key.clone(), own);
                let identity = runs::spec_identity(&submit, &snapshot, stage.needs());
                let reuse = if stage.reuses() {
                    let checked = runs::check_reuse(&ws, &helper, &machine, &programs, stage, &submit, &identity, &reused).await?;
                    reused.insert(key, checked.clone());
                    Some(checked)
                } else {
                    None
                };
                prepared.push(runs::Prepared {
                    submit,
                    snapshot,
                    identity,
                    reuse,
                    guard_exclude: exclude.into_iter().collect(),
                    remote_capability,
                });
            }
            let author = actor.clone();
            let run = ws
                .stored(move |s| {
                    // Until its remote stages end, a Core before data roots
                    // would start them without this Core's rules (older_cores.rs).
                    let _kept_out = remote_stages.then(|| s.keep_older_cores_out("a Job is queued for a remote machine")).transpose()?;
                    s.create_run(author.as_deref(), input, prepared, machine, capability)
                })
                .await?;
            changed(&ws);
            ws.jobs.wake.notify_one();
            ws.jobs.remote_wake.notify_one();
            // Each new stage whose command cannot be found is told so beside
            // it (YN-194), as a Job's receipt is.
            let firsts: Vec<(String, String)> = run["stages"].as_array().into_iter().flatten()
                .filter_map(|stage| Some((stage["key"].as_str()?.to_owned(), stage["attempts"][0]["id"].as_str()?.to_owned())))
                .collect();
            let notices = ws.stored(move |s| {
                firsts.iter().map(|(key, id)| Ok((key.clone(), command_notice(&s.job(id)?)))).collect::<Result<Vec<_>>>()
            }).await?;
            let mut answer = suggestion::beside_run(&ws, run, queries).await;
            for (key, notice) in notices {
                if let Some(stage) = answer["stages"].as_array_mut().into_iter().flatten().find(|stage| stage["key"] == key.as_str()) {
                    *stage = with_notice(stage.take(), notice);
                }
            }
            Ok(when_done_run(&ws, answer, actor.as_deref()).await)
        }
        "job_run_get" => {
            let q: RunReference = serde_json::from_value(input)?;
            ws.stored(move |s| {
                // The whole ID, or a unique prefix of it, as for Jobs (YN-30).
                let mut run = s.run(&s.resolve_id(ids::Kind::Run, &q.run_id)?)?;
                // What became of the run's own mail (T-50).
                run["mail"] = s.mail_notifications(&run["notifications"])?;
                Ok(run)
            })
            .await
        }
        "job_cost" => {
            let q: TaskReference = serde_json::from_value(input)?;
            ws.stored(move |s| s.task_cost(&q.task_id)).await
        }
        "job_run_list" => {
            let q: RunList = serde_json::from_value(input)?;
            ws.stored(move |s| {
                s.list_runs(q.agent_id.as_deref(), q.task_id.as_deref(), q.experiment.as_deref(), q.before, q.awaiting_analysis.unwrap_or(false))
            })
            .await
        }
        "job_run_decide" => {
            let mut decision = decision.context("Missing analysis decision")?;
            if decision.continues() {
                local_or_replay(&ws, &actor, "job_run_decide", &decision.request_id).await?;
            }
            // Resolved first, so the decision is kept, and compared on a
            // repeat, with the whole run ID however it was named.
            let value = ws
                .stored(move |s| {
                    decision.run_id = s.resolve_id(ids::Kind::Run, &decision.run_id)?;
                    s.decide_run(actor.as_deref(), &decision)
                })
                .await?;
            changed(&ws);
            ws.jobs.wake.notify_one();
            Ok(value)
        }
        "job_run_retry" => {
            let q: RunRetry = serde_json::from_value(input)?;
            local_or_replay(&ws, &actor, "job_run_retry", &q.request_id).await?;
            let run = ws
                .stored(move |s| s.retry_stage(actor.as_deref(), &q.request_id, &s.resolve_id(ids::Kind::Run, &q.run_id)?, &q.stage))
                .await?;
            changed(&ws);
            ws.jobs.wake.notify_one();
            Ok(run)
        }
        "job_run_cancel" => {
            let q: RunReference = serde_json::from_value(input)?;
            let run = ws
                .stored(move |s| s.request_run_cancel(actor.as_deref(), &s.resolve_id(ids::Kind::Run, &q.run_id)?))
                .await?;
            changed(&ws);
            ws.jobs.wake.notify_one();
            Ok(run)
        }
        "job_budget" => {
            ensure!(
                input.as_object().is_some_and(|m| m.is_empty()),
                "job_budget takes no arguments"
            );
            host::budget_host(&ws.data_dir)?;
            sample_gpus(&ws, false).await;
            let machine = host::machine_info().await?;
            let mut view = ws.stored(move |s| s.job_budget_view(machine)).await?;
            view["disk"] = disk_view(&ws).await?;
            // Whether machineId "windows" exists here at all (WSL with interop on).
            view["windows"]["available"] = json!(remote::windows_available());
            // Whether this host's Jobs run on This Mac (a macOS Core), where
            // the budget only queues and records them.
            view["mac"] = json!({"available": host::mac_core(&ws.data_dir), "limits": "declared"});
            Ok(view)
        }
        "job_gpus" => {
            sample_gpus(&ws, false).await;
            ws.stored(|s| s.gpu_devices()).await
        }
        "job_gpu_admission" => {
            let q: GpuAdmission = serde_json::from_value(input)?;
            let by = actor.clone();
            let value = ws
                .stored(move |s| s.set_gpu_admission(&q.uuid, q.open, q.reason, by.as_deref()))
                .await?;
            changed(&ws);
            ws.jobs.wake.notify_one();
            Ok(value)
        }
        _ => bail!("Unknown job operation"),
    }
}

fn changed(ws: &Workspace) {
    ws.changes
        .publish(&json!({"type":"workspace.changed","scope":"jobs"}));
    // Its Claude Agents' lists of unfinished Jobs, in the round this wakes (YN-285).
    ws.claude_job_waits.mark();
    ws.collaboration_wakeup.notify_one();
    // A release may wait for a Job that just ended (T-36).
    ws.wake_archive_passes();
}

/// A request that would queue a stage on a host that cannot run local Jobs
/// is refused before anything is saved, unless it repeats one this caller
/// made before: that is answered as it was, and queues nothing new.
async fn local_or_replay(ws: &Arc<Workspace>, actor: &Option<String>, operation: &'static str, request_id: &str) -> Result<()> {
    let Err(refusal) = host::local_host(&ws.data_dir) else {
        return Ok(());
    };
    let (actor, request) = (actor.clone(), request_id.to_owned());
    if ws.stored(move |s| s.requested(actor.as_deref(), operation, &request)).await? {
        return Ok(());
    }
    Err(refusal)
}

impl crate::store::Store {
    fn requested(&self, actor: Option<&str>, operation: &str, request_id: &str) -> Result<bool> {
        use rusqlite::OptionalExtension;
        Ok(self
            .db
            .read()?
            .query_row(
                "SELECT 1 FROM collaboration_requests WHERE actor=?1 AND operation=?2 AND request_id=?3",
                rusqlite::params![store::actor_key(actor), operation, request_id],
                |_| Ok(()),
            )
            .optional()?
            .is_some())
    }
}

impl Workspace {
    pub(crate) fn start_jobs(self: &Arc<Self>) {
        if self.jobs.started.set(()).is_err() {
            return;
        }
        let weak = Arc::downgrade(self);
        crate::runtime_diag::spawn("svc jobs", async move {
            loop {
                let Some(ws) = weak.upgrade() else {
                    break;
                };
                if let Err(error) = tick(&ws).await {
                    eprintln!("Local jobs reconciliation: {error:#}");
                }
                // No strong Workspace reference while sleeping: Core shutdown owns its lifetime.
                let wake = ws.jobs.wake.clone();
                drop(ws);
                tokio::select! { _ = tokio::time::sleep(Duration::from_secs(2)) => {}, _ = wake.notified() => {} }
            }
        });
        remote::start(self);
    }
}

async fn tick(ws: &Arc<Workspace>) -> Result<()> {
    let _gate = ws.jobs.gate.lock().await;
    let Ok(_completion) = ws.admission.enter_completion() else {
        return Ok(());
    };
    // The folders of Jobs a committed removal took from the history (YN-142).
    if let Err(error) = history::remove_folders(ws).await {
        eprintln!("Job history: removing folders: {error:#}");
    }
    // A stop at a checkpoint past its grace period becomes a cancel first.
    if checkpoint::expire(ws).await? {
        changed(ws);
    }
    // Each step under its own label (YN-221): the runs advanced, the running Jobs'
    // evidence read and written, and the queue's admission; what is left of the
    // tick (removed folders, checkpoint stops, the loop itself) stays `svc jobs`.
    crate::runtime_diag::scope(TICK_EVIDENCE, evidence(ws)).await?;
    // Queued work cannot start during Core update drain; running services remain independent.
    let Ok(_work) = ws.admission.enter_work() else {
        return Ok(());
    };
    if crate::runtime_diag::scope(TICK_RUNS, ws.stored(|s| s.advance_runs())).await? {
        changed(ws);
    }
    crate::runtime_diag::scope(TICK_ADMISSION, admit(ws)).await
}

/// The fixed labels of the Jobs tick's steps (YN-221), under the service's own
/// `svc jobs`, whose CPU is then only what none of them took. A Core from
/// before them counts all of the tick under `svc jobs`.
pub(crate) const TICK_EVIDENCE: &str = "svc jobs evidence";
pub(crate) const TICK_RUNS: &str = "svc jobs runs";
pub(crate) const TICK_ADMISSION: &str = "svc jobs admission";

/// The running Jobs' evidence: each one's files read (and the helper asked
/// when they call for it), and what changed written.
async fn evidence(ws: &Arc<Workspace>) -> Result<()> {
    let active = ws.stored(|s| s.active_jobs()).await?;
    ws.jobs.watch.retain(&active.iter().filter_map(|job| job["attempt"].as_str().map(str::to_owned)).collect());
    for job in active {
        let evidence = ws.jobs.watch.observe(&ws.data_dir, &job).await;
        match evidence {
            Ok(Some(value)) => {
                let id = job["id"]
                    .as_str()
                    .context("Missing job identity")?
                    .to_owned();
                // A paused worker still runs as far as systemd is concerned;
                // its cgroup tells whether it is frozen (pause.rs).
                let freezer = (value["status"] == "running").then(|| value["freezer"].clone());
                let (attempt, pause_id) = (job["attempt"].clone(), id.clone());
                if ws
                    .stored(move |s| s.update_job_evidence(&id, value))
                    .await?
                {
                    changed(ws);
                }
                if let Some(freezer) = freezer {
                    if ws
                        .stored(move |s| s.reconcile_job_pause(&pause_id, &attempt, &freezer))
                        .await?
                    {
                        changed(ws);
                    }
                }
            }
            Ok(None) => {}
            Err(error) => {
                let id = job["id"].as_str().unwrap().to_owned();
                let detail = error.to_string();
                if ws.stored(move |s| s.job_unknown(&id, &detail)).await? {
                    changed(ws);
                }
            }
        }
    }
    Ok(())
}

/// The queue's admission: the next queued Job that fits is reserved and
/// launched, else the waiting reasons kept and elastic Jobs raised.
async fn admit(ws: &Arc<Workspace>) -> Result<()> {
    let candidates = ws.stored(|s| s.queued_candidates()).await?;
    if candidates.is_empty() {
        // Nothing waits: running elastic Jobs may take what is free (T-64).
        return cpu::raise(ws).await;
    }
    if ws.stored(|s| s.gpu_jobs_live()).await? {
        // Before a GPU Job may start: a reading taken now (D2, T-58).
        sample_gpus(ws, true).await;
    }
    // Free space where each candidate writes, each path on its own
    // filesystem, read together: the scan binds each verdict to its job.
    let configured = ws.stored(|s| s.job_disk_reserve()).await?;
    let data_dir = ws.data_dir.to_string_lossy().into_owned();
    let cwds: std::collections::BTreeSet<String> = candidates.iter().map(|c| c.1.clone()).collect();
    let mut reads = vec![disk::sample(data_dir.clone(), disk::DATA)];
    reads.extend(cwds.iter().map(|cwd| disk::sample(cwd.clone(), disk::WORKDIR)));
    let samples = futures_util::future::join_all(reads).await;
    let observed = crate::model::now();
    let checks: Vec<DiskCheck> = candidates
        .iter()
        .map(|(id, cwd)| {
            let own: Vec<disk::Sample> = samples
                .iter()
                .filter(|s| s.role == disk::DATA || (s.role == disk::WORKDIR && &s.path == cwd))
                .cloned()
                .collect();
            DiskCheck { job_id: id.clone(), verdict: disk::verdict(&own, configured, &observed) }
        })
        .collect();
    let machine = host::machine_info().await?;
    let available = machine["memoryAvailableMiB"]
        .as_u64()
        .context("Host memory availability is unknown; queue retained")?
        .saturating_sub(machine["hostHeadroomMiB"].as_u64().unwrap_or(2048));
    let (job, reasons, raises) = ws
        .stored(move |s| s.reserve_next(Some(available), Some(machine), Some(&checks)))
        .await?;
    let Some(job) = job else {
        // A changed waiting reason (low disk, a busy GPU) is news for the panel.
        if reasons {
            changed(ws);
        }
        // No queued Job waits for CPU: running elastic Jobs take what is
        // free, as the pass planned (YN-6).
        return cpu::apply(ws, raises).await;
    };
    changed(ws);
    let id = job["id"].as_str().unwrap().to_owned();
    match host::launch(&ws.data_dir, &job).await {
        Ok(()) => {}
        Err(host::LaunchError::NotStarted(error)) => {
            let reason = not_started_reason(&error);
            ws.stored(move |s| s.job_not_started(&id, &reason)).await?;
            changed(ws);
        }
        Err(host::LaunchError::Unconfirmed(error)) => {
            let reason = format!(
                "Launch acknowledgement unavailable: {error:#}. Reconciliation required; not retried."
            );
            ws.stored(move |s| s.job_unknown(&id, &reason)).await?;
            changed(ws);
        }
    }
    Ok(())
}

/// Keep the GPU sampler's reading (T-58: the one place Core reads its GPUs)
/// for admission and views, with its own observedAt: the latest, or, forced,
/// one taken now on a running NVML session (D2), and which it was (`read`).
/// A reading already kept is not written again; one is marked kept only once
/// written, so a read alongside never finds it marked but not yet there.
async fn sample_gpus(ws: &Arc<Workspace>, force: bool) {
    let (sample, read) = if force {
        ws.gpus.now(crate::machine_load::GPU_WAIT).await
    } else {
        (ws.gpus.latest(crate::machine_load::GPU_WAIT).await, "latest")
    };
    let Some(sample) = sample else { return };
    if ws.jobs.gpu_sampled.lock().unwrap().as_deref() == Some(sample.observed_at.as_str()) {
        return;
    }
    let observed = sample.observed_at.clone();
    let mut sample = sample.to_json();
    sample["read"] = json!(read);
    match ws.stored(move |s| s.record_gpu_sample(sample)).await {
        Ok(()) => *ws.jobs.gpu_sampled.lock().unwrap() = Some(observed),
        Err(error) => eprintln!("GPU sample not recorded: {error:#}"),
    }
}

/// A launch that failed before systemd-run: what happened, and that nothing ran.
fn not_started_reason(error: &anyhow::Error) -> String {
    let full = error
        .chain()
        .filter_map(|e| e.downcast_ref::<std::io::Error>())
        .any(|e| e.raw_os_error() == Some(28));
    format!(
        "Not started: {error:#}.{} No process was created and the reservation is released; submit again with a new requestId to retry.",
        if full { " The disk holding Core's data folder is full." } else { "" }
    )
}

/// A Job's resources in short (T-64): the CPU range, its grant and what the
/// command reads of it.
const RESOURCES: &str = "CPU in millicores, 100–256000: cpuMillis, or cpuMillisMin for a range; one of them is required. \
    cpuMillis alone runs at exactly that, as before. For a range give \
    cpuMillisMin (what admission reserves; cpuMillis by another name) and cpuMillisMax: when the Job starts Core grants \
    clamp(free budget − its 100 mCPU collector, min, max), where free is the budget less every running Job's current grant; \
    only min while another queued Job waits for CPU (only CPU, or nothing, keeps it from starting; Jobs waiting for RAM, a \
    GPU, disk, a slot or an exclusive Job do not count), or with cpuPolicy fixed (for timing-sensitive tests and performance \
    gates). While no queued Job waits for CPU, an elastic Job is raised as the budget frees, up to max; it is never lowered. The command reads its grant \
    in YUZUNO_JOB_CPU_MILLIS (at its start) and, as it is now, in the file YUZUNO_JOB_CPU_FILE names. Rust, Cargo, libtest and \
    Ninja size themselves from the CPU quota when a process starts: a raise helps the next process, not one already running. \
    job_get shows cpuRequested, cpuGrantedAtStart with the rule's inputs (cpuGrant), cpuCurrent and cpuChanges. A range is for \
    this host only. memoryMiB (required) and swapMiB (0 when left out) are hard limits.";
/// What a Job's inputs are, wherever it runs. Remote specifics are in
/// REMOTE_INPUTS and, at length, in the guide's jobs topic.
const INPUTS: &str = "Small files the command reads (at most 2 MiB each, 16 MiB together), relative to cwd: their SHA-256 is \
    frozen at submit and checked again just before the command starts, and a change rejects the job before it runs. This is a check \
    before the start, not a read-only snapshot while it runs. An input missing at submit is recorded as missing.";
/// guardGit in short (T-29): what it adds to the inputs, and that those count.
const GUARD_GIT: &str = "Also freeze the Git HEAD of cwd's checkout and its changed tracked files (not untracked or ignored ones), \
    checked like inputs before the command starts, and again when it exits: a change then is said (result.guardAtExit, \
    its mail, guardChangedDuringRun in job_list), not a failure. Those files count toward the same limits as inputs: 2 MiB each, 16 MiB and 128 \
    files together with them. Set it to false for a checkout with large uncommitted files, and list in inputs what the command reads. \
    To let commits and edits elsewhere in the checkout go on while it waits or runs, name the paths it depends on in guardPaths.";
/// guardPaths in short (T-50): what it freezes instead, and what it leaves out.
const GUARD_PATHS: &str = "With guardGit, freeze only these files or directories (relative to cwd, at most 128) instead of the \
    whole checkout: their tracked content at HEAD (a directory covers every tracked file below it) and their changed tracked files, \
    checked again before the command starts (before each stage of a run). A commit or edit elsewhere in the checkout no longer \
    stops it, and HEAD may move: the job records HEAD at submission and at its start. A change under a guarded path rejects it, \
    naming that path. Not protected: the rest of the checkout, untracked or ignored files (also under the guarded paths), \
    submodule contents, and anything the command reads outside them; list such files in inputs.";
const REMOTE_INPUTS: &str = "With machineId they are files on that machine, read there at submit (on windows by its native \
    helper, never through /mnt): one that is missing, unreadable or too large refuses the submit, and nothing of this host is read for them.";
const ARTIFACTS: &str = "Files a clean exit must leave behind, relative to cwd. After exit 0 each must be a regular file inside cwd \
    of at least minBytes (default 1); json must be one complete JSON document, jsonl complete newline-terminated JSON lines. Size and \
    SHA-256 are recorded. Any failure makes the job failed; a non-zero exit, a timeout or a cancel is reported as such, with no artifact \
    check. Structure only: whether the content is valid is the project's call. A file left there earlier passes if it meets the rules \
    (preExisting and unchangedSinceStart record it): for an output only this attempt can have written, give it a path of its own.";
const REMOTE_ARTIFACTS: &str = "With machineId they are checked on that machine by the same rules and stay there: the job \
    records the machine, each file's path there, size and SHA-256, and nothing is copied to this host. On an SSH machine or mac a \
    download streams it from there, checked against that record; on windows none is offered.";
/// machineId in short; how each kind of machine runs a job, holds its limits
/// and checks its files is the guide's jobs topic (references/jobs.md).
const MACHINE: &str = "Run on a registered machine from the Machines list instead of this Core's host: an SSH machine \
    (Linux, or macOS in limited mode, where limits are declared only), or \"windows\", Windows on the PC this Core's WSL runs on (cwd a Windows drive path such as C:\\work). Without machineId \
    the job runs on this Core's host, never on the machine your Agent itself runs on. \"agent\" is the machine your Agent runs on (its \
    registered SSH machine, or this host for an Agent here), resolved by Core from your Agent at submit and kept by the job; \"local\" \
    is this Core's host. The receipt's target names the machine. cwd and every path are on that machine; pass the \
    environment the command needs in env. That machine's own admission (its maxJobs and budget) decides when it starts, and its limit \
    mode whether the declared CPU, RAM and swap are held there or only recorded. Not available with machineId: exclusive, service; gpu only on an \
    SSH Linux machine, never on windows or a Mac; guardGit reads the Git there and outputs download from there (on windows set guardGit \
    to false and declare artifacts), and a run's stages may name one too (job_run_submit); pause only where the job's capabilities.pause allows it, never on windows. Cancel and timeouts stop the attempt's process group (on windows its Job Object) and, where its limits are held in a systemd scope of its own there, every process in that scope; without such a scope, not processes that leave it. A lost \
    connection leaves the job unknown with its slot held: Core checks the same attempt again and never starts it twice, so do not \
    resubmit it. On a macOS Core this host is \"mac\", This Mac: without machineId, with local, or agent for an Agent here, a job runs \
    there in the limited mode (limits declared only, within this Core's Jobs budget and maxActive), and what is not available with \
    machineId above is refused there too, checkpoint included. How each machine runs, limits and checks a job: yuzuno_guide topic jobs.";

/// service in short (T-5): what the services list then says about it is
/// service_jobs.rs.
const SERVICE: &str = "The web service this command serves on this Core's host, so that it is the Project's service and \
    the Project's services list names the Job serving it, whether that Job's own listener answers and, with healthPath, its \
    health: name and port (and path, default /) for a new service of the task's Project, or serviceId to \
    serve an existing one anew, which is how a service is restarted: once its earlier Job has ended (cancel it first; one whose \
    outcome is unknown or still holds a reservation still counts as serving). If the user chose to keep the service stopped, \
    job_submit refuses; only an explicit user start in the service controls can clear that choice. healthPath: a path whose HTTP 2xx answer means the app is healthy; without it no \
    health is shown. An ordinary Job otherwise: the same budget, slot and timeoutSeconds, stopped by its own cancel, never \
    restarted automatically. Not with machineId, not exclusive (an exclusive Job would wait for it to end), not with checkpoint, \
    not in a run's stages.";

/// checkpoint in short; the guide's jobs topic has the whole protocol.
const CHECKPOINT: &str = "For a command that can save and exit at a safe point when the user asks (Stop at checkpoint), on this \
    Core's host or, with machineId, an SSH Linux machine (not windows or a Mac). On the user's stop the attempt's wrapper (on a machine, \
    its supervisor there) sends signal to the command itself (not through a shell around it). It saves into $YUZUNO_CHECKPOINT_DIR (new for each attempt), writes manifest.json there \
    last ({\"attempt\": $YUZUNO_JOB_ATTEMPT, \"nonce\": the nonce in the JSON file at $YUZUNO_CHECKPOINT_REQUEST, \"files\": [{\"path\"}]}) \
    and exits stoppedExitCode within graceSeconds. Only then, with Core's own SHA-256 of every file, is it resumable; otherwise it is \
    stopped like a cancel and is not. Resuming is the user's choice: a new attempt of the same command with $YUZUNO_RESUME_FROM set to \
    that manifest. Unlike pause, this frees the job's memory.";
/// job_run_submit's afterRuns (YN-30).
const AFTER_RUNS: &str = "Earlier runs of your own (whole ID or unique prefix) this run starts after: none of its stages starts until each \
    has settled as when says. when succeeded (default): it must succeed; the artifacts its stages declared are this \
    run's upstream, left out of its Git guard and checked by SHA-256 before its stages start, as between stages. when settled: ordering \
    only; it must end, succeeded or cancelled. While one has failed, is unknown or held, or (succeeded) was cancelled, this run is \
    blocked_by_run with the reason and you get one mail; it starts by itself if that run is retried and settles as waited for. A cancelled \
    run cannot be named with when succeeded. Dependencies are fixed at submission, so they cannot form a cycle.";
/// A stage's machineId (YN-83 S2): job_submit's, with the one-machine rule.
const STAGE_MACHINE: &str = "A registered SSH machine to run this stage on, or \"agent\" or \"local\" as for job_submit; never \
    windows. A stage reads the files of the stages it needs where they ran, so stages that depend on each other, and a first stage \
    and the runs it waits for, run on one machine. There job_submit's machineId rules hold: cwd, inputs, guardGit and artifacts are \
    that machine's, its supervisor checks the upstream artifacts again before the command runs, gpu is that machine's GPUs and \
    checkpoint saves there (on an SSH Linux machine), and exclusive and a CPU range are refused. A macOS Core runs no runs of stages.";
/// What a stage's checkpoint adds: the resume is the stage's next attempt.
const STAGE_CHECKPOINT: &str = "For a stage, the stop and resume are of its running attempt; the resume is the stage's next \
    attempt (same frozen inputs, counted in its attempts), and stages that need it wait until it succeeds. An Agent's job_run_retry \
    of a stage stopped at a verified checkpoint is refused; a retry of a resumed attempt resumes from the same checkpoint.";

pub(crate) fn tool_definitions() -> Vec<Value> {
    let string = json!({"type":"string"});
    // A Job or run named by its whole ID or a unique prefix of it (T-30).
    let job_ref = json!({"type":"string","description":"The Job's ID, or a unique prefix of it: at least 8 hexadecimal characters, as mail names it."});
    let run_ref = json!({"type":"string","description":"The run's ID, or a unique prefix of it: at least 8 hexadecimal characters, as mail names it."});
    let task_reference = json!({"type":"string","description":crate::collaboration_store::TASK_ID});
    let properties = json!({"requestId":string,"taskId":task_reference,"name":string,"cwd":string,
        "argv":{"type":"array","items":string,"minItems":1,"maxItems":128},
        "env":{"type":"object","additionalProperties":{"type":"string"},"description":"Variables for the command, over the Job environment the user set for its machine in Settings → Machines (yours win; a PATH or LANG equal to Core's default /usr/local/bin:/usr/bin:/bin or C.UTF-8 counts as that default and is replaced). The Job's env and envFromMachine show what it got."},
        "resources":{"type":"object","description":RESOURCES,"properties":{"cpuMillis":{"type":"integer","minimum":100,"maximum":256000},
            "cpuMillisMin":{"type":"integer","minimum":100,"maximum":256000},"cpuMillisMax":{"type":"integer","minimum":100,"maximum":256000},
            "cpuPolicy":{"type":"string","enum":["elastic","fixed"],"default":"elastic"},
            "memoryMiB":{"type":"integer","minimum":64},"swapMiB":{"type":"integer","minimum":0,"default":0}},"required":["memoryMiB"],"additionalProperties":false},
        "exclusive":{"type":"boolean","default":false,"description":"Run alone among this Core's managed local jobs. FIFO waits for existing jobs and their process-group cleanup; later jobs remain queued until this reservation releases. Does not stop other applications or reserve the whole host. Request actual CPU/RAM/swap limits as usual."},
        "timeoutSeconds":{"type":"integer","minimum":1,"maximum":604800,"default":86400},
        "guardGit":{"type":"boolean","default":true,"description":GUARD_GIT},"guardPaths":{"type":"array","items":string,"maxItems":128,"description":GUARD_PATHS},"inputs":{"type":"array","items":string,"maxItems":128,"description":INPUTS},"outputs":{"type":"array","items":string,"maxItems":20,"description":"Declared output file paths relative to cwd, available for download from the job panel; with machineId streamed from that machine when downloaded. Not on windows: declare artifacts there."}});
    let artifacts = json!({"type":"array","maxItems":20,"description":ARTIFACTS,
        "items":{"type":"object","properties":{"path":string,"format":{"type":"string","enum":["bytes","json","jsonl"],"default":"bytes"},"minBytes":{"type":"integer","minimum":0}},"required":["path"],"additionalProperties":false}});
    let mut properties = properties;
    properties["artifacts"] = artifacts.clone();
    properties["machineId"] = json!({"type":"string","description":MACHINE});
    properties["gpu"] = json!({"type":"object","description":"Local NVIDIA GPUs the command needs. Keep this request on GPU jobs and stages during a GPU pause. Devices are admitted with CPU and RAM: devices by UUID (any device when omitted), the GPU memory it needs in MiB, and mode exclusive (default: the only managed GPU job on the device) or shared (only on a device the user opened for sharing). The job gets CUDA_VISIBLE_DEVICES set to the reserved UUIDs. It waits, with the device and the shortfall named, while the device is busy, closed to new jobs, short of memory or not freshly sampled. Free memory is the whole card's, other programs included; this is admission, not memory isolation or a compute share. With machineId (an SSH Linux machine), that machine's GPUs, read by its remote session while the job waits or runs.",
        "properties":{"count":{"type":"integer","minimum":1,"maximum":8,"default":1},"devices":{"type":"array","items":{"type":"string"},"maxItems":8},"memoryMiB":{"type":"integer","minimum":64},"mode":{"type":"string","enum":["exclusive","shared"],"default":"exclusive"}},
        "required":["memoryMiB"],"additionalProperties":false});
    properties["service"] = json!({"type":"object","description":SERVICE,
        "properties":{"serviceId":string,"name":{"type":"string","maxLength":80},"port":{"type":"integer","minimum":1,"maximum":65535},
            "path":{"type":"string","default":"/"},"healthPath":string},
        "additionalProperties":false});
    properties["checkpoint"] = json!({"type":"object","description":CHECKPOINT,
        "properties":{"signal":{"type":"string","enum":["SIGTERM","SIGINT","SIGUSR1"],"default":"SIGTERM"},
            "graceSeconds":{"type":"integer","minimum":10,"maximum":900},"stoppedExitCode":{"type":"integer","minimum":1,"maximum":125}},
        "required":["graceSeconds","stoppedExitCode"],"additionalProperties":false});
    let mut stage = properties.clone();
    if let Some(map) = stage.as_object_mut() {
        map.remove("requestId");
        map.remove("taskId");
    }
    // A stage may run on a registered SSH machine (YN-83 S2).
    stage["machineId"] = json!({"type":"string","description":STAGE_MACHINE});
    // Only job_submit takes machineId; a run's stages keep the host-only text.
    properties["inputs"]["description"] = format!("{INPUTS} {REMOTE_INPUTS}").into();
    properties["artifacts"]["description"] = format!("{ARTIFACTS} {REMOTE_ARTIFACTS}").into();
    stage["key"] = json!({"type":"string","description":"Stage key, unique in the run: 1-32 letters, digits, '.', '_' or '-'."});
    stage["name"] = json!({"type":"string","description":"Optional; defaults to the run name and stage key."});
    stage["needs"] = json!({"type":"array","items":string,"description":"Keys of earlier stages that must succeed, with their artifacts verified, before this stage starts. Success dependencies only."});
    stage["waitForAnalysis"] = json!({"type":"boolean","default":false,"description":"After success, persist a run gate until its owner Agent or the user explicitly continues or cancels using job_run_decide. The succeeded Job releases all resources. Only dependants wait; independent stages proceed. The final stage also needs a decision. Reused results get a fresh gate. False preserves automatic chaining."});
    stage["retry"] = json!({"type":"object","description":"Automatic retries for outcomes the project declares to be retryable infrastructure failures, never by default. attempts counts every attempt (2-5). exitCodes: the command's exit codes that mean such a failure (for example an API disconnect); interrupted: the host restarted under it. Out-of-memory, timeout, cancellation, unknown outcomes, rejected inputs, failed artifact checks and other exit codes are never retried automatically.",
        "properties":{"attempts":{"type":"integer","minimum":2,"maximum":5},"exitCodes":{"type":"array","items":{"type":"integer","minimum":1,"maximum":255},"maxItems":16},"interrupted":{"type":"boolean","default":false}},"required":["attempts"],"additionalProperties":false});
    stage["checkpoint"]["description"] = format!("{CHECKPOINT} {STAGE_CHECKPOINT}").into();
    stage["reuse"] = json!({"type":"string","description":"Job ID of an earlier succeeded attempt to use instead of running this stage. Accepted only if its command, env, code identity, artifact contract and upstream artifacts equal this stage's and its artifacts verify unchanged now; otherwise the submission is refused with the reason."});
    let stage_required = json!(["key","cwd","argv","resources"]);
    let make = |name: &str, description: &str, p: Value, required: Vec<&str>| json!({"name":name,"description":description,"inputSchema":{"type":"object","properties":p,"required":required,"additionalProperties":false}});
    let run_id = json!({"runId":run_ref});
    vec![
        make("job_submit", "Submit an authorized long-running command on this Core's host, tied to an existing task and your Agent: on Linux/WSL with cgroup limits; on a macOS Core it runs on This Mac (machineId mac) in the limited mode, limits declared only. Returns a durable Job ID without waiting. If GPU jobs are paused, submit GPU work with its gpu request and let it wait. Leave an existing queued or paused Job in place. Switch that work to CPU only if the user authorizes it. Core queues within the shared machine budget; system mailbox reports completion. Ending your Turn does not cancel the job or complete the task. argv/env/resources are captured; optional Git/small-input checks reject changes before launch, not an immutable filesystem snapshot. No automatic rerun. Use a stable requestId for lost-reply retries. Runs as the Core OS user outside the native agent sandbox; submit only user-authorized local work. On this Linux host an env without TMPDIR, TMP or TEMP gets a short one of its own under Core's data folder, removed at its end. The answer's notice says when argv[0] is not found on its PATH (it is still queued). suggestion: what earlier measured runs of the same Job suggest (this task's of the same name or argv, else this Project's of the same argv): memory the larger of 1.3 × their peak and the peak + 1 GiB; its request says whether you asked far above it or below the peak. Kept on the Job, never applied; job_suggestion reads it before submitting. resources may give CPU as a range (cpuMillisMin–cpuMillisMax): Core decides the grant when it starts and may raise it while it runs; see resources.", properties, vec!["requestId","taskId","name","cwd","argv","resources"]),
        make("job_list", list::DESCRIPTION, list::schema(), vec![]),
        make("job_suggestion", "Before submitting, read what earlier runs of the same Job suggest requesting: this task's Jobs of the same name or argv, else the other tasks of its Project with the same argv (never another Project). Their newest five runs measured whole on this host count, only if one succeeded: memoryMiB = max(1.3 × largest peak, peak + 1 GiB), rounded up to 512 MiB; cpuMillis = 1.5 × largest average cores; hitMemoryLimit marks a run killed at its limit. basedOn lists them, another Agent's by Job ID, task and numbers only. null without such a run. Reserves and changes nothing.", json!({"taskId":task_reference,"name":string,"argv":{"type":"array","items":string,"maxItems":128}}), vec!["taskId","name"]),
        make("job_get", "Read a job's command snapshot, retained evidence and outcome, plus resourceSummary: actual peak memory and average CPU cores versus declared resources. Average cores = worker CPU time / monotonic start-to-exit wall time, including pauses and the wrapper, excluding the collector; under 2 s of wall time it is null with averageCpuCoresReason too_short. Missing/invalid/remote measurements are null, never zero (on windows only peak memory is measured); valid failures can be measured. A local Job's CPU: cpuRequested {min,max,policy}, cpuGrantedAtStart with the inputs it was decided from (cpuGrant: budget, held, free, headroom, queueLength, cpuWaiting, rule, heldBy, maxActive, at), cpuCurrent, and cpuChanges, each raise while it ran (never a lowering). mail: each completion mail by status, its delivery and, when its wake-up of your Agent did not go through, \"delivery failed: <reason>\" (the mail stays in your mailbox; a refused wake-up is tried again a few times). Unknown is not success; task status is independent.", json!({"jobId":job_ref}), vec!["jobId"]),
        make("job_logs", "Read a bounded log page (32 KiB) from the job's two-MiB disk ring. Omit offset for tail; older overwritten bytes are marked truncated. stdout and stderr are one stream. tail (last N lines) and grep (lines containing the text, case-sensitive), without offset, answer lines with their byte offsets instead of a page, at most 200 lines / 32 KiB, newest kept: on this host over the whole ring, on another machine over its newest 32 KiB page (searched says which bytes). The first line read where earlier output exists has mayBeCut. searched.offsetsExact is false when that machine's page decoded with replaced bytes, which shift the offsets after them.", json!({"jobId":job_ref,"offset":{"type":"integer","minimum":0},
            "tail":{"type":"integer","minimum":1,"maximum":1000,"description":"Only the last N lines (of the grep matches, with grep)."},
            "grep":{"type":"string","minLength":1,"maxLength":200,"description":"Only lines containing this text, as written."}}), vec!["jobId"]),
        make("job_cancel", "Persist cancellation intent for your job. Resources release only after launcher/worker process groups are confirmed stopped; this does not cancel its business task.", json!({"jobId":job_ref}), vec!["jobId"]),
        make("job_run_submit", "Submit a run: a few stages of one experiment on this Core's host, each stage attempt an ordinary local Job in the shared queue and budget. A stage starts only after every stage it needs has exited 0 with its declared artifacts verified, and its worker checks those artifacts are unchanged before the command starts; a failure or cancellation leaves the stages that need it waiting, never started, with the reason visible. Every stage freezes its inputs at submission. Each attempt keeps its own log, evidence and usage file: the command may append JSON lines {\"usd\": number or null, \"source\": \"...\"} to $YUZUNO_JOB_USAGE_FILE (failed attempts count too; null stays unknown) and replace $YUZUNO_JOB_PROGRESS_FILE with small JSON progress. costLimitUsd is a soft limit on recorded cost: no new stage attempt starts beyond it, but calls in flight or unrecorded can exceed it; it is no provider cap. requestId only prevents a duplicate submission; it does not make remote API calls or charges happen exactly once. A waitForAnalysis stage sends one durable gate notification with its Job, attempt and artifact evidence; call job_run_decide after analyzing it. One mail when the run succeeds or its cancellation completes; a stage that ends without success and without a declared retry mails on its own. suggestions: per stage, what earlier measured runs of the same Job suggest, as job_submit's suggestion, kept with the run; never applied. afterRuns: start only after other runs of yours, each when succeeded (default: it must succeed; its declared artifacts are this run's upstream) or settled (ordering only: it must end, succeeded or cancelled); while one holds it the run is blocked_by_run, with one mail.",
            json!({"requestId":string,"taskId":task_reference,"name":string,
                "experiment":{"type":"string","description":"Optional label grouping runs of one experiment."},
                "costLimitUsd":{"type":"number","exclusiveMinimum":0},
                "method":{"type":"object","additionalProperties":false,"properties":{"activitySeq":{"type":"integer","minimum":1}},"required":["activitySeq"],
                    "description":"The task's method record (task_comment research, type method) this run follows, by its activity. A later method version leaves the run as it was; only a changed command or input needs a new run."},
                "afterRuns":{"type":"array","maxItems":8,"description":AFTER_RUNS,
                    "items":{"type":"object","properties":{"runId":run_ref,
                        "when":{"type":"string","enum":["succeeded","settled"],"default":"succeeded"}},"required":["runId"],"additionalProperties":false}},
                "stages":{"type":"array","minItems":1,"maxItems":16,"description":"In dependency order: a stage may need only earlier stages.","items":{"type":"object","properties":stage,"required":stage_required,"additionalProperties":false}}}),
            vec!["requestId","taskId","name","stages"]),
        make("job_run_get", "Read a run: each stage's attempts (job IDs, status, reasons, verified artifacts with SHA-256, identity), its upstream, retries and recorded cost across all attempts. Each attempt has resourceSummary (actual peak memory and CPU time / worker monotonic wall time versus declared resources); missing/invalid/remote values are null. Includes worker wrapper and pauses in wall time, excludes collector. Retries stay separate, reused producers do not execute in this run, and memory peaks are not additive. Unknown cost is reported apart, never as zero. status queued: no stage runs yet; queue then names the first queued stage, its Job, Core's reason and waitingFor. mail: the run's own mail by status and its delivery, as in job_get.", run_id.clone(), vec!["runId"]),
        make("job_provenance", "Export where a result came from, as Core recorded it: one Job (jobId) or every attempt of a run (runId). Returns manifest (versioned JSON, schema yuzuno.provenance) and report (short Markdown from the same manifest). Each attempt keeps its own outcome, exit, target machine and executor, Git and frozen-input digests, labels showing which attempts share a command and identity, declared/held/measured resources, artifacts with SHA-256 and where they stay, and whether early output was overwritten; each item is verified, declared, notRecorded or unknown. Restates records only: reads no working file again and asks no machine, so it is not a claim that the result can be reproduced. Leaves out argv and env values and Core's digests of them, absolute paths, logs, chat and file contents; show the user the report before sharing it.", json!({"jobId":job_ref,"runId":run_ref}), vec![]),
        make("job_run_list", "List runs with their status, stages and recorded cost, newest first, 20 per page; follow nextBefore as before while hasMore. Unlike job_list it does not default to your own Agent: without filters it lists every Agent's runs, so pass agentId, taskId or experiment to narrow it.", json!({"agentId":string,"taskId":task_reference,"experiment":string,"before":{"type":"integer","description":"nextBefore from the previous page; keep the same filters."},"awaitingAnalysis":{"type":"boolean","description":"Only runs with a pending analysis gate, including when independent stages are still running."}}), vec![]),
        make("job_run_decide", "Record your analysis decision for one successful stage. Read job_run_get first and pass its exact gateId and attemptId. Continue releases only the frozen DAG, subject to update drain, budget, Git/input and artifact checks; it neither authorizes additional work nor accepts command changes. Cancel stops the run without changing successful Jobs. Only the owner Agent or user may decide. A stable requestId makes lost-reply retries idempotent; stale gates and cancelled runs cannot be reopened. For changed commands/inputs submit a new run with explicit reuse.", json!({"requestId":string,"runId":run_ref,"stage":string,"gateId":string,"attemptId":string,"decision":{"type":"string","enum":["continue","cancel"]},"reason":{"type":"string","maxLength":4000},
            "record":{"type":"object","additionalProperties":false,"properties":{"activitySeq":{"type":"integer","minimum":1}},"required":["activitySeq"],
                "description":"A research record of the run's task (task_comment research) that explains this decision; it may propose the next check or a stop. Kept as a citation summary fixed now (type, id, title, status or counts, version, author, time and its proposed next step), not a copy of its text, method or sources; it authorizes nothing more."}}), vec!["requestId","runId","stage","gateId","attemptId","decision"]),
        make("job_cost", task_cost::DESCRIPTION, json!({"taskId":task_reference}), vec!["taskId"]),
        make("job_run_retry", "Start a new attempt of a stage whose latest attempt failed, was cancelled, rejected or interrupted: the same command and frozen inputs (a changed input rejects it), its own job, log and usage file; earlier attempts and their cost are kept. Stages waiting on it start after it succeeds. An unknown outcome must be cancelled first. Use a stable requestId.", json!({"requestId":string,"runId":run_ref,"stage":string}), vec!["requestId","runId","stage"]),
        make("job_run_cancel", "Cancel your run: stages that have not started never will; running stages are cancelled as any job, their reservation released only when their process groups are gone. Succeeded attempts and their artifacts are kept for an explicit reuse in a new run. Does not cancel the business task.", run_id, vec!["runId"]),
        make("job_budget", "Read this host's shared job budget, reservations, collector overhead and real host availability, plus the free space of the filesystems jobs write to (Core's data folder and each live job's working directory) and the reserve below which no new job starts, and the local NVIDIA GPUs: their latest memory sample, what managed jobs reserve on them and whether each takes new jobs. budget is the user's setting (machine.suggestedBudget is only the default before one is saved); the host totals in machine are for reference, not a ceiling, and budgetBounds are the fixed input bounds. available remains budget minus reservations. requestCapacity.submission.maxRequest subtracts a new collector from total budget; requestCapacity.snapshot also accounts for active reservations and host RAM/headroom, with observedAt and meetsMinimum (false = no valid request; null = unknown). No immediate start is promised: queueHead names the first queued Job, what it lacks and the running Jobs holding that. maxActive is how many of this host's own jobs run at once, 1–16, default 4 (the user's setting; maxActiveSet: whether one is saved); activeCount is how many hold a slot now, and a job past it waits with \"Waiting for an execution/collector slot\". waitingCount: Jobs that exist but wait for an earlier stage of their run or for its analysis; in neither the queue nor the running count. CPU quota is not reserved physical cores. cpuMillisFree (budget less every running Job's current CPU grant and collector), queueLength, cpuWaiting (queued Jobs only CPU keeps from starting: only they hold ranges at their minimum) and running are hints read now for choosing a CPU range, not an entitlement: a Job's grant is decided when it starts (cpuHint). The disk reserve is a check before each start, not a quota; GPU figures are the whole card's. windows: whether machineId \"windows\" exists here (available), its attempts now (activeCount) and their ceiling (maxJobs, the user's or defaultMaxJobs), in this same budget.", json!({}), vec![]),
        make("job_lower_memory", "Lower your running local job's memory limit (MiB) so the budget it frees can start queued work at once. Only down, never below what the job uses now plus 256 MiB, and it is never raised again; swap stays as reserved. systemd applies it to the running job, its reservation is lowered with it, and the change is recorded on the job and its task. A job that then needs more than the new limit is killed for memory, and its reason names this change. If an earlier lowering's answer was lost, asking for the same value again confirms it without changing anything. Not on SSH machines or Windows.", json!({"jobId":job_ref,"memoryMiB":{"type":"integer","minimum":1}}), vec!["jobId","memoryMiB"]),
        make("job_gpu_admission", "Open or close one local GPU (by UUID, from job_budget) to new managed jobs. Closing only stops new admission there; jobs already running or paused on it keep their reservation. Queued jobs that need it wait with this reason. A device the user closed stays closed until the user opens it.", json!({"uuid":string,"open":{"type":"boolean"},"reason":string}), vec!["uuid","open"]),
    ]
}
