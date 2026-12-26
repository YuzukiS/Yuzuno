//! Starting the Home widget transform runner (YN-296 phase 2, design r2
//! §4.4–4.8, PR 2-2).
//!
//! The runner (`src/bin/yuzuno-widget-run.rs`) runs one approved transform
//! in a process of its own. A process of its own is not a sandbox (design r2
//! §4.1): what this file sets when it starts one is all the product
//! promises, and nothing the environment that started Core adds (a Job's
//! seccomp filter or cgroup) counts.
//!
//! - **Which runner.** A managed release names its own copy and the SHA-256
//!   its signed manifest gives (`release_runner`; main.rs sets them as
//!   `YUZUNO_WIDGET_RUNNER` and `YUZUNO_WIDGET_RUNNER_SHA256`), or neither
//!   when it ships none. A development Core uses only a path and digest
//!   given explicitly: nothing is guessed from `current_exe()`. Before each
//!   start the file is read whole and hashed; missing (`runner_missing`) or
//!   not those bytes (`runner_untrusted`), it is not started. The check
//!   guards against a damaged, half-installed or mixed release, not against
//!   a program of the same user, which could replace Core itself.
//! - **The launch recipe** (§4.5, `recipe`): an empty environment, cwd `/`,
//!   stdin and stdout piped, stderr to /dev/null, a process group of its
//!   own, killed on drop. Between fork and exec, with async-signal-safe calls
//!   only: the signals Core may ignore or block back to their defaults; on
//!   Linux no new privileges and an OOM score of 1000, so that the kernel
//!   takes the runner before Core when memory runs short; nice 10 or more;
//!   each limit lowered to the smaller of its target and the hard limit the
//!   runner inherits (address space, CPU seconds, 8 open files, no file
//!   written, no core dump, no new process); every descriptor above 2 closed
//!   at exec; and an alarm at the wall time, which survives exec, so that a
//!   runner Core left behind ends by itself. A step that fails stops the
//!   start (`runner_launch`): no runner runs with a wider limit than these.
//! - **A run** (`Running`): at most `MAX_CONCURRENT` at once, the others
//!   waiting for their turn; the request written while the answer is read,
//!   no more than `answer_cap` bytes of it; the process group killed at the
//!   wall time or when the run is dropped, and reaped by the runtime.
//! - **Failures** (§4.6, §4.8, `Failure`): each a fixed code, and how a
//!   widget's schedule treats it (`Class`). A detail, where there is one, is
//!   for a trial only.
//!
//! - **A widget's run** (PR 2-4, transform.rs, schedule.rs) asks for its
//!   run through `Runner::run` with its run guard as the `Gate`: asked once
//!   the run has its turn and the runner's file is checked, with nothing
//!   awaited between it and the start, so a widget paused, enabled again or
//!   deleted, a key set again or transforms turned off while its run waited
//!   for a turn or while the file was read starts no runner.
//!
//! Transforms are open on Linux x86_64 alone (`TRANSFORM_PLATFORMS`, PR
//! 2-5): elsewhere no widget's run, trial or check reaches the runner. PR
//! 2-6 would open macOS, with the product acceptance of a release there
//! (§4.10).
use futures_util::future::BoxFuture;
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    ffi::OsString,
    io,
    path::PathBuf,
    process::{ExitStatus, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::{Child, Command},
    sync::{OwnedSemaphorePermit, Semaphore},
};

/// The platforms transforms are open on, as (`std::env::consts::OS`,
/// `ARCH`) (design r2 §4.10). Each is added by a PR of its own with the
/// product acceptance of a release on that platform: Linux x86_64 by PR 2-5
/// (YN-296); macOS is not open.
pub const TRANSFORM_PLATFORMS: &[(&str, &str)] = &[("linux", "x86_64")];

/// Whether transforms are open on the platform this Core was built for.
pub fn platform_open() -> bool {
    TRANSFORM_PLATFORMS.iter().any(|&(os, arch)| os == std::env::consts::OS && arch == std::env::consts::ARCH)
}

/// Where a release keeps the runner.
pub const RUNNER: &str = "bin/yuzuno-widget-run";
pub const RUNNER_ENV: &str = "YUZUNO_WIDGET_RUNNER";
pub const RUNNER_SHA256_ENV: &str = "YUZUNO_WIDGET_RUNNER_SHA256";
/// The request/answer protocol the runner speaks.
pub const PROTOCOL: u64 = 1;
/// Runners at most at once (`maxConcurrentTransforms`, design r2 §4.5).
pub const MAX_CONCURRENT: usize = 2;
/// Above twice the output (the most JSON-escaping adds) an answer may carry
/// its frame and a detail.
const ANSWER_SLACK: usize = 4 << 10;
const DETAIL_CHARS: usize = 200;
/// The address space is at least this, and 8 times the engine's memory.
const MIN_ADDRESS_SPACE: u64 = 512 << 20;
const ADDRESS_SPACE_PER_MEMORY: u64 = 8;

/// What a transform may use, as the runner is told (design r2 §4.4). The
/// user's settings give them (`widgets.runLimits`, PR 2-4).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    pub deadline: Duration,
    pub memory_bytes: u64,
    pub stack_bytes: u64,
    pub max_output_bytes: u64,
}

impl Default for Limits {
    /// The defaults of design r2 §6.4 (500 ms, 64 MiB, 256 KiB) and §4.4's
    /// 1 MiB of stack.
    fn default() -> Self {
        Limits {
            deadline: Duration::from_millis(500),
            memory_bytes: 64 << 20,
            stack_bytes: 1 << 20,
            max_output_bytes: 256 << 10,
        }
    }
}

impl Limits {
    /// The OS limits a run with these gets (design r2 §4.5): the address
    /// space max(512 MiB, 8 × the engine's memory); CPU seconds ⌈deadline⌉
    /// + 1 (SIGXCPU) and + 2 (SIGKILL); the wall the CPU's hard limit, so 3 s
    /// for the default 500 ms.
    pub fn os(&self) -> OsLimits {
        let seconds = self.deadline.as_millis().div_ceil(1000) as u64;
        OsLimits {
            address_space: self.memory_bytes.saturating_mul(ADDRESS_SPACE_PER_MEMORY).max(MIN_ADDRESS_SPACE),
            cpu_seconds: (seconds + 1, seconds + 2),
            wall_seconds: seconds + 2,
        }
    }
}

/// The limits of a runner's process. A run's come from its `Limits`
/// (`Limits::os`); a test may give others, to show that these stop a runner
/// the engine's own limits do not (design r2 §8 S5, S10).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OsLimits {
    /// RLIMIT_AS, soft and hard, in bytes.
    pub address_space: u64,
    /// RLIMIT_CPU soft (SIGXCPU) and hard (SIGKILL), in seconds.
    pub cpu_seconds: (u64, u64),
    /// The runner's own alarm, and when Core kills its process group.
    pub wall_seconds: u64,
}

/// One transform to run: the approved code, its input as JSON text, and
/// its limits.
#[derive(Clone, Debug, PartialEq)]
pub struct Request {
    pub code: String,
    pub input: String,
    pub limits: Limits,
}

impl Request {
    fn wire(&self) -> Vec<u8> {
        let request = json!({
            "v": PROTOCOL,
            "code": self.code,
            "input": self.input,
            "deadlineMs": self.limits.deadline.as_millis() as u64,
            "memoryBytes": self.limits.memory_bytes,
            "stackBytes": self.limits.stack_bytes,
            "maxOutputBytes": self.limits.max_output_bytes,
        });
        let mut wire = request.to_string().into_bytes();
        wire.push(b'\n');
        wire
    }
}

/// The most of a runner's answer Core reads: an output at its limit, each
/// byte escaped, with its frame. A runner that writes more is killed.
pub fn answer_cap(limits: &Limits) -> usize {
    (limits.max_output_bytes as usize).saturating_mul(2).saturating_add(ANSWER_SLACK)
}

/// Why a transform gave no output (design r2 §4.6, §4.8).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Failure {
    /// This Core has no runner, or its file is not there.
    Missing(String),
    /// The runner's bytes are not the ones this Core trusts.
    Untrusted(String),
    /// The runner could not be started (EACCES, ENOEXEC, a limit not set).
    Launch(String),
    /// Starting it found too few resources for now (EAGAIN, ENOMEM,
    /// ETXTBSY, no descriptor free).
    Busy(String),
    /// It started, but did not answer by the protocol.
    Crashed(String),
    /// The deadline passed, and the engine, the OS or Core stopped it.
    Deadline(Stop),
    /// The engine's memory limit was reached.
    Memory,
    /// The engine's stack limit was reached.
    Stack,
    /// The code threw, or defines no transform.
    Script(String),
    /// What the code returned is not an output: a Promise, no JSON, or too
    /// large.
    Output(String),
}

/// What stopped a runner past its deadline.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stop {
    /// The engine's interrupt.
    Engine,
    /// A signal: SIGXCPU or SIGKILL of the CPU limit, its own SIGALRM, or a
    /// SIGKILL from elsewhere.
    Signal(i32),
    /// Core killed it at the wall time.
    Wall,
}

/// What a failure asks of a widget's schedule (design r2 §4.8).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Class {
    /// Paused as failing at once: nothing changes until the user acts.
    Pause,
    /// Tried again later, backing off; paused after 3 in a row.
    Temporary,
    /// The same run would fail again; paused after 3 in a row.
    Permanent,
}

impl Failure {
    pub fn code(&self) -> &'static str {
        match self {
            Failure::Missing(_) => "runner_missing",
            Failure::Untrusted(_) => "runner_untrusted",
            Failure::Launch(_) => "runner_launch",
            Failure::Busy(_) => "runner_busy",
            Failure::Crashed(_) => "runner_crashed",
            Failure::Deadline(_) => "transform_deadline",
            Failure::Memory => "transform_memory",
            Failure::Stack => "transform_stack",
            Failure::Script(_) => "transform_script",
            Failure::Output(_) => "transform_output",
        }
    }

    pub fn class(&self) -> Class {
        match self {
            Failure::Missing(_) | Failure::Untrusted(_) | Failure::Launch(_) => Class::Pause,
            Failure::Busy(_) => Class::Temporary,
            _ => Class::Permanent,
        }
    }

    /// The detail a trial may show: what the engine or the start said.
    pub fn detail(&self) -> Option<&str> {
        match self {
            Failure::Missing(detail)
            | Failure::Untrusted(detail)
            | Failure::Launch(detail)
            | Failure::Busy(detail)
            | Failure::Crashed(detail)
            | Failure::Script(detail)
            | Failure::Output(detail) => Some(detail),
            Failure::Deadline(_) | Failure::Memory | Failure::Stack => None,
        }
    }
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for Failure {}

/// A runner's file and the SHA-256 its bytes must have.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Configured {
    pub path: PathBuf,
    pub sha256: String,
}

/// An absolute path with a well-formed digest to check it against, or none.
pub fn configured(path: Option<OsString>, sha256: Option<String>) -> Option<Configured> {
    let path = PathBuf::from(path.filter(|path| !path.is_empty())?);
    let sha256 = sha256?.to_ascii_lowercase();
    (path.is_absolute() && sha256.len() == 64 && sha256.bytes().all(|b| b.is_ascii_hexdigit()))
        .then_some(Configured { path, sha256 })
}

/// This Core's runner, from `YUZUNO_WIDGET_RUNNER` and its SHA-256.
pub fn from_env() -> Option<Configured> {
    configured(std::env::var_os(RUNNER_ENV), std::env::var(RUNNER_SHA256_ENV).ok())
}

/// `YUZUNO_WIDGET_RUNNER` and its SHA-256 for a managed release: its own
/// copy and the digest of its signed manifest, or both empty when it ships
/// none (every release before PR 2-3).
pub fn release_runner(release: &crate::updates::package::Bundle) -> (PathBuf, String) {
    match release.manifest.files.get(RUNNER) {
        Some(asset) => (release.path.join(RUNNER), asset.sha256.clone()),
        None => (PathBuf::new(), String::new()),
    }
}

/// Whether a run that waited for its turn may still start, asked once it
/// has the turn and the runner's file is checked, right before the start,
/// with nothing awaited between (design r2 §3.5): false leaves it unstarted,
/// whatever the check found. A widget's run asks its run guard here.
pub type Gate<'a> = BoxFuture<'a, bool>;

/// What runs a transform: the runner process, or a test's stand-in.
pub trait Runner: Send + Sync {
    /// Whether a run could start now: the runner is there and trusted.
    fn check(&self) -> BoxFuture<'_, Result<(), Failure>>;
    /// Runs one transform once it has its turn and `gate` lets it: its
    /// output, JSON text, or None when `gate` stopped it and nothing started.
    fn run<'a>(&'a self, request: &'a Request, gate: Gate<'a>) -> BoxFuture<'a, Result<Option<String>, Failure>>;
}

/// The runner process, started by the recipe, at most `MAX_CONCURRENT` at
/// once.
pub struct ProcessRunner {
    runner: Option<Configured>,
    turns: Arc<Semaphore>,
    launched: AtomicU64,
    /// A test's hold once the file is checked, before the gate: it says it
    /// reached it, then waits for the go.
    #[cfg(test)]
    checked: std::sync::Mutex<Option<(tokio::sync::oneshot::Sender<()>, tokio::sync::oneshot::Receiver<()>)>>,
    /// Each time `spawn` was entered, whether the start then succeeded or
    /// not: what a test of the last check counts.
    #[cfg(test)]
    attempts: AtomicU64,
}

impl ProcessRunner {
    pub fn new(runner: Option<Configured>) -> Self {
        ProcessRunner {
            runner,
            turns: Arc::new(Semaphore::new(MAX_CONCURRENT)),
            launched: AtomicU64::new(0),
            #[cfg(test)]
            checked: std::sync::Mutex::new(None),
            #[cfg(test)]
            attempts: AtomicU64::new(0),
        }
    }

    /// Holds the next run of `Runner::run` once its file is checked, before
    /// its gate: the first receiver says it got there, and it goes on once
    /// the sender is used or dropped.
    #[cfg(test)]
    pub(crate) fn hold_once_checked(&self) -> (tokio::sync::oneshot::Receiver<()>, tokio::sync::oneshot::Sender<()>) {
        let (reached, there) = tokio::sync::oneshot::channel();
        let (go, wait) = tokio::sync::oneshot::channel();
        *self.checked.lock().unwrap() = Some((reached, wait));
        (there, go)
    }

    /// How many times a start was tried, failed ones too.
    #[cfg(test)]
    pub(crate) fn attempts(&self) -> u64 {
        self.attempts.load(Ordering::SeqCst)
    }

    /// The runner this Core was given (`from_env`).
    pub fn from_env() -> Self {
        Self::new(from_env())
    }

    /// Runner processes started so far.
    pub fn launched(&self) -> u64 {
        self.launched.load(Ordering::SeqCst)
    }

    /// Runs holding a turn now, started or about to start.
    pub fn running(&self) -> usize {
        MAX_CONCURRENT - self.turns.available_permits()
    }

    /// The runner, if its file is there with the trusted bytes.
    pub async fn verified(&self) -> Result<&Configured, Failure> {
        let Some(runner) = &self.runner else {
            return Err(Failure::Missing(format!(
                "this Core has no widget runner (its release ships none, or a development Core was not given {RUNNER_ENV} with {RUNNER_SHA256_ENV})"
            )));
        };
        let bytes = match tokio::fs::read(&runner.path).await {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Err(Failure::Missing(format!("{} is not there", runner.path.display())));
            }
            Err(error) => return Err(Failure::Launch(format!("{} cannot be read: {error}", runner.path.display()))),
        };
        let actual = format!("{:x}", Sha256::digest(&bytes));
        if actual != runner.sha256 {
            return Err(Failure::Untrusted(format!(
                "{} has SHA-256 {actual}, not the trusted {}",
                runner.path.display(),
                runner.sha256
            )));
        }
        Ok(runner)
    }

    /// Runs one transform: `start` with its own OS limits, then `finish`.
    pub async fn run(&self, request: &Request) -> Result<String, Failure> {
        self.start(request, request.limits.os()).await?.finish().await
    }

    /// Waits for a turn, checks the runner and starts it by the recipe with
    /// these OS limits. Dropping what it returns kills the runner.
    pub async fn start(&self, request: &Request, os: OsLimits) -> Result<Running, Failure> {
        let turn = self.turn().await;
        let runner = self.verified().await?;
        self.spawn(turn, runner, request, os)
    }

    /// One of the `MAX_CONCURRENT` turns, once one is free.
    async fn turn(&self) -> OwnedSemaphorePermit {
        self.turns.clone().acquire_owned().await.expect("the turns are never closed")
    }

    /// Starts `runner`, just checked, by the recipe, holding `turn`. Nothing
    /// in it is awaited, so nothing comes between the last check a caller
    /// made and the start.
    fn spawn(&self, turn: OwnedSemaphorePermit, runner: &Configured, request: &Request, os: OsLimits) -> Result<Running, Failure> {
        #[cfg(test)]
        self.attempts.fetch_add(1, Ordering::SeqCst);
        let mut command = Command::new(&runner.path);
        command
            .env_clear()
            .current_dir("/")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .process_group(0)
            .kill_on_drop(true);
        recipe::set(&mut command, os)?;
        let mut child = command.spawn().map_err(|error| spawn_failure(&error))?;
        self.launched.fetch_add(1, Ordering::SeqCst);
        let pid = child.id().expect("a child just started has its ID");
        let stdin = child.stdin.take().expect("stdin is piped");
        let stdout = child.stdout.take().expect("stdout is piped");
        Ok(Running {
            child,
            pid,
            stdin: Some(stdin),
            stdout,
            wire: request.wire(),
            cap: answer_cap(&request.limits),
            wall: Duration::from_secs(os.wall_seconds),
            started: Instant::now(),
            reaped: false,
            _turn: turn,
        })
    }
}

impl Runner for ProcessRunner {
    fn check(&self) -> BoxFuture<'_, Result<(), Failure>> {
        Box::pin(async move { self.verified().await.map(|_| ()) })
    }

    fn run<'a>(&'a self, request: &'a Request, gate: Gate<'a>) -> BoxFuture<'a, Result<Option<String>, Failure>> {
        Box::pin(async move {
            let turn = self.turn().await;
            // The file read and checked first, then the gate, then the start
            // with nothing awaited after the gate: a change the gate sees
            // while the file was read starts nothing, and a gate that stops
            // the run wins over what the check found.
            let runner = self.verified().await;
            #[cfg(test)]
            {
                let held = self.checked.lock().unwrap().take();
                if let Some((reached, go)) = held {
                    let _ = reached.send(());
                    let _ = go.await;
                }
            }
            if !gate.await {
                return Ok(None);
            }
            self.spawn(turn, runner?, request, request.limits.os())?.finish().await.map(Some)
        })
    }
}

/// A runner started: its process group is killed, and the process reaped
/// by the runtime, when this is dropped before it ended.
pub struct Running {
    child: Child,
    pid: u32,
    stdin: Option<tokio::process::ChildStdin>,
    stdout: tokio::process::ChildStdout,
    wire: Vec<u8>,
    cap: usize,
    wall: Duration,
    started: Instant,
    reaped: bool,
    _turn: OwnedSemaphorePermit,
}

impl Running {
    /// The runner's process ID, which is its process group's too.
    pub fn pid(&self) -> u32 {
        self.pid
    }

    /// When it was started.
    pub fn started(&self) -> Instant {
        self.started
    }

    /// Writes the request, reads the answer and reaps the runner, killing it
    /// at the wall time from its start or when its answer passes the cap.
    pub async fn finish(mut self) -> Result<String, Failure> {
        let until = tokio::time::Instant::from_std(self.started + self.wall);
        let exchanged = tokio::time::timeout_at(until, self.exchange()).await;
        let (answer, status) = match exchanged {
            Ok(Ok(ended)) => ended,
            Ok(Err(failure)) => {
                self.kill().await;
                return Err(failure);
            }
            Err(_) => {
                self.kill().await;
                return Err(Failure::Deadline(Stop::Wall));
            }
        };
        ended(&answer, status)
    }

    async fn exchange(&mut self) -> Result<(Vec<u8>, ExitStatus), Failure> {
        let mut stdin = self.stdin.take().expect("the request is written once");
        let wire = std::mem::take(&mut self.wire);
        // A runner that stops reading ends its answer by its exit, so a
        // write that fails says nothing of its own.
        let write = async move {
            let _ = stdin.write_all(&wire).await;
            let _ = stdin.shutdown().await;
        };
        let cap = self.cap;
        let stdout = &mut self.stdout;
        let read = async move {
            let mut answer = Vec::new();
            stdout.take(cap as u64 + 1).read_to_end(&mut answer).await.map(|_| answer)
        };
        let ((), answer) = tokio::join!(write, read);
        let answer = answer.map_err(|error| Failure::Crashed(format!("its answer could not be read: {error}")))?;
        if answer.len() > cap {
            return Err(Failure::Output(format!("the runner's answer passed {cap} bytes")));
        }
        let status = self.child.wait().await.map_err(|error| Failure::Crashed(format!("it could not be waited for: {error}")))?;
        self.reaped = true;
        Ok((answer, status))
    }

    async fn kill(&mut self) {
        kill_group(self.pid);
        if self.child.wait().await.is_ok() {
            self.reaped = true;
        }
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        // Until it is reaped its ID stays its own, so its group is no other.
        if !self.reaped {
            kill_group(self.pid);
        }
    }
}

fn kill_group(pid: u32) {
    if let Some(group) = rustix::process::Pid::from_raw(pid as i32) {
        let _ = rustix::process::kill_process_group(group, rustix::process::Signal::KILL);
    }
}

/// What a runner's exit and answer say.
fn ended(answer: &[u8], status: ExitStatus) -> Result<String, Failure> {
    use std::os::unix::process::ExitStatusExt;
    if let Some(signal) = status.signal() {
        let stopped = [rustix::process::Signal::KILL, rustix::process::Signal::XCPU, rustix::process::Signal::ALARM]
            .iter()
            .any(|stop| stop.as_raw() == signal);
        return Err(if stopped {
            Failure::Deadline(Stop::Signal(signal))
        } else {
            Failure::Crashed(format!("it ended on signal {signal}"))
        });
    }
    match status.code() {
        Some(0) => answered(answer),
        code => Err(Failure::Crashed(format!("it exited {} without an answer", code.unwrap_or(-1)))),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Answer {
    v: u64,
    ok: bool,
    #[serde(default)]
    output: Option<String>,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    detail: Option<String>,
}

/// An answer of the protocol, or `runner_crashed`.
fn answered(answer: &[u8]) -> Result<String, Failure> {
    let not_one = || Failure::Crashed("its answer is not one of this protocol".into());
    let answer: Answer = serde_json::from_slice(answer).map_err(|_| not_one())?;
    if answer.v != PROTOCOL {
        return Err(Failure::Crashed(format!("it answered protocol {}, not {PROTOCOL}", answer.v)));
    }
    let detail = short(answer.detail.as_deref().unwrap_or_default());
    match (answer.ok, answer.output, answer.error.as_deref()) {
        (true, Some(output), None) => Ok(output),
        (false, None, Some("deadline")) => Err(Failure::Deadline(Stop::Engine)),
        (false, None, Some("memory")) => Err(Failure::Memory),
        (false, None, Some("stack")) => Err(Failure::Stack),
        (false, None, Some("script")) => Err(Failure::Script(detail)),
        (false, None, Some("output")) => Err(Failure::Output(detail)),
        // Core sent what the runner does not take: a Core and runner of
        // two releases, or a bug.
        (false, None, Some("bad_request")) => Err(Failure::Crashed(format!("it refused the request: {detail}"))),
        _ => Err(not_one()),
    }
}

fn short(detail: &str) -> String {
    detail.chars().take(DETAIL_CHARS).collect()
}

/// A start's failure (design r2 §4.6). A step of the recipe that failed
/// comes back tagged with that step and its errno (`recipe::untag`).
fn spawn_failure(error: &io::Error) -> Failure {
    let Some(code) = error.raw_os_error() else {
        return Failure::Launch(error.to_string());
    };
    if let Some((step, errno)) = recipe::untag(code) {
        return Failure::Launch(format!("{step} failed: {}", io::Error::from_raw_os_error(errno)));
    }
    match rustix::io::Errno::from_raw_os_error(code) {
        rustix::io::Errno::NOENT => Failure::Missing(format!("it went before it could start: {error}")),
        rustix::io::Errno::AGAIN
        | rustix::io::Errno::NOMEM
        | rustix::io::Errno::TXTBSY
        | rustix::io::Errno::MFILE
        | rustix::io::Errno::NFILE => Failure::Busy(error.to_string()),
        _ => Failure::Launch(error.to_string()),
    }
}

/// The launch recipe's steps between fork and exec (design r2 §4.5).
#[cfg(any(all(target_os = "linux", target_env = "gnu"), target_os = "macos"))]
mod recipe {
    use super::OsLimits;
    use std::io;

    /// A failed step's error: this tag, the step and its errno.
    const TAG: i32 = 0x2000_0000;
    const OPEN_FILES: u64 = 8;
    const NICE: libc::c_int = 10;
    /// The bound of descriptors walked one by one where the kernel cannot
    /// mark them all at once.
    const MAX_WALKED: u64 = 1 << 20;

    // NoNewPrivs and OomScore are Linux's steps only.
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    #[derive(Clone, Copy)]
    enum Step {
        Signals = 1,
        Mask,
        NoNewPrivs,
        OomScore,
        Nice,
        AddressSpace,
        Cpu,
        OpenFiles,
        FileSize,
        CoreDump,
        Processes,
        Descriptors,
    }

    const STEPS: [&str; 12] = [
        "resetting signals to their defaults",
        "clearing the signal mask",
        "setting no new privileges",
        "setting the OOM score",
        "setting the nice value",
        "limiting the address space",
        "limiting CPU time",
        "limiting open files",
        "limiting file size",
        "limiting core dumps",
        "limiting processes",
        "closing descriptors at exec",
    ];

    #[cfg(target_os = "linux")]
    type Resource = libc::__rlimit_resource_t;
    #[cfg(target_os = "macos")]
    type Resource = libc::c_int;

    /// Sets the recipe as the command's step before exec.
    pub(super) fn set(command: &mut tokio::process::Command, os: OsLimits) -> Result<(), super::Failure> {
        // SAFETY: `apply` makes only async-signal-safe calls and allocates
        // nothing; it touches only the child between fork and exec.
        unsafe {
            command.pre_exec(move || apply(&os));
        }
        Ok(())
    }

    /// The step and errno of a tagged error.
    pub(super) fn untag(code: i32) -> Option<(&'static str, i32)> {
        if code & !0x00ff_ffff != TAG {
            return None;
        }
        let step = ((code >> 16) & 0xff) as usize;
        Some((STEPS.get(step.checked_sub(1)?)?, code & 0xffff))
    }

    fn failed(step: Step) -> io::Error {
        let errno = io::Error::last_os_error().raw_os_error().unwrap_or(0);
        io::Error::from_raw_os_error(TAG | ((step as i32) << 16) | (errno & 0xffff))
    }

    unsafe fn errno() -> *mut libc::c_int {
        #[cfg(target_os = "linux")]
        return unsafe { libc::__errno_location() };
        #[cfg(target_os = "macos")]
        return unsafe { libc::__error() };
    }

    unsafe fn apply(os: &OsLimits) -> io::Result<()> {
        unsafe {
            // Signals: ignored ones would stay ignored across exec.
            for signal in [libc::SIGALRM, libc::SIGXCPU, libc::SIGTERM, libc::SIGINT, libc::SIGHUP, libc::SIGPIPE] {
                let mut action: libc::sigaction = std::mem::zeroed();
                action.sa_sigaction = libc::SIG_DFL;
                if libc::sigemptyset(&mut action.sa_mask) != 0
                    || libc::sigaction(signal, &action, std::ptr::null_mut()) != 0
                {
                    return Err(failed(Step::Signals));
                }
            }
            let mut none: libc::sigset_t = std::mem::zeroed();
            if libc::sigemptyset(&mut none) != 0
                || libc::sigprocmask(libc::SIG_SETMASK, &none, std::ptr::null_mut()) != 0
            {
                return Err(failed(Step::Mask));
            }
            // The highest descriptor to mark, read before the open-file limit
            // drops to 8.
            let mut files: libc::rlimit = std::mem::zeroed();
            if libc::getrlimit(libc::RLIMIT_NOFILE, &mut files) != 0 {
                return Err(failed(Step::OpenFiles));
            }
            let walked = files.rlim_cur.clamp(1024, MAX_WALKED) as libc::c_int;
            // Linux: no new privileges, and the OOM score written while a
            // descriptor below 8 is still free.
            #[cfg(target_os = "linux")]
            {
                // prctl reads its arguments as unsigned longs, and refuses
                // this option unless the others are 0.
                let (on, unused): (libc::c_ulong, libc::c_ulong) = (1, 0);
                if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, on, unused, unused, unused) != 0 {
                    return Err(failed(Step::NoNewPrivs));
                }
                const SCORE: &[u8] = b"1000";
                let fd = libc::open(c"/proc/self/oom_score_adj".as_ptr(), libc::O_WRONLY | libc::O_CLOEXEC);
                if fd < 0 {
                    return Err(failed(Step::OomScore));
                }
                let written = libc::write(fd, SCORE.as_ptr().cast(), SCORE.len());
                let error = (written != SCORE.len() as isize).then(|| failed(Step::OomScore));
                libc::close(fd);
                if let Some(error) = error {
                    return Err(error);
                }
            }
            // Nice 10, or higher where Core already runs higher: an
            // unprivileged process may not lower it.
            *errno() = 0;
            let nice = libc::getpriority(libc::PRIO_PROCESS, 0);
            if nice == -1 && *errno() != 0 {
                return Err(failed(Step::Nice));
            }
            if nice < NICE && libc::setpriority(libc::PRIO_PROCESS, 0, NICE) != 0 {
                return Err(failed(Step::Nice));
            }
            lower(libc::RLIMIT_AS, os.address_space, os.address_space, Step::AddressSpace)?;
            lower(libc::RLIMIT_CPU, os.cpu_seconds.0, os.cpu_seconds.1, Step::Cpu)?;
            lower(libc::RLIMIT_NOFILE, OPEN_FILES, OPEN_FILES, Step::OpenFiles)?;
            lower(libc::RLIMIT_FSIZE, 0, 0, Step::FileSize)?;
            lower(libc::RLIMIT_CORE, 0, 0, Step::CoreDump)?;
            lower(libc::RLIMIT_NPROC, 0, 0, Step::Processes)?;
            // Every descriptor above 2 closed at exec. Marking them rather
            // than closing them now keeps the pipe on which the runtime
            // learns that exec failed.
            close_at_exec(walked)?;
            // Last: the wall time, which outlives exec and Core.
            libc::alarm(os.wall_seconds.min(u32::MAX as u64) as libc::c_uint);
        }
        Ok(())
    }

    /// Lowers a limit to the smaller of its target and the hard limit now.
    unsafe fn lower(resource: Resource, soft: u64, hard: u64, step: Step) -> io::Result<()> {
        unsafe {
            let mut now: libc::rlimit = std::mem::zeroed();
            if libc::getrlimit(resource, &mut now) != 0 {
                return Err(failed(step));
            }
            let hard = hard.min(now.rlim_max);
            let limit = libc::rlimit { rlim_cur: soft.min(hard), rlim_max: hard };
            if libc::setrlimit(resource, &limit) != 0 {
                return Err(failed(step));
            }
        }
        Ok(())
    }

    unsafe fn close_at_exec(walked: libc::c_int) -> io::Result<()> {
        unsafe {
            #[cfg(target_os = "linux")]
            if libc::syscall(libc::SYS_close_range, 3 as libc::c_uint, libc::c_uint::MAX, libc::CLOSE_RANGE_CLOEXEC) == 0 {
                return Ok(());
            }
            // Before Linux 5.11, and on macOS: one by one.
            for fd in 3..walked {
                let flags = libc::fcntl(fd, libc::F_GETFD);
                if flags >= 0 && flags & libc::FD_CLOEXEC == 0 && libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) != 0 {
                    return Err(failed(Step::Descriptors));
                }
            }
        }
        Ok(())
    }
}

/// No recipe for this platform: nothing is started.
#[cfg(not(any(all(target_os = "linux", target_env = "gnu"), target_os = "macos")))]
mod recipe {
    pub(super) fn set(_: &mut tokio::process::Command, _: super::OsLimits) -> Result<(), super::Failure> {
        Err(super::Failure::Launch("this platform has no launch recipe".into()))
    }

    pub(super) fn untag(_: i32) -> Option<(&'static str, i32)> {
        None
    }
}

/// A test's stand-in: answers in turn, and keeps each request it started,
/// as runner processes would be counted. It has `MAX_CONCURRENT` turns as
/// the runner does (`turns`, which a test may hold), and asks the gate once
/// it has one; a test may hold a run started until it lets it answer
/// (`hold`), and counts the runs dropped before they answered (`dropped`).
#[cfg(test)]
pub(crate) struct FakeRunner {
    pub(crate) ready: std::sync::Mutex<Result<(), Failure>>,
    pub(crate) answers: std::sync::Mutex<std::collections::VecDeque<Result<String, Failure>>>,
    pub(crate) requests: std::sync::Mutex<Vec<Request>>,
    pub(crate) turns: Arc<Semaphore>,
    pub(crate) hold: std::sync::Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
    pub(crate) dropped: Arc<AtomicU64>,
    pub(crate) checks: AtomicU64,
}

#[cfg(test)]
impl FakeRunner {
    pub(crate) fn answering(answers: impl IntoIterator<Item = Result<String, Failure>>) -> Self {
        FakeRunner {
            ready: std::sync::Mutex::new(Ok(())),
            answers: std::sync::Mutex::new(answers.into_iter().collect()),
            requests: std::sync::Mutex::new(Vec::new()),
            turns: Arc::new(Semaphore::new(MAX_CONCURRENT)),
            hold: std::sync::Mutex::new(None),
            dropped: Arc::new(AtomicU64::new(0)),
            checks: AtomicU64::new(0),
        }
    }

    pub(crate) fn launched(&self) -> usize {
        self.requests.lock().unwrap().len()
    }

    /// More answers, in turn.
    pub(crate) fn answer(&self, answers: impl IntoIterator<Item = Result<String, Failure>>) {
        self.answers.lock().unwrap().extend(answers);
    }

    /// Holds the next run started until the sender is used or dropped.
    pub(crate) fn hold_next(&self) -> tokio::sync::oneshot::Sender<()> {
        let (go, wait) = tokio::sync::oneshot::channel();
        *self.hold.lock().unwrap() = Some(wait);
        go
    }
}

/// Counts a fake run dropped before it answered.
#[cfg(test)]
struct Unanswered(Option<Arc<AtomicU64>>);

#[cfg(test)]
impl Drop for Unanswered {
    fn drop(&mut self) {
        if let Some(dropped) = self.0.take() {
            dropped.fetch_add(1, Ordering::SeqCst);
        }
    }
}

#[cfg(test)]
impl Runner for FakeRunner {
    fn check(&self) -> BoxFuture<'_, Result<(), Failure>> {
        self.checks.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move { self.ready.lock().unwrap().clone() })
    }

    fn run<'a>(&'a self, request: &'a Request, gate: Gate<'a>) -> BoxFuture<'a, Result<Option<String>, Failure>> {
        Box::pin(async move {
            let _turn = self.turns.clone().acquire_owned().await.expect("the turns are never closed");
            if !gate.await {
                return Ok(None);
            }
            self.ready.lock().unwrap().clone()?;
            self.requests.lock().unwrap().push(request.clone());
            let mut unanswered = Unanswered(Some(self.dropped.clone()));
            let hold = self.hold.lock().unwrap().take();
            if let Some(hold) = hold {
                let _ = hold.await;
            }
            unanswered.0 = None;
            self.answers.lock().unwrap().pop_front().unwrap_or_else(|| Err(Failure::Crashed("no answer left".into()))).map(Some)
        })
    }
}

#[cfg(test)]
#[path = "runner_tests.rs"]
mod tests;
