//! Jobs on a registered remote Linux machine, over that machine's SSH
//! identity (crate::remote). The machine runs each attempt under its own
//! supervisor (remote_job.py) in a private folder named by job and attempt:
//! its own process group, output ring and outcome.
//!
//! Before anything is started, Core pins the machine that answers (`hello`:
//! an app-specific hash of its machine-id) and records it with the attempt's
//! request digest. It records that the start is being sent before it sends
//! it, and never sends it twice. Every later request names the Workspace,
//! the machine entry, the digest and the pinned machine, so a re-pointed
//! name, another Workspace's record or another command is never taken for
//! this attempt. A start that went unanswered is checked with a fence: if it
//! never arrived, it is refused from then on and the job was not started; if
//! it did, it is that same attempt. Whatever cannot be settled for certain
//! is unknown and keeps its slot.
//!
//! While an SSH machine's attempts hold their slots, its remote session
//! (remote_service, YN-83 S2 PR4) scans their record files and says which
//! changed. A change, or a cancel, is checked at the next pass; an attempt
//! the session covers is otherwise checked every 60 s instead of every 10 s.
//! The session never says what an attempt's state is: only the helper's
//! status answer does, as before, and without the session (it stopped, or
//! never started) every attempt is checked every 10 s.
//!
//! Each SSH machine has its own admission (maxJobs, and its budget when one
//! is set). Declared CPU, RAM and swap go with each attempt, with the
//! machine's mode: the helper holds what the account's systemd user manager
//! can in the attempt's own scope, only where the account lingers, and reads
//! it back; strict starts nothing it cannot hold, limited runs and records
//! what is only declared, and a machine registered before limits (no mode)
//! only records them, as before. GPU admission, pause and artifacts are not
//! available on this executor.
//!
//! Windows on the PC this Core's WSL runs on is the built-in machine
//! `windows`, reached through WSL interop instead of SSH. Its helper speaks
//! the same requests and replies, so everything above holds there too; only
//! how a call reaches the machine differs (see `Machine`).
//!
//! A macOS Core runs its own Jobs the same way, as the built-in machine
//! `mac` (YN-108 M2c): the same helper, run by the Mac's own python3 instead
//! of over SSH, in the limited mode a Mac reached over SSH has (YN-104). They
//! hold this Core's Jobs budget and its maxActive, as local Jobs do on Linux;
//! macOS holds none of their limits.
//!
//! Each attempt lives under a data root on its machine: the absolute folder
//! the helper reports when Core pins the machine (or, pinned by an older
//! Core, the machine's root as configured), recorded before the start is
//! sent and named in every later request. Changing a machine's root, or the
//! default, never loses an attempt or starts it again. An attempt sent
//! before roots were recorded is in the legacy root its Core used.
use super::store::{budget, get, reserved, save};
use super::{changed, Workspace};
use crate::remote_service::{Attempt, Hold, JobsView, Notice, MAX_JOB_ATTEMPTS};
use crate::{model::now, remote::RemoteMachine, store::Store};
use anyhow::{Context, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    process::Stdio,
    sync::{Arc, Weak},
    time::{Duration, Instant},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const HELPER: &str = include_str!("remote_job.py");
/// What an SSH machine is sent for each helper call in the helper's place
/// (YN-280): it runs the copy installed there by its digest, or answers
/// `need_helper`, and installs the helper when asked (jobs_boot.py).
const BOOT: &str = include_str!("jobs_boot.py");

/// The helper's SHA-256: the name of its installed copy on each machine.
pub(super) fn helper_sha256() -> &'static str {
    static SHA: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    SHA.get_or_init(|| format!("{:x}", Sha256::digest(HELPER.as_bytes())))
}

/// The boot for this helper: its digest in place, its module docstring
/// (which only explains it) left out of what is sent.
fn boot_source() -> &'static str {
    static SOURCE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    SOURCE.get_or_init(|| {
        let body = BOOT.strip_prefix("\"\"\"").and_then(|rest| rest.split_once("\"\"\"\n")).map_or(BOOT, |(_, code)| code);
        body.replace("@SHA256@", helper_sha256())
    })
}

/// The boot as the one command an SSH machine runs.
pub(super) fn boot_command() -> &'static str {
    static COMMAND: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    COMMAND.get_or_init(|| format!("python3 -c {}", crate::remote::shell_quote(boot_source())))
}

/// The helper as an install carries it: zlib-compressed, then base64, so the
/// whole install is one JSON line (about 54 KB for 140 KB).
fn packed_helper() -> &'static str {
    static PACKED: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    PACKED.get_or_init(|| {
        use base64::Engine;
        use std::io::Write;
        let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::best());
        encoder.write_all(HELPER.as_bytes()).expect("compressing into memory");
        base64::engine::general_purpose::STANDARD.encode(encoder.finish().expect("compressing into memory"))
    })
}
/// Attempts running at once on one remote machine.
pub(super) const SLOTS: i64 = 2;
/// The ceiling a user may set for a machine's attempts at once: an SSH
/// machine's maxJobs (validated in remote::validate_machine) and Windows'.
pub(super) const MAX_JOBS_RANGE: std::ops::RangeInclusive<u32> = 1..=64;
/// Windows' mode: its Job Object holds every declared limit.
const STRICT: &str = "strict";
/// The mode every attempt on a Mac runs in, whatever its machine saved
/// (YN-104): macOS holds no limit, so strict would refuse every start there.
const LIMITED: &str = "limited";
/// An SSH attempt's mode when its machine has none (registered before limits,
/// or set back to it), or when an older Core reserved it: resources are
/// recorded, nothing is held, and its request carries no limits (digest v1),
/// as before T-108.
const LEGACY: &str = "legacy";
/// How often a remote attempt is checked; a cancellation is acted on at once.
const OBSERVE_EVERY: Duration = Duration::from_secs(10);
/// How often an attempt its machine's session covers is checked (YN-83 S2
/// PR4): the longest wait between asks about an unchanged local attempt
/// (watch.rs RETRY_MAX). A change the session reports is checked at once.
pub(super) const COVERED_EVERY: Duration = Duration::from_secs(60);
const REPLY_LIMIT: u64 = 256 * 1024;
/// The OpenSSH program; tests substitute a stand-in with its conventions.
pub(super) const SSH: &str = "ssh";
/// The built-in machine: Windows on this PC, through WSL interop.
pub(super) const WINDOWS: &str = "windows";
const WINDOWS_NAME: &str = "Windows on this PC";
/// The request/reply protocol the Windows helper must speak (windows_job.cs Protocol).
pub(super) const WINDOWS_PROTOCOL: i64 = 1;
/// Where a release keeps the native Windows Jobs helper, which WSL interop
/// runs as a Windows program: windows_job.cs built with Windows' own .NET
/// Framework compiler (tools/build-windows-helper.py).
const WINDOWS_HELPER: &str = "runtimes/windows-jobs/yuzuno-jobs-helper.exe";
/// The Windows helper's data root for new attempts, unless
/// YUZUNO_WINDOWS_JOBS_ROOT names one (an acceptance run's own folder).
/// Outside %LOCALAPPDATA%\Yuzuno, the desktop app's install folder, so its
/// installer and uninstaller never touch Jobs' records.
const WINDOWS_ROOT: &str = r"%LOCALAPPDATA%\YuzunoData\windows-jobs";
/// The helper's root before roots were recorded, when no
/// YUZUNO_WINDOWS_JOBS_ROOT named one.
pub(crate) const WINDOWS_LEGACY_ROOT: &str = r"%LOCALAPPDATA%\yuzuno-next";
const NO_WINDOWS_HELPER: &str = "this Core has no Windows Jobs helper (its release ships none, or a development Core was not given YUZUNO_WINDOWS_JOBS_HELPER with YUZUNO_WINDOWS_JOBS_HELPER_SHA256)";
/// The built-in machine of a macOS Core: the Mac it runs on (YN-108 M2c).
pub(super) const MAC: &str = "mac";
const MAC_NAME: &str = "This Mac";
/// The folder of the Core's data directory a Mac's attempts live in.
const MAC_ROOT: &str = "local-jobs";
/// Without the Command Line Tools, /usr/bin/python3 is Apple's stand-in,
/// which only offers to install them; it is never run then.
/// Windows' helper has no fetch: its files stay there.
pub(super) const WINDOWS_DOWNLOAD: &str = "This file is on Windows on this PC; Core checks it there and does not copy it, so it cannot be downloaded here";
const NO_MAC_TOOLS: &str = "Jobs on This Mac need the Xcode Command Line Tools, and xcode-select names none (install them with xcode-select --install); without them /usr/bin/python3 is Apple's stand-in, so it was not run";

/// A machine a remote Job runs on, and how a call reaches it.
#[derive(Clone, Debug)]
pub(super) enum Machine {
    /// A registered machine, over its own SSH identity.
    Ssh(RemoteMachine),
    /// Windows on this PC: the native helper through WSL interop, no SSH.
    Windows,
    /// The Mac a macOS Core runs on: the same helper as over SSH, run by its
    /// own python3, with its attempts under `root` (the Core's data folder's
    /// local-jobs).
    Local { root: String },
}

impl Machine {
    pub(super) fn name(&self) -> &str {
        match self {
            Machine::Ssh(machine) => &machine.name,
            Machine::Windows => WINDOWS_NAME,
            Machine::Local { .. } => MAC_NAME,
        }
    }
    /// This Mac, with its attempts in this Core's data folder.
    pub(super) fn local(data: &std::path::Path) -> Machine {
        let data = std::path::absolute(data).unwrap_or_else(|_| data.to_owned());
        Machine::Local { root: data.join(MAC_ROOT).to_string_lossy().into_owned() }
    }
}

/// The programs calls go through; tests substitute stand-ins.
pub(super) struct Programs<'a> {
    pub ssh: &'a str,
    /// None when this Core has no Windows helper.
    pub windows: Option<&'a WindowsHelper>,
    /// The connections SSH calls share (T-163); None: each its own.
    pub mux: Option<&'a super::ssh_mux::Mux>,
    /// What a call to This Mac runs.
    pub mac: MacTools<'a>,
}

/// The python3 a call to This Mac runs the helper with, and the program that
/// says whether the Command Line Tools are there first.
#[derive(Clone, Copy, Debug)]
pub(super) struct MacTools<'a> {
    pub python: &'a str,
    pub xcode_select: &'a str,
}

/// The system's own: never one from PATH.
pub(super) const MAC_TOOLS: MacTools<'static> = MacTools { python: "/usr/bin/python3", xcode_select: "/usr/bin/xcode-select" };

/// The native Windows helper, and the SHA-256 its bytes must have each time
/// it is run.
#[derive(Clone, Debug)]
pub(super) struct WindowsHelper {
    pub path: String,
    pub sha256: String,
    /// Whether WSL interop was on when this was read; off, nothing is run.
    pub interop: bool,
}

/// This Core's Windows helper. A managed release names its own copy and the
/// digest from its signed manifest, or none (both empty); a development Core
/// uses only one given explicitly with its digest. Nothing falls back to a
/// data folder, and nothing is compiled on the spot.
pub(super) fn windows_helper() -> Option<WindowsHelper> {
    configured_helper(std::env::var("YUZUNO_WINDOWS_JOBS_HELPER").ok(), std::env::var("YUZUNO_WINDOWS_JOBS_HELPER_SHA256").ok())
}

/// A path is used only with a well-formed digest to check it against.
pub(super) fn configured_helper(path: Option<String>, sha256: Option<String>) -> Option<WindowsHelper> {
    let path = path.filter(|path| !path.is_empty())?;
    let sha256 = sha256?.to_ascii_lowercase();
    (sha256.len() == 64 && sha256.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| WindowsHelper { path, sha256, interop: windows_available() })
}

/// `YUZUNO_WINDOWS_JOBS_HELPER` and its SHA-256 for a managed release: its
/// own verified copy, or empty when it has none (an older release), which
/// only leaves Windows jobs not started.
pub(super) fn release_windows_helper(release: &crate::updates::package::Bundle) -> (std::path::PathBuf, String) {
    match release.manifest.files.get(WINDOWS_HELPER) {
        Some(asset) => (release.path.join(WINDOWS_HELPER), asset.sha256.clone()),
        None => (std::path::PathBuf::new(), String::new()),
    }
}

impl WindowsHelper {
    /// The helper's bytes as they are now, read before each run: anything
    /// but exactly the trusted file is never run.
    async fn check(&self) -> std::result::Result<(), String> {
        let bytes = tokio::fs::read(&self.path).await.map_err(|error| {
            format!("the Windows Jobs helper cannot be run from this Core's WSL ({}: {error})", self.path)
        })?;
        let actual = format!("{:x}", Sha256::digest(&bytes));
        if actual != self.sha256 {
            return Err(format!(
                "the Windows Jobs helper at {} is not the one this Core trusts (SHA-256 {actual}, expected {}); it was not run",
                self.path, self.sha256));
        }
        Ok(())
    }

    /// A test's stand-in, trusted as it is now.
    #[cfg(test)]
    pub(super) fn trusting(path: &str) -> Self {
        let sha256 = std::fs::read(path).map(|bytes| format!("{:x}", Sha256::digest(&bytes))).unwrap_or_default();
        WindowsHelper { path: path.to_owned(), sha256, interop: true }
    }
}

/// Whether this Core runs in WSL with Windows interop on, so that the
/// built-in Windows machine can be offered at all.
pub(super) fn windows_available() -> bool {
    std::fs::read_to_string("/proc/sys/fs/binfmt_misc/WSLInterop").is_ok_and(|state| state.starts_with("enabled"))
}
/// Replies that show the attempt's record exists on the pinned machine.
const ACKNOWLEDGING: [&str; 7] = ["starting", "running", "stopping", "settling", "lost", "terminal", "unclear"];

/// What one helper call came back with.
#[derive(Debug)]
pub(super) enum Reply {
    Answer(Value),
    /// The helper refused before doing anything (no process was started).
    Refused(String),
    /// No answer: the machine was not reached. Whatever it was asked to do
    /// may or may not have happened.
    NoAnswer(String),
    /// The machine was reached but the helper did not run to an answer
    /// there (a crash, a kill, no reply line): as uncertain as no answer.
    Broken(String),
    /// The machine cannot run the helper at all: no python3 (the shell's 127
    /// or 126), or one too old for it (a SyntaxError). Before anything was
    /// sent this is final; afterwards it is as uncertain as no answer.
    Unusable(String),
}

/// The helper marks its reply line with this and the call's nonce (sent on
/// stdin), so that nothing the account's login scripts print, a forged
/// reply line included, ever passes for a reply.
const REPLY_MARK: &str = "YUZUNO-JOBS-REPLY ";

/// One helper call's outcome from its exit status and output. A reply is
/// exactly one complete line with this call's nonce, and counts only with
/// exit 0 (an answer) or 3 (a refusal); anything else is no answer, or a
/// helper that did not run to an answer there.
pub(super) fn parse_reply(code: Option<i32>, out: &[u8], stderr: &str, nonce: &str) -> Reply {
    let code = match code {
        // OpenSSH exits 255 when it cannot connect or authenticate.
        Some(255) => return Reply::NoAnswer(format!("SSH: {stderr}")),
        None => return Reply::NoAnswer("SSH ended by a signal".into()),
        Some(code) => code,
    };
    framed(code, out, stderr, nonce).unwrap_or_else(|code| match unusable_python(code, stderr) {
        Some(UnusablePython::Missing) => Reply::Unusable(format!("it has no usable python3 ({stderr})")),
        Some(UnusablePython::TooOld) => {
            Reply::Unusable(format!("its python3 is too old for the Jobs helper, which needs 3.6 or newer ({stderr})"))
        }
        Some(UnusablePython::StandIn) => Reply::Unusable(format!(
            "its python3 is Apple's stand-in, which runs nothing until the Command Line Tools are installed (xcode-select --install) ({stderr})")),
        None => Reply::Broken(format!("the helper there exited {code}: {stderr}")),
    })
}

/// Why a machine's python3 cannot run a helper at all.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum UnusablePython {
    Missing,
    TooOld,
    StandIn,
}

/// An exit that says python3 there cannot run the helper, in this order. Jobs
/// asks only for an exit with no reply (not 0 or 3); so does the remote
/// session (remote_service::protocol::classify).
pub(crate) fn unusable_python(code: i32, stderr: &str) -> Option<UnusablePython> {
    match code {
        // The shell's own: python3 not found, or not executable.
        126 | 127 => Some(UnusablePython::Missing),
        // The helper's source does not parse: a python3 older than 3.6.
        1 if stderr.contains("SyntaxError") => Some(UnusablePython::TooOld),
        // A Mac's /usr/bin/python3 without the Command Line Tools is Apple's
        // stand-in, which only asks for them (T-186; from Apple's xcode-select
        // and xcrun messages, not measured on a Mac without the tools).
        _ if stderr.contains("xcode-select") || stderr.contains("xcrun: error") => Some(UnusablePython::StandIn),
        _ => None,
    }
}

/// The same for a call to Windows through WSL interop. There is no SSH:
/// whatever exit comes without a reply is a helper that did not run to an
/// answer, as uncertain as no answer. A helper that cannot be started at
/// all is told apart before (see `call`).
pub(super) fn parse_windows_reply(code: Option<i32>, out: &[u8], stderr: &str, nonce: &str) -> Reply {
    let Some(code) = code else {
        return Reply::NoAnswer("the Windows helper ended by a signal".into());
    };
    framed(code, out, stderr, nonce).unwrap_or_else(|code| Reply::Broken(format!("the helper on Windows exited {code}: {stderr}")))
}

/// The reply in this call's output, or the exit status when there is none
/// to read and the transport decides what that exit means.
fn framed(code: i32, out: &[u8], stderr: &str, nonce: &str) -> std::result::Result<Reply, i32> {
    if out.len() as u64 > REPLY_LIMIT {
        return Ok(Reply::Broken(format!("more than {} KiB of output", REPLY_LIMIT / 1024)));
    }
    let text = String::from_utf8_lossy(out);
    let prefix = format!("{REPLY_MARK}{nonce} ");
    // Only lines that end with a newline: a cut-off last line is no reply.
    let complete = text.rsplit_once('\n').map_or("", |(lines, _)| lines);
    let frames: Vec<&str> = complete.split('\n').filter_map(|line| line.strip_prefix(prefix.as_str())).collect();
    let reply = match frames.as_slice() {
        [one] => serde_json::from_str::<Value>(one).ok().filter(Value::is_object),
        [] => None,
        _ => return Ok(Reply::Broken("more than one reply line".into())),
    };
    match (code, reply) {
        (0, Some(reply)) if reply.get("error").is_none() => Ok(Reply::Answer(reply)),
        (3, Some(reply)) if reply["error"].is_string() => {
            Ok(Reply::Refused(reply["error"].as_str().unwrap_or_default().to_owned()))
        }
        (0 | 3, _) => Ok(Reply::Broken(format!("no reply from the helper there (exit {code}: {stderr})"))),
        _ => Err(code),
    }
}

#[cfg(test)]
pub(super) async fn invoke(program: &str, machine: &RemoteMachine, request: Value) -> Reply {
    call(&Programs { ssh: program, windows: None, mux: None, mac: MAC_TOOLS }, &Machine::Ssh(machine.clone()), request).await
}

/// One helper call on the machine, through its own transport. An SSH
/// machine or This Mac runs the boot (jobs_boot.py), which runs the helper
/// installed under the request's data root by its digest (YN-280). Where it
/// is not installed yet nothing ran: it is installed and the call is made
/// once more.
pub(super) async fn call(programs: &Programs<'_>, machine: &Machine, request: Value) -> Reply {
    let reply = call_once(programs, machine, request.clone()).await;
    if !matches!(&reply, Reply::Answer(answer) if answer["status"] == "need_helper") {
        return reply;
    }
    match install_helper(programs, machine, &request["root"]).await {
        Reply::Answer(done) if done["status"] == "installed" && done["sha256"] == helper_sha256() => {
            call_once(programs, machine, request).await
        }
        Reply::Answer(other) => Reply::Broken(format!("the Jobs helper could not be installed there (it answered {other})")),
        other => other,
    }
}

/// Install this helper under the data root `root` there, written only with
/// this digest: one JSON line, as every call is.
async fn install_helper(programs: &Programs<'_>, machine: &Machine, root: &Value) -> Reply {
    call_once(programs, machine, json!({"installHelper": helper_sha256(), "root": root, "helper": packed_helper()})).await
}

/// One call as sent: the request, one JSON line, on stdin.
async fn call_once(programs: &Programs<'_>, machine: &Machine, mut request: Value) -> Reply {
    if let Machine::Ssh(machine) = machine {
        if let Err(error) = crate::remote::validate_machine(machine) {
            return Reply::Refused(format!("{error:#}"));
        }
    }
    // New for each call; only the helper, which reads it from stdin, can echo it.
    request["replyNonce"] = json!(uuid::Uuid::new_v4().simple().to_string());
    let nonce = request["replyNonce"].as_str().unwrap_or_default().to_owned();
    let Ok(payload) = serde_json::to_vec(&request) else {
        return Reply::Refused("the request could not be encoded".into());
    };
    // Only fixed helper code enters the command; everything variable
    // travels as JSON on stdin. A shared connection is held until the call
    // ends, so it is not closed under it.
    let mut lease = None;
    let mut command = match machine {
        Machine::Ssh(machine) => {
            if let Some(mux) = programs.mux {
                if let Some(destination) = super::ssh_mux::destination(programs.ssh, &machine.target).await {
                    lease = mux.client(programs.ssh, machine, &destination);
                }
            }
            let control = match &lease {
                Some(lease) => crate::remote::Control::Client(&lease.path),
                None => crate::remote::Control::Off,
            };
            let mut command = crate::remote::ssh_with_control(programs.ssh, control);
            command
                .args(["-o", "ClearAllForwardings=yes"])
                .arg(&machine.target)
                .arg(boot_command());
            command
        }
        // The native helper itself, run by WSL interop as a Windows program
        // once its bytes are the trusted ones, with the data root an
        // isolated Core (an acceptance run) names.
        Machine::Windows => {
            let Some(helper) = programs.windows else {
                return Reply::Unusable(NO_WINDOWS_HELPER.into());
            };
            if !helper.interop {
                return Reply::Unusable("WSL interop is off, so this Core cannot run Windows programs".into());
            }
            if let Err(why) = helper.check().await {
                return Reply::Unusable(why);
            }
            let mut command = tokio::process::Command::new(&helper.path);
            // An attempt's own root; hello, which writes nothing, reports
            // the root an acceptance run names.
            if let Some(root) = request["root"].as_str() {
                command.arg("--root").arg(root);
            } else if let Some(root) = std::env::var_os("YUZUNO_WINDOWS_JOBS_ROOT") {
                command.arg("--root").arg(root);
            }
            command
        }
        // The helper itself, run by the Mac's own python3 once the Command
        // Line Tools are there. It gets only what it needs of Core's
        // environment; the command it starts gets only its Job's own.
        Machine::Local { .. } => {
            if !mac_tools_installed(programs.mac.xcode_select).await {
                return Reply::Unusable(NO_MAC_TOOLS.into());
            }
            mac_helper(programs)
        }
    };
    let spawned = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn();
    let mut child = match (spawned, machine) {
        (Ok(child), _) => child,
        // Nothing reached Windows: interop is off, or the file is not executable.
        (Err(error), Machine::Windows) => {
            let path = programs.windows.map_or("", |helper| helper.path.as_str());
            return Reply::Unusable(format!("the Windows Jobs helper cannot be run from this Core's WSL ({path}: {error})"))
        }
        (Err(error), Machine::Ssh(_)) => return Reply::NoAnswer(format!("could not start OpenSSH: {error}")),
        // Nothing ran.
        (Err(error), Machine::Local { .. }) => {
            return Reply::Unusable(format!("{} cannot be run on this Mac: {error}", programs.mac.python))
        }
    };
    let run = async move {
        let mut stdin = child.stdin.take().context("no stdin")?;
        let mut stdout = child.stdout.take().context("no stdout")?.take(REPLY_LIMIT + 1);
        let mut stderr = child.stderr.take().context("no stderr")?.take(8192);
        let (_, out, err) = tokio::try_join!(
            // Moved in, so stdin closes once written: the helper reads to EOF.
            // An SSH that cannot connect exits without reading it; what it
            // printed and its exit status say why, not the pipe it closed.
            async move {
                match stdin.write_all(&payload).await {
                    Ok(()) => stdin.shutdown().await,
                    Err(error) if error.kind() == std::io::ErrorKind::BrokenPipe => Ok(()),
                    Err(error) => Err(error),
                }
            },
            async {
                let mut bytes = Vec::new();
                stdout.read_to_end(&mut bytes).await.map(|_| bytes)
            },
            async {
                let mut bytes = Vec::new();
                stderr.read_to_end(&mut bytes).await.map(|_| bytes)
            },
        )?;
        let status = child.wait().await?;
        Ok::<_, anyhow::Error>((status.code(), out, err))
    };
    let finished = tokio::time::timeout(Duration::from_secs(30), run).await;
    drop(lease);
    match finished {
        Err(_) => Reply::NoAnswer("no answer within 30 seconds".into()),
        Ok(Err(error)) => Reply::NoAnswer(format!("{error:#}")),
        Ok(Ok((code, out, err))) => {
            let stderr = String::from_utf8_lossy(&err).trim().chars().take(500).collect::<String>();
            match machine {
                Machine::Ssh(_) => parse_reply(code, &out, &stderr, &nonce),
                Machine::Windows => parse_windows_reply(code, &out, &stderr, &nonce),
                // Read as over SSH, but no SSH ended it.
                Machine::Local { .. } if code.is_none() => Reply::NoAnswer("the helper on This Mac ended by a signal".into()),
                Machine::Local { .. } => parse_reply(code, &out, &stderr, &nonce),
            }
        }
    }
}

/// Whether xcode-select names the Command Line Tools (or Xcode): it exits 0
/// with their folder, and non-zero, asking nothing, without them.
async fn mac_tools_installed(xcode_select: &str) -> bool {
    let status = tokio::process::Command::new(xcode_select)
        .arg("-p")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .status();
    matches!(tokio::time::timeout(Duration::from_secs(10), status).await, Ok(Ok(status)) if status.success())
}

/// What the attempt runs, as sent to the machine. It also carries the
/// declared resources and the mode: an SSH machine's, taken when its slot was
/// (see reserve_remote), strict on Windows, whose Job Object holds both, and
/// limited on This Mac, which holds neither. The helper holds them or refuses.
pub(super) fn spec(job: &Value) -> Value {
    let mut spec = json!({"argv": job["argv"], "cwd": job["cwd"],
        "env": if job["env"].is_object() { job["env"].clone() } else { json!({}) },
        "timeoutSeconds": job["timeoutSeconds"]});
    let kind = job["executor"]["kind"].as_str();
    let mode = job["executor"]["limitMode"].as_str();
    // An SSH attempt in the legacy mode, or reserved by an older Core (no
    // mode at all), carries no limits. Windows does, unless an older Core
    // already pinned this attempt with the digest of its request without
    // them (v1): the start must match what was pinned.
    let pinned_v1 = kind == Some(WINDOWS) && job["remote"]["digest"].as_str() == Some(digest(&spec).as_str());
    let legacy = kind == Some(SSH) && matches!(mode, None | Some(LEGACY)) || pinned_v1;
    if matches!(kind, Some(SSH | WINDOWS | MAC)) && !legacy {
        let declared = &job["resources"];
        let mode = mode.unwrap_or(if kind == Some(MAC) { LIMITED } else { STRICT });
        spec["limits"] = json!({"mode": mode,
            "cpuMillis": declared["cpuMillis"], "memoryMiB": declared["memoryMiB"], "swapMiB": declared["swapMiB"]});
    }
    // On an SSH machine, Windows or This Mac, the inputs frozen at submit and
    // the declared artifacts go with the start (v3): the supervisor checks
    // the inputs again before the command runs and the artifacts after it exits.
    if matches!(kind, Some(SSH | WINDOWS | MAC)) {
        if let Some(files) = job["snapshot"]["files"].as_array().filter(|files| !files.is_empty()) {
            spec["inputs"] = files
                .iter()
                .map(|f| json!({"path": f["path"], "absolutePath": f["absolutePath"], "sha256": f["sha256"]}))
                .collect();
        }
        if let Some(artifacts) = job["artifacts"].as_array().filter(|artifacts| !artifacts.is_empty()) {
            spec["artifacts"] = artifacts
                .iter()
                .map(|a| json!({"path": a["path"], "format": a["format"].as_str().unwrap_or("bytes"),
                    "minBytes": a["minBytes"].as_u64().unwrap_or(1)}))
                .collect();
        }
    }
    // Declared outputs on an SSH machine or This Mac (v4): files there that
    // its helper streams when one is downloaded, by position (fetch).
    if matches!(kind, Some(SSH | MAC)) {
        if let Some(outputs) = job["outputs"].as_array().filter(|outputs| !outputs.is_empty()) {
            spec["outputs"] = json!(outputs);
        }
    }
    // guardGit on an SSH machine or This Mac (v4): the work tree's state as
    // that machine's helper froze it at submit (null: cwd is in none), which
    // its supervisor reads again before the command runs.
    if git_guarded(job) {
        let mut frozen = job["snapshot"]["git"].clone();
        if let Some(fields) = frozen.as_object_mut() {
            fields.remove("hostId");
        }
        spec["git"] = json!({"frozen": frozen, "guardExclude": job["guardExclude"].as_array().cloned().unwrap_or_default()});
    }
    // A run's stage on an SSH machine or This Mac (v4): the stages it needs,
    // bound at submit, and what their attempts succeeded with, set when the
    // stage was released (runs.rs advance) and checked again by its
    // supervisor before the command runs.
    if remote_stage(job) {
        let list = |key: &str| json!(job[key].as_array().cloned().unwrap_or_default());
        spec["needs"] = json!(job["run"]["needs"].as_array().cloned().unwrap_or_default());
        spec["upstream"] = list("upstream");
        spec["guardChecks"] = list("guardChecks");
    }
    // A GPU request on an SSH machine (v4, YN-83 S2 PR6): the request, and
    // once its slot was taken the devices reserved there (reserve_remote),
    // by UUID; its supervisor gives the command those and only those.
    if kind == Some(SSH) {
        if let Some(gpu) = job["gpu"].as_object() {
            let reserved = job["gpuReservation"].as_array().map(|held| held.iter().map(|d| d["uuid"].clone()).collect::<Vec<_>>());
            spec["gpu"] = json!({"count": gpu.get("count").cloned().unwrap_or(json!(1)), "memoryMiB": gpu.get("memoryMiB"),
                "mode": gpu.get("mode").cloned().unwrap_or(json!("exclusive")),
                "devices": gpu.get("devices").cloned().unwrap_or(json!([])), "reserved": reserved});
        }
    }
    // Stop at a checkpoint on an SSH machine (v5, YN-280): how its command
    // saves and exits, and the verified checkpoint a resumed attempt
    // continues from, which its supervisor checks again before it runs.
    if kind == Some(SSH) {
        if let Some(checkpoint) = job["checkpoint"].as_object() {
            spec["checkpoint"] = json!({"signal": checkpoint.get("signal").cloned().unwrap_or(json!("SIGTERM")),
                "graceSeconds": checkpoint.get("graceSeconds"), "stoppedExitCode": checkpoint.get("stoppedExitCode")});
        }
        if let Some(from) = job["checkpointFrom"].as_object() {
            let files: Vec<Value> = from.get("files").and_then(Value::as_array).into_iter().flatten()
                .map(|file| json!({"path": file["path"], "sha256": file["sha256"]}))
                .collect();
            spec["checkpointFrom"] = json!({"jobId": from.get("jobId"), "attempt": from.get("attempt"), "dir": from.get("dir"),
                "manifestSha256": from.get("manifestSha256"), "files": files});
        }
    }
    spec
}

/// A run's stage on an SSH machine or This Mac (YN-83 S2).
fn remote_stage(job: &Value) -> bool {
    matches!(job["executor"]["kind"].as_str(), Some(SSH | MAC)) && job["run"].is_object()
}

/// Whether the attempt's start carries the Git guard: guardGit on an SSH
/// machine or This Mac, which only a Core with it accepts (Windows refuses
/// it at submit).
fn git_guarded(job: &Value) -> bool {
    matches!(job["executor"]["kind"].as_str(), Some(SSH | MAC)) && job["guardGit"] == true
}

/// A job with inputs or artifacts (a v3 request) is bound when it is
/// submitted: its digest, with the mode its limits take, is recorded then and
/// marked `prebound` (store.rs new_job). A Core from before inputs and
/// artifacts never starts it with its own, shorter request, even after a
/// rollback while it is queued: it records a digest only where none is
/// (remote_note never replaces one), and the machine refuses a start whose
/// request does not match the digest it carries, before writing anything.
/// Jobs without inputs or artifacts are pinned at their start as before. A
/// guardGit job (v4) is bound the same way: a Core from before it would
/// send no Git state, and the helper refuses that start.
pub(super) fn prebind(job: &mut Value, mode: Option<String>) {
    let nonempty = |value: &Value| value.as_array().is_some_and(|items| !items.is_empty());
    let kind = job["executor"]["kind"].as_str();
    let v5 = kind == Some(SSH) && (job["checkpoint"].is_object() || job["checkpointFrom"].is_object());
    let v4 = v5 || git_guarded(job) || remote_stage(job) || matches!(kind, Some(SSH | MAC)) && nonempty(&job["outputs"])
        || kind == Some(SSH) && job["gpu"].is_object();
    if !matches!(kind, Some(SSH | WINDOWS | MAC)) || !(v4 || nonempty(&job["snapshot"]["files"]) || nonempty(&job["artifacts"])) {
        return;
    }
    if kind == Some(SSH) {
        job["executor"]["limitMode"] = json!(mode.unwrap_or_else(|| LEGACY.to_owned()));
    }
    let request = if v5 { "v5" } else if v4 { "v4" } else { "v3" };
    job["remote"] = json!({"digest": digest(&spec(job)), "prebound": {"at": now(), "request": request}});
}

/// An SSH attempt whose machine named macOS at its hello runs in the limited
/// mode, whatever mode it was bound with (YN-104): macOS has no cgroup, so
/// strict would refuse every start there and record-only holds the same
/// nothing. Called while nothing has been sent (remote_note). The mode it was
/// bound with stays beside it (limitModeSaved), as the machine's own setting
/// does, and its digest is that of the request now sent. Only the mode may
/// differ: a recorded digest that is not this request's in the mode it was
/// bound with (a prebound request changed since) is left as it is, and
/// launch refuses that start as before.
fn run_limited_on_a_mac(job: &mut Value) {
    let saved = job["executor"]["limitMode"].as_str().unwrap_or(LEGACY).to_owned();
    if saved == LIMITED || job["remote"]["digest"].as_str() != Some(digest(&spec(job)).as_str()) {
        return;
    }
    job["executor"]["limitModeSaved"] = json!(saved);
    job["executor"]["limitMode"] = json!(LIMITED);
    job["remote"]["digest"] = json!(digest(&spec(job)));
}

/// The request digest, encoded without ambiguity exactly as the helper
/// does; the helper refuses a start whose command does not match it. A spec
/// with limits is v2 and binds them too; one with frozen inputs or declared
/// artifacts is v3 and binds those as well; one with git, outputs, needs or
/// gpu (YN-83 S2) is v4: v3's fields and those four, each named and "none"
/// when absent; one with a checkpoint or resuming from one (YN-280) is v5:
/// v4's fields and those two. An attempt recorded with an earlier version
/// keeps the digest it was recorded with: v1 to v4 are unchanged.
pub(super) fn digest(spec: &Value) -> String {
    fn put(hash: &mut Sha256, text: &str) {
        hash.update(format!("{}:", text.len()).as_bytes());
        hash.update(text.as_bytes());
        hash.update(b",");
    }
    let limits = spec.get("limits").filter(|limits| !limits.is_null());
    let present = |key: &str| spec.get(key).is_some_and(|value| !value.is_null());
    let v5 = present("checkpoint") || present("checkpointFrom");
    let v4 = v5 || V4_FIELDS.iter().any(|key| present(key));
    // None or empty: no inputs or artifacts, so v1 or v2 exactly as before.
    let nonempty = |key: &str| spec[key].as_array().is_some_and(|items| !items.is_empty());
    let v3 = v4 || nonempty("inputs") || nonempty("artifacts");
    let mut hash = Sha256::new();
    put(&mut hash, match (v4, v3, limits.is_some()) {
        (true, _, _) if v5 => "yuzuno-remote-job-v5",
        (true, _, _) => "yuzuno-remote-job-v4",
        (false, true, _) => "yuzuno-remote-job-v3",
        (false, false, true) => "yuzuno-remote-job-v2",
        (false, false, false) => "yuzuno-remote-job-v1",
    });
    let argv = spec["argv"].as_array().map(Vec::as_slice).unwrap_or_default();
    put(&mut hash, &argv.len().to_string());
    for item in argv {
        put(&mut hash, item.as_str().unwrap_or_default());
    }
    put(&mut hash, spec["cwd"].as_str().unwrap_or_default());
    let env: BTreeMap<&str, &str> = spec["env"]
        .as_object()
        .into_iter()
        .flatten()
        .map(|(key, value)| (key.as_str(), value.as_str().unwrap_or_default()))
        .collect();
    put(&mut hash, &env.len().to_string());
    for (key, value) in env {
        put(&mut hash, key);
        put(&mut hash, value);
    }
    put(&mut hash, &spec["timeoutSeconds"].as_i64().unwrap_or_default().to_string());
    if v3 {
        put(&mut hash, if limits.is_some() { "limits" } else { "no limits" });
    }
    if let Some(limits) = limits {
        put(&mut hash, limits["mode"].as_str().unwrap_or_default());
        for key in ["cpuMillis", "memoryMiB", "swapMiB"] {
            put(&mut hash, &limits[key].as_i64().unwrap_or_default().to_string());
        }
    }
    if v3 {
        let empty = Vec::new();
        let inputs = spec["inputs"].as_array().unwrap_or(&empty);
        put(&mut hash, &inputs.len().to_string());
        for item in inputs {
            for key in ["path", "absolutePath", "sha256"] {
                put(&mut hash, item[key].as_str().unwrap_or_default());
            }
        }
        let artifacts = spec["artifacts"].as_array().unwrap_or(&empty);
        put(&mut hash, &artifacts.len().to_string());
        for item in artifacts {
            put(&mut hash, item["path"].as_str().unwrap_or_default());
            put(&mut hash, item["format"].as_str().unwrap_or_default());
            put(&mut hash, &item["minBytes"].as_u64().unwrap_or_default().to_string());
        }
    }
    if v4 {
        let git = spec.get("git").filter(|git| !git.is_null());
        let frozen = git.map(|git| &git["frozen"]).filter(|frozen| !frozen.is_null());
        put(&mut hash, "git");
        put(&mut hash, match (git, frozen) {
            (None, _) => "none",
            (Some(_), None) => "no work tree",
            (Some(_), Some(_)) => "work tree",
        });
        if let Some(frozen) = frozen {
            for key in ["root", "head", "statusSha256"] {
                put(&mut hash, frozen[key].as_str().unwrap_or_default());
            }
            match frozen["guardPaths"].as_array() {
                None => put(&mut hash, "whole work tree"),
                Some(objects) => {
                    put(&mut hash, &objects.len().to_string());
                    for item in objects {
                        for key in ["path", "object", "type"] {
                            put(&mut hash, item[key].as_str().unwrap_or_default());
                        }
                    }
                }
            }
        }
        if let Some(git) = git {
            let exclude = git["guardExclude"].as_array().map(Vec::as_slice).unwrap_or_default();
            put(&mut hash, &exclude.len().to_string());
            for path in exclude {
                put(&mut hash, path.as_str().unwrap_or_default());
            }
        }
        // A list of names by count, or "none": declared outputs (downloaded
        // from there) and a run's stage needs (YN-83 S2).
        for key in &V4_FIELDS[1..3] {
            put(&mut hash, key);
            match spec.get(*key).and_then(Value::as_array) {
                None => put(&mut hash, "none"),
                Some(items) => {
                    put(&mut hash, &items.len().to_string());
                    for item in items {
                        put(&mut hash, item.as_str().unwrap_or_default());
                    }
                }
            }
        }
        // A GPU request (PR6): count, memory, mode and named devices, then
        // the devices reserved for it, or "unreserved" before its slot.
        put(&mut hash, "gpu");
        match spec.get("gpu").filter(|gpu| gpu.is_object()) {
            None => put(&mut hash, "none"),
            Some(gpu) => {
                put(&mut hash, &gpu["count"].as_u64().unwrap_or_default().to_string());
                put(&mut hash, &gpu["memoryMiB"].as_u64().unwrap_or_default().to_string());
                put(&mut hash, gpu["mode"].as_str().unwrap_or_default());
                for list in [&gpu["devices"], &gpu["reserved"]] {
                    match list.as_array() {
                        None => put(&mut hash, "unreserved"),
                        Some(items) => {
                            put(&mut hash, &items.len().to_string());
                            for item in items {
                                put(&mut hash, item.as_str().unwrap_or_default());
                            }
                        }
                    }
                }
            }
        }
    }
    if v5 {
        // The declared checkpoint, then the one it resumes from, or "none".
        put(&mut hash, "checkpoint");
        match spec.get("checkpoint").filter(|checkpoint| checkpoint.is_object()) {
            None => put(&mut hash, "none"),
            Some(checkpoint) => {
                put(&mut hash, checkpoint["signal"].as_str().unwrap_or_default());
                put(&mut hash, &checkpoint["graceSeconds"].as_i64().unwrap_or_default().to_string());
                put(&mut hash, &checkpoint["stoppedExitCode"].as_i64().unwrap_or_default().to_string());
            }
        }
        put(&mut hash, "checkpointFrom");
        match spec.get("checkpointFrom").filter(|from| from.is_object()) {
            None => put(&mut hash, "none"),
            Some(from) => {
                for key in ["jobId", "attempt", "dir", "manifestSha256"] {
                    put(&mut hash, from[key].as_str().unwrap_or_default());
                }
                let files = from["files"].as_array().map(Vec::as_slice).unwrap_or_default();
                put(&mut hash, &files.len().to_string());
                for file in files {
                    put(&mut hash, file["path"].as_str().unwrap_or_default());
                    put(&mut hash, file["sha256"].as_str().unwrap_or_default());
                }
            }
        }
    }
    format!("{:x}", hash.finalize())
}

/// What makes a start v4 (YN-83 S2), in the order its digest binds them.
const V4_FIELDS: [&str; 4] = ["git", "outputs", "needs", "gpu"];

/// A request about this attempt, bound to everything that names it.
fn bound(job: &Value, workspace: &str, action: &str) -> Value {
    json!({"action": action, "jobId": job["id"], "attempt": job["attempt"], "workspaceKey": workspace,
        "machineId": job["executor"]["machineId"], "digest": job["remote"]["digest"],
        "expectHost": job["remote"]["hostId"], "root": attempt_root(job)})
}

#[cfg(test)]
pub(super) fn bound_for_tests(job: &Value, workspace: &str, action: &str) -> Value {
    bound(job, workspace, action)
}

/// The data root this attempt was sent to: recorded with its start, or, for
/// one sent before roots were recorded, the root its Core used then.
pub(super) fn attempt_root(job: &Value) -> Value {
    match job["remote"]["root"].as_str() {
        Some(root) => json!(root),
        None if job["executor"]["kind"] == "windows" => json!(windows_named_root().unwrap_or_else(|| WINDOWS_LEGACY_ROOT.into())),
        // Recorded with every start on This Mac, which has no older root:
        // none, which the helper refuses, before one was sent.
        None if job["executor"]["kind"] == MAC => Value::Null,
        None => json!(crate::remote::LEGACY_ROOT),
    }
}

/// The data root a start on this machine goes to now.
fn new_root(machine: &Machine) -> String {
    match machine {
        Machine::Ssh(machine) => machine.root().to_owned(),
        Machine::Windows => windows_named_root().unwrap_or_else(|| WINDOWS_ROOT.to_owned()),
        Machine::Local { root } => root.clone(),
    }
}

/// The absolute root a hello reported, if it is one Core can name again:
/// plain names (remote::validate_root), a local Windows drive folder, or on
/// This Mac the one Core named (its data folder may have spaces).
fn pinned_root(machine: &Machine, reply: &Value) -> Option<String> {
    match machine {
        Machine::Ssh(_) => reply["root"].as_str()
            .filter(|root| root.starts_with('/') && crate::remote::validate_root(root).is_ok())
            .map(str::to_owned),
        Machine::Windows => reply["dataRoot"].as_str()
            .filter(|root| {
                let bytes = root.as_bytes();
                root.len() <= 240 && bytes.len() > 3 && bytes[0].is_ascii_alphabetic() && &bytes[1..3] == b":\\"
                    && !root.chars().any(|c| c.is_control() || "\"<>|?*".contains(c))
            })
            .map(str::to_owned),
        Machine::Local { root } => (reply["root"].as_str() == Some(root.as_str())).then(|| root.clone()),
    }
}

fn windows_named_root() -> Option<String> {
    std::env::var("YUZUNO_WINDOWS_JOBS_ROOT").ok().filter(|root| !root.is_empty())
}

fn machine_name(job: &Value) -> String {
    job["executor"]["machineName"].as_str().unwrap_or("the remote machine").to_owned()
}

/// A reply from any machine but the pinned one is that machine's answer,
/// never this attempt's.
fn from_pinned(job: &Value, mut reply: Value) -> Value {
    if reply["hostId"] != job["remote"]["hostId"] {
        reply["status"] = json!("other_host");
    }
    reply
}

/// What holds the attempt's declared resources there, in a few words, from
/// the limits its helper froze when it started it. An attempt started
/// without them (by an older Core) has its CPU and RAM only declared.
fn limits_said(job: &Value, started: &Value) -> String {
    let limits = &started["limits"];
    let windows = job["executor"]["kind"] == WINDOWS;
    if !limits.is_object() {
        return if !windows && matches!(job["executor"]["limitMode"].as_str(), None | Some(LEGACY)) {
            "declared CPU and RAM are recorded, not enforced there: this machine keeps the record-only mode it had \
             before limits (choose strict or limited for it on the Machines page)".into()
        } else {
            "declared CPU and RAM are not enforced there".into()
        };
    }
    let memory = match (limits["memory"] == "limited", windows) {
        (true, true) => format!("committed memory held at {} MiB by its Job Object", limits["memoryMiB"]),
        // Swap is held with memory unless the kernel there does not account it.
        (true, false) if limits["swap"] == "declared" => format!(
            "memory held at {} MiB in its own systemd scope, swap declared only (that kernel does not account it)",
            limits["memoryMiB"]),
        (true, false) => format!("memory held at {} MiB in its own systemd scope", limits["memoryMiB"]),
        (false, _) => "memory declared only, not limited".to_owned(),
    };
    let cpu = if limits["cpu"] == "limited" {
        format!("CPU held at {} mCPU", limits["cpuMillis"])
    } else {
        "CPU declared only, not limited".to_owned()
    };
    let mut said = format!("{memory}; {cpu}");
    let scoped = limits["memory"] == "limited" || limits["cpu"] == "limited";
    if !scoped && job["remote"]["platform"] == "Darwin" {
        said.push_str("; macOS holds no CPU or RAM limit (it has no cgroup): they are reserved for this Core's admission and recorded only");
    }
    // Bound strict or record-only, it runs limited on a Mac (run_limited_on_a_mac).
    if let Some(saved) = job["executor"]["limitModeSaved"].as_str() {
        let saved = if saved == LEGACY { "record-only" } else { saved };
        said.push_str(&format!(
            "; it runs in the limited mode, as every attempt on macOS does: {}'s saved mode ({saved}) applies on Linux only",
            machine_name(job)));
    }
    // limited holds nothing in a scope of a user manager that may stop; the
    // helper's own caveat says when that, not a missing controller, is why.
    let unlingering = limits["caveats"].as_array().is_some_and(|caveats| {
        caveats.iter().any(|caveat| caveat.as_str().is_some_and(|text| text.contains("this account does not linger")))
    });
    if !windows && !scoped && unlingering {
        said.push_str("; nothing is held in a scope because this account does not linger");
    }
    said
}

/// Evidence for a reply about this attempt, or None while it is settling.
pub(super) fn evidence(job: &Value, reply: &Value) -> Option<Value> {
    let name = machine_name(job);
    let base = |status: &str, reason: String| {
        json!({"jobId": job["id"], "attempt": job["attempt"], "status": status, "reason": reason, "evidence": reply})
    };
    let detail = reply["reason"].as_str().unwrap_or_default();
    // What holds the attempt's processes there, as a whole and in short.
    let (group, short) = if job["executor"]["kind"] == "windows" { ("Job Object", "Job Object") } else { ("process group", "group") };
    match reply["status"].as_str().unwrap_or_default() {
        "running" | "stopping" if job["executor"]["kind"] == "windows" => {
            let started = &reply["started"];
            let mut value = base("running", format!(
                "Running on {name} in its own Job Object (process {}); {}", started["pid"], limits_said(job, started)));
            value["started"] = json!({"at": started["startedAtUnix"], "pid": started["pid"], "jobObject": started["jobObject"],
                "bootId": started["bootId"], "limits": started["limits"]});
            Some(value)
        }
        "running" | "stopping" => {
            let started = &reply["started"];
            let mut value = base("running", format!(
                "Running on {name} in its own process group ({}); {}", started["pgid"], limits_said(job, started)));
            value["started"] = json!({"at": started["startedAtUnix"], "pgid": started["pgid"], "bootId": started["bootId"],
                "limits": started["limits"]});
            Some(value)
        }
        "terminal" => {
            let result = &reply["result"];
            let mut value = base(result["status"].as_str().unwrap_or("unknown"),
                result["reason"].as_str().unwrap_or_default().to_owned());
            value["finishedAtUnix"] = result["finishedAtUnix"].clone();
            // With guardPaths, what the start's check found there, as local
            // jobs record it (provenance reads result.guard).
            if let Some(guard) = result.get("guard").filter(|guard| guard.is_object()) {
                value["guard"] = guard.clone();
            }
            // With guardGit, what the check again at exit found there, as
            // local jobs carry it (YN-194): mail, list and provenance read it.
            if let Some(exit) = result.get("guardAtExit").filter(|exit| exit.is_object()) {
                value["guardAtExit"] = exit.clone();
            }
            // A stop at a checkpoint, as its supervisor checked what the
            // command left (YN-280): read by checkpoint.rs settle and resume,
            // as a local job's wrapper's check is.
            if let Some(checkpoint) = result.get("checkpoint").filter(|checkpoint| checkpoint.is_object()) {
                value["checkpoint"] = checkpoint.clone();
                value["checkpointOn"] = json!({"machineId": job["executor"]["machineId"], "name": name,
                    "hostId": job["remote"]["hostId"]});
            }
            // Checked on that machine after a clean exit, as for local jobs;
            // absent when they were not checked (a failure, a cancel).
            if let Some(artifacts) = result.get("artifacts") {
                value["artifacts"] = artifacts.clone();
                value["artifactsOn"] = json!({"machineId": job["executor"]["machineId"], "name": name,
                    "hostId": job["remote"]["hostId"]});
            }
            // A terminal reply too long for one reply carries each artifact's
            // check without its paths (remote_job.py within_frame). Each
            // declared path comes back from this job by its index, when its
            // SHA-256 is the one the machine sent (the digest binds the order);
            // the absolute paths stay, with the whole check, in the attempt's
            // artifacts.json there, which the job names, as its reason does.
            if let Some(omitted) = result.get("artifactsOmitted").filter(|omitted| omitted.is_object()) {
                let unmatched = restore_paths(job, &mut value["artifacts"]);
                let record = format!("{}/jobs/{}/{}/{}", attempt_root(job).as_str().unwrap_or_default(),
                    job["id"].as_str().unwrap_or_default(), job["attempt"].as_str().unwrap_or_default(),
                    omitted["record"].as_str().unwrap_or("artifacts.json"));
                let count = omitted["count"].as_u64().unwrap_or_default();
                let mut said = format!(
                    "{}; its reply would have been {} bytes, more than one reply carries, so {name} reported its {count} artifact check(s) without their paths: each check is as shown, and the absolute paths, with the whole check, stay in {record} there",
                    value["reason"].as_str().unwrap_or_default(), omitted["replyBytes"]);
                if unmatched > 0 {
                    said.push_str(&format!("; {unmatched} check(s) did not match a declared artifact and are shown without a path"));
                }
                value["reason"] = json!(said);
                value["artifactsOmitted"] = json!({"fields": omitted["fields"], "count": count, "replyBytes": omitted["replyBytes"],
                    "unmatched": unmatched, "record": record, "machine": name});
            }
            if let Some(started) = reply["started"].as_object() {
                value["started"] = if job["executor"]["kind"] == "windows" {
                    json!({"at": started.get("startedAtUnix"), "pid": started.get("pid"), "jobObject": started.get("jobObject"),
                        "limits": started.get("limits")})
                } else {
                    json!({"at": started.get("startedAtUnix"), "pgid": started.get("pgid"), "limits": started.get("limits")})
                };
            }
            Some(value)
        }
        "lost" => Some(base("unknown", format!(
            "The supervisor of this attempt on {name} is gone without an outcome; {}. Its slot stays held: cancel to stop what is left and release it.",
            match (reply["leaderAlive"] == true, reply["processes"].as_i64().unwrap_or_default()) {
                (true, _) => "its command is still running".to_owned(),
                (false, 0) => format!("nothing of its {group} is left, but its exit status was not recorded"),
                (false, n) => format!("its command has exited but {n} process(es) of its {short} are still running"),
            }))),
        "other_host" => Some(base("unknown", format!(
            "{name} now reaches a different machine than the one this attempt was started on, so it cannot be checked or stopped from here. Its state is unknown and its slot stays held until {name} reaches that machine again."))),
        "conflict" => Some(base("unknown", format!(
            "The attempt with this ID on {name} belongs to another request ({detail}); this job's state is unknown and its slot stays held."))),
        "unclear" => Some(base("unknown", format!(
            "This attempt's record on {name} is unclear ({detail}); its state is unknown and its slot stays held."))),
        // A fence never settles an attempt the machine had acknowledged.
        "absent" | "fenced" if job["remote"]["acknowledged"] == true => Some(base("unknown", format!(
            "This attempt's folder on {name} is gone although the machine had acknowledged it; its outcome is unknown and its slot stays held."))),
        "absent" => Some(base("unknown", format!(
            "This attempt's record on {name} is missing; its outcome is unknown and its slot stays held."))),
        "fenced" if job["cancelRequestedAt"].is_string() => {
            Some(base("cancelled", format!("Cancelled before it started on {name}; nothing was started there")))
        }
        "fenced" => Some(base("rejected", format!(
            "Not started on {name}: the start never reached it, and a late arrival is now refused. No process was created; submit again with a new requestId to retry."))),
        // starting, settling, busy: the next check settles it.
        _ => None,
    }
}

/// Puts each declared artifact's path back into a check that came without it,
/// by its index, when the SHA-256 of the declared path is the one the machine
/// sent; the number of checks it could not match.
fn restore_paths(job: &Value, artifacts: &mut Value) -> usize {
    let declared = job["artifacts"].as_array().cloned().unwrap_or_default();
    let mut unmatched = 0;
    for check in artifacts.as_array_mut().into_iter().flatten() {
        let path = check["index"].as_u64().and_then(|index| declared.get(index as usize)).and_then(|a| a["path"].as_str());
        match path {
            Some(path) if check["pathSha256"].as_str() == Some(format!("{:x}", Sha256::digest(path.as_bytes())).as_str()) => {
                check["path"] = json!(path);
            }
            _ => unmatched += 1,
        }
    }
    unmatched
}

fn unanswered(job: &Value, error: &str) -> Value {
    // A stable reason: an unreachable machine is told once, not every check.
    json!({"jobId": job["id"], "attempt": job["attempt"], "status": "unknown",
        "reason": format!("{} did not answer; this attempt's state there is unknown and its slot stays held. Core checks the same attempt again when the machine answers and never starts it twice.", machine_name(job)),
        "evidence": {"coreObservation": true, "error": error}})
}

impl Store {
    /// Remote jobs that hold a slot or wait for one, oldest first.
    pub(super) fn remote_jobs(&self) -> Result<Vec<Value>> {
        let db = self.db.read()?;
        let mut q = db.prepare(
            "SELECT id FROM local_jobs WHERE (reserved=1 OR status='queued')
             AND json_extract(data,'$.executor.kind') IN ('ssh','windows','mac') ORDER BY seq",
        )?;
        let ids = q.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
        ids.iter().map(|id| get(&db, id)).collect()
    }
    /// The platform this machine's newest attempt was started on, as its
    /// helper named it at hello (T-186); None before any attempt reached it.
    pub(super) fn machine_platform(&self, machine_id: &str) -> Result<Option<String>> {
        use rusqlite::OptionalExtension;
        let db = self.db.read()?;
        let mut q = db.prepare(
            "SELECT json_extract(data,'$.remote.platform') FROM local_jobs
             WHERE json_extract(data,'$.executor.machineId')=?1 AND json_extract(data,'$.remote.platform') IS NOT NULL
             ORDER BY seq DESC LIMIT 1",
        )?;
        Ok(q.query_row([machine_id], |r| r.get::<_, String>(0)).optional()?)
    }
    /// The platform each SSH machine's newest attempt was started on, by the
    /// machine and the SSH destination the attempt was accepted for (YN-104):
    /// what the Machines page shows a machine as when no check says
    /// (machines::known_platform).
    pub(crate) fn attempt_platforms(&self) -> Result<std::collections::HashMap<(String, String), String>> {
        let db = self.db.read()?;
        let mut q = db.prepare(
            "SELECT json_extract(data,'$.executor.machineId'), json_extract(data,'$.machine.target'),
                    json_extract(data,'$.remote.platform') FROM local_jobs
             WHERE json_extract(data,'$.executor.kind')='ssh' AND json_extract(data,'$.remote.platform') IS NOT NULL
             ORDER BY seq DESC",
        )?;
        let rows = q.query_map([], |r| {
            Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, String>(2)?))
        })?;
        let mut newest = std::collections::HashMap::new();
        for row in rows {
            if let (Some(id), Some(target), platform) = row? {
                newest.entry((id, target)).or_insert(platform);
            }
        }
        Ok(newest)
    }
    /// Take a slot on the job's machine for this queued remote job, or say
    /// why it waits. The attempt is bound to its slot before it is started.
    pub(super) fn reserve_remote(&self, id: &str) -> Result<Option<Value>> {
        let mut db = self.db.write()?;
        let tx = db.transaction()?;
        let mut job = get(&tx, id)?;
        if job["status"] != "queued" || !matches!(job["executor"]["kind"].as_str(), Some(SSH | WINDOWS | MAC)) {
            return Ok(None);
        }
        let machine = job["executor"]["machineId"].as_str().context("Missing machine")?.to_owned();
        let mac = job["executor"]["kind"] == MAC;
        // This Mac's attempts are this host's Jobs: they take its maxActive
        // slots, as local Jobs do on Linux.
        let used: i64 = if mac {
            super::store::reserved(&tx)?.1 as i64
        } else {
            tx.query_row(
                "SELECT COUNT(*) FROM local_jobs WHERE reserved=1 AND json_extract(data,'$.executor.machineId')=?1",
                [&machine],
                |r| r.get(0),
            )?
        };
        // An SSH machine as registered now: its ceiling, budget and mode apply
        // to each attempt that takes a slot from here on. Windows has its own
        // ceiling, set in this host's Jobs settings, beside the shared budget.
        let settings = if job["executor"]["kind"] == SSH { machine_settings(&tx, &machine)? } else { None };
        let ceiling = if mac {
            super::store::max_active(&tx)? as i64
        } else if job["executor"]["kind"] == WINDOWS {
            super::store::windows_max_jobs(&tx)?.map_or(SLOTS, i64::from)
        } else {
            settings.as_ref().and_then(|m| m.max_jobs).map_or(SLOTS, i64::from)
        };
        let need: super::Resources = serde_json::from_value(job["reservation"].clone())?;
        let mut wait = None;
        if used >= ceiling {
            wait = Some(if mac {
                format!("Waiting for a slot on {}: {used} of its {ceiling} Jobs at once (maxActive) in use", machine_name(&job))
            } else {
                format!("Waiting for a slot on {}: {used} of {ceiling} in use", machine_name(&job))
            });
        } else if mac {
            // This Core's own Jobs budget, held by its attempts there: only
            // for admission, since macOS holds none of it.
            let limit = budget(&tx, None)?;
            let (taken, _) = reserved(&tx)?;
            let free = limit.available(&taken);
            if !need.fits(&limit) {
                wait = Some(format!(
                    "Cannot start under this Mac's Jobs budget: needs {} mCPU / {} MiB RAM / {} MiB swap including its supervisor, more than the whole budget of {} mCPU / {} MiB RAM / {} MiB swap. Raise the budget or cancel this job",
                    need.cpu_millis, need.memory_mi_b, need.swap_mi_b, limit.cpu_millis, limit.memory_mi_b, limit.swap_mi_b));
            } else if !need.fits(&free) {
                wait = Some(format!(
                    "Waiting for this Mac's Jobs budget: needs {} mCPU / {} MiB RAM / {} MiB swap including its supervisor; {} mCPU / {} MiB RAM / {} MiB swap free",
                    need.cpu_millis, need.memory_mi_b, need.swap_mi_b, free.cpu_millis, free.memory_mi_b, free.swap_mi_b));
            }
        } else if job["executor"]["kind"] == WINDOWS {
            // Windows on this PC is the same physical machine as this host:
            // its jobs hold this host's budget beside the Linux jobs.
            let limit = budget(&tx, None)?;
            let (taken, _) = reserved(&tx)?;
            let free = limit.available(&taken);
            if !need.fits(&limit) {
                // Queued before submissions were checked against this budget
                // (an older Core), or the budget was lowered since: it waits
                // with the reason, not silently.
                wait = Some(format!(
                    "Cannot start under this PC's Jobs budget, which its Linux and Windows jobs share: needs {} mCPU / {} MiB RAM / {} MiB swap including collector, more than the whole budget of {} mCPU / {} MiB RAM / {} MiB swap. Raise the budget or cancel this job",
                    need.cpu_millis, need.memory_mi_b, need.swap_mi_b, limit.cpu_millis, limit.memory_mi_b, limit.swap_mi_b));
            } else if !need.fits(&free) {
                wait = Some(format!(
                    "Waiting for this PC's Jobs budget, which its Linux and Windows jobs share: needs {} mCPU / {} MiB RAM / {} MiB swap including collector; {} mCPU / {} MiB RAM / {} MiB swap free",
                    need.cpu_millis, need.memory_mi_b, need.swap_mi_b, free.cpu_millis, free.memory_mi_b, free.swap_mi_b));
            }
        } else if let Some(limit) = settings.as_ref().and_then(|m| m.budget.as_ref()) {
            // That host's own budget, held by the attempts reserved there.
            let taken = machine_reserved(&tx, &machine)?;
            let (cpu, memory) = (u64::from(limit.cpu_millis), u64::from(limit.memory_mib));
            let (free_cpu, free_memory) = (cpu.saturating_sub(taken.cpu_millis), memory.saturating_sub(taken.memory_mi_b));
            if need.cpu_millis > free_cpu || need.memory_mi_b > free_memory {
                wait = Some(format!(
                    "Waiting for {}'s Jobs budget: needs {} mCPU / {} MiB RAM including its supervisor; {free_cpu} mCPU / {free_memory} MiB RAM free of {cpu} mCPU / {memory} MiB RAM",
                    machine_name(&job), need.cpu_millis, need.memory_mi_b));
            }
        }
        // A GPU Job on an SSH machine (YN-83 S2 PR6): only on a reading of
        // that machine's GPUs at most 60 s old (gpu.rs STALE_SECS), fitted to
        // its devices and their reservations as this host's are (gpu::fit).
        let mut devices = None;
        if wait.is_none() && job["executor"]["kind"] == SSH {
            if let Some(request) = serde_json::from_value::<Option<super::gpu::GpuRequest>>(job["gpu"].clone())? {
                let view = super::gpu::view_on(&tx, Some(&machine))?;
                match super::gpu::fit(&request, &view, &std::collections::HashSet::new()) {
                    Ok(fitted) => devices = Some(fitted),
                    Err((reason, _)) => wait = Some(match &view.problem {
                        Some(problem) if reason.starts_with("Waiting for a current GPU sample") => format!(
                            "Waiting for a current GPU sample from {}: {problem}. GPU Jobs start there only on a reading at most {} s old",
                            machine_name(&job), super::gpu::STALE_SECS),
                        _ => format!("{reason} (GPUs of {})", machine_name(&job)),
                    }),
                }
            }
        }
        if let Some(reason) = wait {
            if job["reason"] != reason.as_str() {
                job["reason"] = json!(reason);
                save(&tx, &job)?;
                tx.commit()?;
            }
            return Ok(None);
        }
        // Its devices go with its start (v4): bound now, while nothing has
        // been sent, as the request it was bound with at submit plus them.
        if let Some(fitted) = devices {
            job["gpuReservation"] = json!(fitted);
            job["remote"]["digest"] = json!(digest(&spec(&job)));
            job["remote"]["prebound"]["gpuReservedAt"] = json!(now());
        }
        // A job bound at submit (prebind) keeps the mode it was bound with.
        if job["executor"]["kind"] == SSH && !job["remote"]["prebound"].is_object() {
            // Bound into this attempt's request (spec, digest): a later change
            // of the machine's mode is for later attempts. A machine without a
            // mode keeps the behaviour it had before limits (LEGACY).
            job["executor"]["limitMode"] =
                json!(settings.and_then(|m| m.limit_mode).unwrap_or_else(|| LEGACY.to_owned()));
        }
        job["reserved"] = json!(true);
        job["status"] = json!("starting");
        job["startedAt"] = json!(now());
        job["reason"] = json!(format!("Slot taken on {}; starting this attempt there", machine_name(&job)));
        save(&tx, &job)?;
        tx.commit()?;
        Ok(Some(job))
    }
    /// Record facts about this unfinished attempt on its machine, each once:
    /// a recorded fact is never replaced. `reason` replaces the reason of a
    /// job that is still starting.
    pub(super) fn remote_note(&self, id: &str, attempt: &Value, facts: Value, reason: Option<&str>) -> Result<Option<Value>> {
        let mut db = self.db.write()?;
        let tx = db.transaction()?;
        let mut job = get(&tx, id)?;
        if job["reserved"] != true || &job["attempt"] != attempt {
            return Ok(None);
        }
        if !job["remote"].is_object() {
            job["remote"] = json!({});
        }
        for (key, value) in facts.as_object().into_iter().flatten() {
            if job["remote"][key].is_null() {
                job["remote"][key] = value.clone();
            }
        }
        // What the attempt gets follows the machine that answered (T-186): a
        // Mac holds no limits, whatever was said at submit.
        if job["executor"]["kind"] == SSH {
            if let Some(platform) = job["remote"]["platform"].as_str() {
                let told = capabilities_for(Some(platform));
                if job["capabilities"]["platform"] != told["platform"] {
                    job["capabilities"] = told;
                }
            }
            if job["remote"]["platform"] == "Darwin" && job["remote"]["startSentAt"].is_null() {
                run_limited_on_a_mac(&mut job);
            }
        }
        if let Some(reason) = reason.filter(|_| job["status"] == "starting") {
            job["reason"] = json!(reason);
        }
        save(&tx, &job)?;
        tx.commit()?;
        Ok(Some(job))
    }
}

/// The remote executor's own loop: remote checks never hold up local
/// admission, and a slow machine never holds up the others. With no remote
/// job it reads nothing until a submission or cancellation wakes it, so an
/// idle executor adds no work in flight, also while Core drains for an update.
pub(super) fn start(ws: &Arc<Workspace>) {
    let weak: Weak<Workspace> = Arc::downgrade(ws);
    let wake = ws.jobs.remote_wake.clone();
    // Read once as Core starts, before it serves anything: a Core without
    // remote jobs to resume starts idle and reads nothing.
    let busy = ws.store.remote_jobs().map_or(true, |jobs| !jobs.is_empty());
    // A session that says an attempt held there changed wakes the loop.
    ws.machine_live.wake_jobs_with(wake.clone());
    tokio::spawn(run(weak.clone(), wake, busy, |ws| async move {
        let helper = windows_helper();
        let programs = Programs { ssh: SSH, windows: helper.as_ref(), mux: Some(super::ssh_mux::shared()), mac: MAC_TOOLS };
        pass(&ws, &programs, true).await
    }));
    // Ends the shared connections that are no longer used (ssh_mux).
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(20)).await;
            if weak.strong_count() == 0 {
                break;
            }
            super::ssh_mux::shared().sweep();
        }
    });
}

/// The loop itself, over one pass (tick_with). A wake that arrives while a
/// pass runs (a submission, a cancel, a changed Windows setting) always gets
/// a pass of its own after it, even when that pass found nothing to do: the
/// pass may have read the jobs before the one that woke it was stored.
pub(super) async fn run<F, Fut>(weak: Weak<Workspace>, wake: Arc<tokio::sync::Notify>, mut busy: bool, mut pass: F)
where
    F: FnMut(Arc<Workspace>) -> Fut,
    Fut: std::future::Future<Output = Result<bool>>,
{
    loop {
        if busy {
            let Some(ws) = weak.upgrade() else {
                break;
            };
            busy = pass(ws).await.unwrap_or_else(|error| {
                eprintln!("Remote jobs reconciliation: {error:#}");
                true
            });
            tokio::select! { _ = tokio::time::sleep(Duration::from_secs(3)) => {}, _ = wake.notified() => busy = true }
            continue;
        }
        tokio::select! {
            _ = wake.notified() => busy = true,
            // Only to end with its Workspace; nothing is read.
            _ = tokio::time::sleep(Duration::from_secs(60)) => if weak.strong_count() == 0 { break },
        }
    }
}

fn due(ws: &Workspace, job: &Value, views: &std::collections::HashMap<String, JobsView>) -> bool {
    let id = job["id"].as_str().unwrap_or_default().to_owned();
    let now = Instant::now();
    let notice = session_notice(job, views, now);
    let mut seen = ws.jobs.remote_seen.lock().unwrap();
    if !check_now(now, seen.get(&id).copied(), job["cancelRequestedAt"].is_string(), notice) {
        return false;
    }
    seen.insert(id, now);
    true
}

/// Whether an attempt last checked at `last` is checked now: at once when it
/// never was, when a cancel waits, or when its session said it changed after
/// that check began; else after 60 s when its session covers it, 10 s if not.
pub(super) fn check_now(now: Instant, last: Option<Instant>, cancel: bool, notice: Notice) -> bool {
    let Some(last) = last else { return true };
    if cancel || notice.changed.is_some_and(|at| at > last) {
        return true;
    }
    now.saturating_duration_since(last) >= if notice.covered { COVERED_EVERY } else { OBSERVE_EVERY }
}

/// What this attempt's machine's session says of it. Only a session on the
/// machine the attempt is pinned to (its hello's host id), watching the data
/// root the attempt was sent to, speaks for it.
fn session_notice(job: &Value, views: &std::collections::HashMap<String, JobsView>, now: Instant) -> Notice {
    if job["executor"]["kind"] != SSH {
        return Notice::default();
    }
    let Some(view) = job["executor"]["machineId"].as_str().and_then(|id| views.get(id)) else { return Notice::default() };
    let Some(attempt) = Attempt::new(job["id"].as_str().unwrap_or_default(), job["attempt"].as_str().unwrap_or_default()) else {
        return Notice::default();
    };
    let pinned = job["remote"]["hostId"].as_str();
    if pinned.is_none() || view.host_id.as_deref() != pinned || !same_root(attempt_root(job).as_str().unwrap_or_default(), &view.root) {
        return Notice::default();
    }
    view.notice(&attempt, now)
}

/// Whether a session watching a machine's data root `watched` (as its record
/// says it: `~/folder` or absolute) reads the folder of an attempt sent to
/// `sent` (the absolute root its helper reported, or a legacy `~/` one): the
/// same text, or `~/rest` and an absolute root that ends in `/rest`.
pub(super) fn same_root(sent: &str, watched: &str) -> bool {
    sent == watched || watched.strip_prefix('~').is_some_and(|rest| rest.starts_with('/') && sent.starts_with('/') && sent.ends_with(rest))
}

/// What each SSH machine's session is asked for (remote_service `Hold`):
/// to scan the attempts whose start was sent and that hold their slot, at
/// most 64 a machine, and to read the GPUs while a Job there asks for one,
/// queued or holding its slot (YN-83 S2 PR5).
pub(super) fn holds(jobs: &[Value]) -> BTreeMap<String, Hold> {
    let mut held: BTreeMap<String, Hold> = BTreeMap::new();
    for job in jobs.iter().filter(|job| job["executor"]["kind"] == SSH) {
        let Some(machine) = job["executor"]["machineId"].as_str() else { continue };
        let sent = job["reserved"] == true && job["remote"]["startSentAt"].is_string();
        let attempt = Attempt::new(job["id"].as_str().unwrap_or_default(), job["attempt"].as_str().unwrap_or_default()).filter(|_| sent);
        let gpu = job["gpu"].is_object() && (job["status"] == "queued" || job["reserved"] == true);
        if attempt.is_none() && !gpu {
            continue;
        }
        let hold = held.entry(machine.to_owned()).or_default();
        hold.gpu |= gpu;
        if let Some(attempt) = attempt {
            if hold.attempts.len() < MAX_JOB_ATTEMPTS && !hold.attempts.contains(&attempt) {
                hold.attempts.push(attempt);
            }
        }
    }
    held
}

/// One pass with one stand-in program for every transport (tests).
#[cfg(test)]
pub(super) async fn tick(ws: &Arc<Workspace>, program: &str) -> Result<bool> {
    let helper = WindowsHelper::trusting(program);
    tick_with(ws, &Programs { ssh: program, windows: Some(&helper), mux: None, mac: MAC_TOOLS }).await
}

/// One pass over the remote jobs without the remote sessions: every
/// attempt on the ten-second cadence (tests).
pub(super) async fn tick_with(ws: &Arc<Workspace>, programs: &Programs<'_>) -> Result<bool> {
    pass(ws, programs, false).await
}

/// One pass over the remote jobs; false when there is none, so the loop
/// can wait to be woken instead. With `sessions` (the loop's own), each SSH
/// machine's attempts are held in its remote session first, and what the
/// sessions say decides which are checked now (`due`).
pub(super) async fn pass(ws: &Arc<Workspace>, programs: &Programs<'_>, sessions: bool) -> Result<bool> {
    let _gate = ws.jobs.remote_gate.lock().await;
    let jobs = ws.stored(|s| s.remote_jobs()).await?;
    if sessions {
        crate::remote_service::hold_jobs(ws, holds(&jobs)).await;
    }
    if jobs.is_empty() {
        ws.jobs.remote_seen.lock().unwrap().clear();
        return Ok(false);
    }
    let Ok(_completion) = ws.admission.enter_completion() else {
        return Ok(true);
    };
    let views = if sessions { ws.machine_live.jobs_views() } else { Default::default() };
    // Each machine's newest GPU reading from its session, while a GPU Job
    // there asks for one (remote_service PR5), kept for admission (PR6).
    for (id, view) in &views {
        let Some(gpu) = &view.gpu else { continue };
        if !new_gpu_reading(ws, id, gpu.received) {
            continue;
        }
        let (id, sample) = (id.clone(), gpu_sample(&gpu.value, Instant::now().saturating_duration_since(gpu.received)));
        if let Err(error) = ws.stored(move |s| s.record_remote_gpu_sample(&id, sample)).await {
            eprintln!("Remote jobs: a GPU reading could not be kept: {error:#}");
        }
    }
    let checks = jobs
        .iter()
        .filter(|job| job["reserved"] == true && due(ws, job, &views))
        .map(|job| observe(ws, job.clone(), programs));
    for result in futures_util::future::join_all(checks).await {
        if let Err(error) = result {
            eprintln!("Remote job check: {error:#}");
        }
    }
    // Starting new work stops while Core drains for an update.
    let Ok(_work) = ws.admission.enter_work() else {
        return Ok(true);
    };
    // Windows and This Mac's jobs hold this host's budget. One queued before
    // any job here stored it (a Workspace that never ran a local job, an
    // older Core) gets this host's suggested budget first, as a submission would.
    if jobs.iter().any(|job| job["status"] == "queued" && matches!(job["executor"]["kind"].as_str(), Some(WINDOWS | MAC))) {
        match super::host::machine_info().await {
            Ok(host) => {
                if let Err(error) = ws.stored(move |s| s.init_job_budget(&host["suggestedBudget"])).await {
                    eprintln!("Remote jobs: this host's Jobs budget could not be stored: {error:#}");
                }
            }
            Err(error) => eprintln!("Remote jobs: this host could not be read for its Jobs budget: {error:#}"),
        }
    }
    for job in jobs.iter().filter(|job| job["status"] == "queued") {
        let id = job["id"].as_str().unwrap_or_default().to_owned();
        // One job that cannot be reserved stays queued with its error logged;
        // the jobs after it are still reserved.
        let reserved = match ws.stored(move |s| s.reserve_remote(&id)).await {
            Ok(reserved) => reserved,
            Err(error) => {
                eprintln!("Remote job {}: {error:#}", job["id"].as_str().unwrap_or_default());
                continue;
            }
        };
        if let Some(job) = reserved {
            changed(ws);
            launch(ws, job, programs).await?;
        }
    }
    ws.jobs.remote_seen.lock().unwrap().retain(|id, _| jobs.iter().any(|j| j["id"] == id.as_str()));
    Ok(true)
}

/// The readings already kept, by Workspace data folder and machine: one is
/// kept once, however many passes see it.
static GPU_READINGS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, Instant>>> =
    std::sync::OnceLock::new();

fn new_gpu_reading(ws: &Workspace, machine: &str, received: Instant) -> bool {
    let key = format!("{}\0{machine}", ws.data_dir.display());
    GPU_READINGS.get_or_init(Default::default).lock().unwrap().insert(key, received) != Some(received)
}

/// A machine's gpu event as gpu.rs keeps a sample: its devices, or why it
/// has none, observed when Core received it less how old it was then.
fn gpu_sample(gpu: &crate::remote_service::GpuReading, since: Duration) -> Value {
    let age = since.saturating_add(gpu.age);
    let observed = chrono::Utc::now() - chrono::TimeDelta::from_std(age).unwrap_or_default();
    let devices = gpu.devices.as_ref().map(|devices| {
        devices.iter().map(|d| json!({"index": d.index, "uuid": d.uuid, "name": d.name, "memoryTotalMiB": d.memory_total_mib,
            "memoryFreeMiB": d.memory_free_mib, "memoryUsedMiB": d.memory_used_mib, "utilizationPercent": d.utilization_percent}))
            .collect::<Vec<_>>()
    });
    let why = gpu.why.map(|why| match format!("{why:?}").as_str() {
        "NoTool" => "no_tool",
        "Unavailable" => "unavailable",
        "Failed" => "failed",
        _ => "starting",
    });
    json!({"observedAt": observed.to_rfc3339(), "devices": devices, "why": why, "source": "remote session"})
}

async fn machine_of(ws: &Arc<Workspace>, job: &Value) -> Result<Machine> {
    if job["executor"]["kind"] == "windows" {
        return Ok(Machine::Windows);
    }
    if job["executor"]["kind"] == MAC {
        return Ok(Machine::local(&ws.data_dir));
    }
    let id = job["executor"]["machineId"].as_str().context("Missing machine")?.to_owned();
    ws.stored(move |s| s.machine(&id)).await.map(Machine::Ssh)
}

async fn record(ws: &Arc<Workspace>, job: &Value, evidence: Value) -> Result<()> {
    let id = job["id"].as_str().context("Missing job")?.to_owned();
    if ws.stored(move |s| s.update_job_evidence(&id, evidence)).await? {
        changed(ws);
    }
    Ok(())
}

async fn not_started(ws: &Arc<Workspace>, job: &Value, reason: String) -> Result<()> {
    let id = job["id"].as_str().context("Missing job")?.to_owned();
    if ws.stored(move |s| s.job_not_started(&id, &reason)).await? {
        changed(ws);
    }
    Ok(())
}

async fn note(ws: &Arc<Workspace>, job: &Value, facts: Value, reason: Option<String>) -> Result<Option<Value>> {
    let (id, attempt) = (job["id"].as_str().context("Missing job")?.to_owned(), job["attempt"].clone());
    let noted = ws.stored(move |s| s.remote_note(&id, &attempt, facts, reason.as_deref())).await?;
    changed(ws);
    Ok(noted)
}

async fn workspace_key(ws: &Arc<Workspace>) -> Result<String> {
    ws.stored(|s| s.workspace_id()).await
}

async fn observe(ws: &Arc<Workspace>, job: Value, programs: &Programs<'_>) -> Result<()> {
    if job["remote"]["startSentAt"].is_null() {
        // Nothing was sent to the machine yet: Core stopped before, or the
        // machine did not answer hello. Settling a cancellation needs no
        // machine; starting it is new work, which stops while Core drains
        // for an update.
        if job["cancelRequestedAt"].is_string() {
            return launch(ws, job, programs).await;
        }
        let Ok(_work) = ws.admission.enter_work() else {
            return Ok(());
        };
        return launch(ws, job, programs).await;
    }
    let Ok(machine) = machine_of(ws, &job).await else {
        let mut value = unanswered(&job, "machine not registered");
        value["reason"] = json!(format!(
            "{} is no longer registered; this attempt's state there is unknown and its slot stays held.",
            machine_name(&job)));
        return record(ws, &job, value).await;
    };
    let action = if job["cancelRequestedAt"].is_string() { "cancel" } else { "status" };
    let mut request = bound(&job, &workspace_key(ws).await?, action);
    // Until the machine has acknowledged the attempt, a check also makes a
    // start that never arrived final, so "not started" is certain.
    request["fence"] = json!(job["remote"]["acknowledged"] != true);
    match call(programs, &machine, request).await {
        Reply::Answer(reply) => answered(ws, &job, reply).await,
        Reply::Refused(message) => {
            let mut value = unanswered(&job, &message);
            value["reason"] = json!(format!(
                "{} refused to report this attempt: {message}. Its state is unknown and its slot stays held.",
                machine.name()));
            record(ws, &job, value).await
        }
        Reply::NoAnswer(error) | Reply::Broken(error) | Reply::Unusable(error) => record(ws, &job, unanswered(&job, &error)).await,
    }
}

async fn answered(ws: &Arc<Workspace>, job: &Value, reply: Value) -> Result<()> {
    let reply = from_pinned(job, reply);
    let status = reply["status"].as_str().unwrap_or_default();
    if ACKNOWLEDGING.contains(&status) && job["remote"]["acknowledged"] != true {
        note(ws, job, json!({"acknowledged": true, "acknowledgedAt": now()}), None).await?;
    }
    if let Some(value) = evidence(job, &reply) {
        record(ws, job, value).await?;
    }
    // Whether the attempt's own scope there is frozen, as the machine read it
    // from its cgroup: settles a pause or resume whose reply was lost, and
    // shows one made outside Yuzuno (pause.rs reconcile_remote_pause). The
    // user's pause or resume holds the jobs gate from its intent to its
    // answer, so this waits for one in progress, and a reading taken before
    // one changed the job is not applied (review R1).
    if matches!(status, "running" | "stopping") {
        if let Some(freezer) = reply.get("freezer").filter(|freezer| freezer.is_object()).cloned() {
            let _gate = ws.jobs.gate.lock().await;
            let seen = job.clone();
            if ws.stored(move |s| s.reconcile_remote_pause(&seen, &freezer)).await? {
                changed(ws);
            }
        }
    }
    Ok(())
}

/// Why this job cannot be paused, or None. A remote attempt can be paused
/// only when it runs in a scope of its own on its machine (its start's
/// evidence names the scope that holds its limits), which the helper freezes
/// after proving it is this attempt's; one without (a record-only machine, or
/// an account that does not linger) is never paused by other means.
pub(super) fn pause_refusal(job: &Value) -> Option<String> {
    let name = machine_name(job);
    match job["executor"]["kind"].as_str() {
        None => None,
        Some(SSH) if job["result"]["started"]["limits"]["held"]["unit"].is_string() => None,
        Some(SSH) if job["remote"]["platform"] == "Darwin" => Some(format!(
            "Pause is not available for jobs on {name}: it is a Mac, where an attempt has no scope of its own (macOS has no cgroup), and pause freezes only an attempt's own scope; nothing was changed")),
        Some(SSH) => Some(format!(
            "Pause is not available for this job on {name}: it runs without a scope of its own there (no limits are held for it: a record-only machine, or an account that does not linger), and pause freezes only an attempt's own scope; nothing was changed")),
        Some(MAC) => Some(format!(
            "Pause is not available for jobs on {name}: macOS gives an attempt no scope of its own (it has no cgroup), and pause freezes only an attempt's own scope; nothing was changed")),
        Some(_) => Some(format!("Pause is not available for jobs on {name}: this executor has no pause, so nothing was changed")),
    }
}

/// The user's pause or resume of a remote attempt, as its machine answered:
/// {state, reason, evidence}, as host::control answers for local jobs. A lost
/// reply is unknown, settled later by what the machine reports (answered).
pub(super) async fn control(ws: &Arc<Workspace>, job: &Value, mode: &str) -> Value {
    control_with(ws, job, mode, &Programs { ssh: SSH, windows: None, mux: Some(super::ssh_mux::shared()), mac: MAC_TOOLS }).await
}

pub(super) async fn control_with(ws: &Arc<Workspace>, job: &Value, mode: &str, programs: &Programs<'_>) -> Value {
    let name = machine_name(job);
    let (done, not_done) = if mode == "pause" { ("paused", "notPaused") } else { ("resumed", "notResumed") };
    let unknown = |why: String| json!({"state": "unknown",
        "reason": format!("{name} did not confirm the {mode}: {why}. Whether it took hold is known when the machine answers again")});
    let machine = match machine_of(ws, job).await {
        Ok(machine) => machine,
        Err(error) => return json!({"state": not_done, "reason": format!("{name} is not registered now ({error:#}); nothing was {done}")}),
    };
    let workspace = match workspace_key(ws).await {
        Ok(key) => key,
        Err(error) => return json!({"state": not_done, "reason": format!("{error:#}; nothing was {done}")}),
    };
    match call(programs, &machine, bound(job, &workspace, mode)).await {
        Reply::Answer(reply) => {
            let reply = from_pinned(job, reply);
            match reply["status"].as_str().unwrap_or_default() {
                "control" if reply["state"].is_string() => json!({"state": reply["state"], "reason": reply["reason"],
                    "evidence": reply["evidence"]}),
                "other_host" => json!({"state": not_done,
                    "reason": format!("{name} now reaches a different machine; nothing was {done} there")}),
                "absent" | "conflict" => json!({"state": not_done,
                    "reason": format!("{name} has no record of this attempt ({}); nothing was {done}",
                        reply["reason"].as_str().unwrap_or("absent"))}),
                status => unknown(format!("it answered {status}")),
            }
        }
        // Refused before anything was done.
        Reply::Refused(message) => json!({"state": not_done, "reason": format!("{name} refused the {mode}: {message}")}),
        Reply::NoAnswer(error) | Reply::Broken(error) | Reply::Unusable(error) => unknown(error),
    }
}

/// The user's stop at a checkpoint of an attempt on an SSH machine (YN-280),
/// in the answer host.py's `checkpoint` gives for a local one: delivered once
/// its supervisor there has sent the declared signal; with `request` when the
/// stop is saved there for the supervisor to send; neither when nothing was
/// saved or what happened is not known.
pub(super) async fn checkpoint_stop(ws: &Arc<Workspace>, job: &Value) -> Value {
    let programs = Programs { ssh: SSH, windows: None, mux: Some(super::ssh_mux::shared()), mac: MAC_TOOLS };
    checkpoint_stop_with(ws, job, &programs).await
}

pub(super) async fn checkpoint_stop_with(ws: &Arc<Workspace>, job: &Value, programs: &Programs<'_>) -> Value {
    let name = machine_name(job);
    let not = |reason: String| json!({"delivered": false, "reason": reason});
    let machine = match machine_of(ws, job).await {
        Ok(machine) => machine,
        Err(error) => return not(format!("{name} is not registered now ({error:#}); nothing was sent there")),
    };
    let workspace = match workspace_key(ws).await {
        Ok(key) => key,
        Err(error) => return not(format!("{error:#}; nothing was sent to {name}")),
    };
    match call(programs, &machine, bound(job, &workspace, "checkpoint")).await {
        Reply::Answer(reply) => {
            let reply = from_pinned(job, reply);
            match reply["status"].as_str().unwrap_or_default() {
                "checkpoint" => {
                    let mut answer = json!({"delivered": reply["delivered"] == true, "reason": reply["reason"],
                        "forward": reply["forward"]});
                    if reply["request"].is_object() {
                        answer["request"] = reply["request"].clone();
                    }
                    answer
                }
                "other_host" => not(format!("{name} now reaches a different machine; nothing was sent there")),
                "absent" | "conflict" => not(format!("{name} has no record of this attempt ({}); nothing was sent there",
                    reply["reason"].as_str().unwrap_or("absent"))),
                status => not(format!("{name} answered {status}; whether the stop reached it is known from its next status")),
            }
        }
        Reply::Refused(message) => not(format!("{name} refused the stop: {message}")),
        Reply::NoAnswer(error) | Reply::Broken(error) | Reply::Unusable(error) => not(format!(
            "{name} did not confirm the stop ({error}); if it arrived there, its supervisor sends the signal and applies the grace period itself")),
    }
}

async fn launch(ws: &Arc<Workspace>, job: Value, programs: &Programs<'_>) -> Result<()> {
    let id = job["id"].as_str().context("Missing job")?.to_owned();
    ws.jobs.remote_seen.lock().unwrap().insert(id, Instant::now());
    let name = machine_name(&job);
    if job["cancelRequestedAt"].is_string() {
        let reason = format!("Cancelled before it was started on {name}; nothing was sent there");
        return record(ws, &job, json!({"jobId": job["id"], "attempt": job["attempt"], "status": "cancelled",
            "reason": reason, "evidence": {"coreObservation": true}})).await;
    }
    let Ok(machine) = machine_of(ws, &job).await else {
        return not_started(ws, &job, format!("Not started: {name} is no longer registered")).await;
    };
    // Nothing has been sent yet: a job accepted for one SSH destination never
    // starts at another.
    if let Machine::Ssh(registered) = &machine {
        if job["machine"]["target"].as_str().is_some_and(|target| target != registered.target) {
            return not_started(ws, &job, format!(
                "Not started: {name}'s SSH destination changed after this job was submitted; nothing was sent there")).await;
        }
        // Bound at submit with the machine's mode then (prebind): a mode
        // changed since is neither applied by recomputing what was bound nor
        // ignored by running as bound. The machine's setting is compared with
        // the one the job was bound with: on a Mac that runs limited
        // (run_limited_on_a_mac), the one it keeps beside.
        let mode = registered.limit_mode.as_deref().unwrap_or(LEGACY);
        let bound = job["executor"]["limitModeSaved"].as_str().or(job["executor"]["limitMode"].as_str());
        if job["remote"]["prebound"].is_object() && bound != Some(mode) {
            return not_started(ws, &job, format!(
                "Not started: {name}'s limits mode changed from {} to {mode} after this job was submitted, and its request was bound with the mode it had then; nothing was sent there. Submit it again to run it in the {mode} mode",
                bound.unwrap_or(LEGACY))).await;
        }
    }
    let mut job = job;
    if job["remote"]["hostId"].is_null() {
        // Pin the machine behind the name before anything can start there,
        // with the absolute root a start goes to.
        match call(programs, &machine, json!({"action": "hello", "root": new_root(&machine)})).await {
            // A Windows helper that speaks another protocol never gets a start.
            Reply::Answer(reply) if matches!(machine, Machine::Windows) && reply["status"] == "hello"
                && reply["protocol"] != WINDOWS_PROTOCOL =>
            {
                return not_started(ws, &job, format!(
                    "Not started on {}: its helper speaks protocol {}, and this Core needs {WINDOWS_PROTOCOL}; nothing was sent there",
                    machine.name(), reply["protocol"])).await;
            }
            // Inputs were frozen on the machine that answered at submit: the
            // name now reaching another never gets the start.
            Reply::Answer(reply) if reply["status"] == "hello" && job["snapshot"]["hostId"].is_string()
                && reply["hostId"] != job["snapshot"]["hostId"] =>
            {
                return not_started(ws, &job, format!(
                    "Not started on {}: it now reaches a different machine than the one its inputs were frozen on at submit; nothing was sent there",
                    machine.name())).await;
            }
            // A GPU Job whose machine is this Core's own host would admit
            // the same cards twice (YN-83 S2 PR6): never started there.
            Reply::Answer(reply) if reply["status"] == "hello" && job["gpu"].is_object()
                && crate::remote_service::local_host_id(ws).is_some_and(|local| reply["hostId"] == local.as_str()) =>
            {
                return not_started(ws, &job, format!(
                    "Not started on {}: it is this Core's own host, whose GPUs this Core admits itself; submit the GPU Job without machineId. Nothing was sent there",
                    machine.name())).await;
            }
            Reply::Answer(reply) if reply["status"] == "hello" && reply["hostId"].is_string() => {
                let mut facts = json!({"hostId": reply["hostId"], "helloBootId": reply["bootId"], "digest": digest(&spec(&job))});
                // What it runs on decides what the attempt is told it gets
                // (T-186); a helper that does not say is a Linux one. This
                // Mac's are told at submit; its platform is only recorded.
                if let Machine::Ssh(_) | Machine::Local { .. } = &machine {
                    facts["platform"] = json!(reply["platform"].as_str().unwrap_or("Linux"));
                }
                if let Some(root) = pinned_root(&machine, &reply) {
                    facts["root"] = json!(root);
                }
                // The helper Core checked and ran; what it says of itself is only reported.
                if let (Machine::Windows, Some(helper)) = (&machine, programs.windows) {
                    facts["helper"] = json!({"sha256": helper.sha256, "protocol": reply["protocol"],
                        "reportedSha256": reply["helperSha256"], "os": reply["os"]});
                }
                let Some(pinned) = note(ws, &job, facts, None).await? else {
                    return Ok(());
                };
                job = pinned;
            }
            Reply::Answer(_) => {
                return not_started(ws, &job, format!("Not started on {}: it did not identify itself", machine.name())).await;
            }
            Reply::Refused(message) => {
                return not_started(ws, &job, format!("Not started on {}: {message}", machine.name())).await;
            }
            // The machine cannot run the helper at all; hello starts nothing,
            // so this is final.
            Reply::Unusable(why) => {
                return not_started(ws, &job, format!("Not started on {}: {why}", machine.name())).await;
            }
            // Anything else may pass (a crash, a kill): ask again later.
            Reply::NoAnswer(error) | Reply::Broken(error) => {
                let reason = format!("Waiting for {} to answer before starting; nothing has been sent there yet ({error})", machine.name());
                note(ws, &job, json!({}), Some(reason)).await?;
                return Ok(());
            }
        }
    }
    // Bound at submit (prebind): what is sent must be what was bound then.
    if job["remote"]["prebound"].is_object() && job["remote"]["digest"].as_str() != Some(digest(&spec(&job)).as_str()) {
        return not_started(ws, &job, format!(
            "Not started on {}: its request no longer matches the one bound when it was submitted; nothing was sent there",
            machine.name())).await;
    }
    let workspace = workspace_key(ws).await?;
    // Recorded before the start leaves: from here on a missing answer is
    // unknown, never "not started", and the start is never sent again. The
    // root goes with it: every later request finds the attempt there.
    // A root older Cores do not know keeps them out of this Workspace until
    // the attempt ends (older_cores.rs), before the record that names it.
    // None knows This Mac: no Core before data roots ran on macOS (2.2).
    let sent = now();
    let root = new_root(&machine);
    let older = !matches!(machine, Machine::Local { .. });
    let why = (older && !crate::older_cores::legacy_root(matches!(machine, Machine::Windows), &root))
        .then(|| format!("a Job is started in {root} on {}", machine.name()));
    let (id, attempt) = (job["id"].as_str().context("Missing job")?.to_owned(), job["attempt"].clone());
    let facts = json!({"startSentAt": sent, "root": root});
    let noted = ws.stored(move |s| {
        let _kept_out = s.keep_older_cores_out_for(why)?;
        s.remote_note(&id, &attempt, facts, None)
    }).await?;
    changed(ws);
    let Some(job) = noted else {
        return Ok(());
    };
    if job["remote"]["startSentAt"] != sent.as_str() {
        // An earlier check already sent it.
        return Ok(());
    }
    let mut request = bound(&job, &workspace, "start");
    for (key, value) in spec(&job).as_object().into_iter().flatten() {
        request[key] = value.clone();
    }
    match call(programs, &machine, request).await {
        // Refused there before anything was written; the pinned machine never got it.
        Reply::Answer(reply) if reply["status"] == "other_host" => {
            not_started(ws, &job, format!(
                "Not started: {} reached a different machine than the one that answered a moment before; nothing was started",
                machine.name())).await
        }
        Reply::Answer(reply) => answered(ws, &job, reply).await,
        Reply::Refused(message) => not_started(ws, &job, format!("Not started on {}: {message}", machine.name())).await,
        // The helper may have failed after this attempt became real there.
        Reply::NoAnswer(error) | Reply::Broken(error) | Reply::Unusable(error) => {
            let mut value = unanswered(&job, &error);
            value["reason"] = json!(format!(
                "No acknowledgement from {} for this start: {error}. Core checks the same attempt there when the machine answers and never starts it twice; its slot stays held.",
                machine.name()));
            record(ws, &job, value).await
        }
    }
}

pub(super) async fn logs(ws: &Arc<Workspace>, job: &Value, offset: Option<u64>) -> Result<Value> {
    let helper = windows_helper();
    logs_with(ws, job, offset, &Programs { ssh: SSH, windows: helper.as_ref(), mux: Some(super::ssh_mux::shared()), mac: MAC_TOOLS }).await
}

pub(super) async fn logs_with(ws: &Arc<Workspace>, job: &Value, offset: Option<u64>, programs: &Programs<'_>) -> Result<Value> {
    if job["remote"]["startSentAt"].is_null() {
        return Ok(json!({"jobId": job["id"], "offset": 0, "nextOffset": 0, "oldestOffset": 0, "totalBytes": 0,
            "truncated": false, "text": "", "retainedBytesLimit": 2 * 1024 * 1024}));
    }
    let machine = machine_of(ws, job).await?;
    let mut request = bound(job, &workspace_key(ws).await?, "logs");
    request["offset"] = json!(offset);
    match call(programs, &machine, request).await {
        Reply::Answer(mut reply) if reply["status"] == "logs" && reply["hostId"] == job["remote"]["hostId"] => {
            if let Some(map) = reply.as_object_mut() {
                for key in ["status", "hostId", "bootId"] {
                    map.remove(key);
                }
            }
            Ok(reply)
        }
        Reply::Answer(reply) if reply["status"] == "conflict" => {
            anyhow::bail!("The output on {} belongs to another request with this attempt's ID", machine.name())
        }
        Reply::Answer(reply) if reply["status"] == "other_host" || reply["hostId"] != job["remote"]["hostId"] => anyhow::bail!(
            "The output could not be read: {} now reaches a different machine than the one this attempt was started on",
            machine.name()),
        Reply::Answer(reply) => anyhow::bail!(
            "The output on {} could not be read: {} {}",
            machine.name(),
            reply["status"].as_str().unwrap_or("no status"),
            reply["reason"].as_str().unwrap_or_default()),
        Reply::Refused(message) | Reply::NoAnswer(message) | Reply::Broken(message) | Reply::Unusable(message) => {
            anyhow::bail!("The output on {} could not be read: {message}", machine.name())
        }
    }
}

/// An earlier attempt's declared artifacts as they are now on its machine,
/// checked there by its helper (verify, which writes nothing) as after a
/// clean exit: for a run's stage that reuses it (YN-83 S2). Only the machine
/// that attempt ran on answers for them.
pub(super) async fn verify(ws: &Arc<Workspace>, programs: &Programs<'_>, job: &Value, artifacts: &[Value]) -> Result<Value> {
    let machine = machine_of(ws, job).await?;
    let name = machine.name().to_owned();
    let mut request = json!({"action": "verify", "cwd": job["cwd"], "artifacts": artifacts});
    if !matches!(machine, Machine::Windows) {
        // Where the machine keeps the installed helper (jobs_boot.py).
        request["root"] = attempt_root(job);
    }
    match call(programs, &machine, request).await {
        Reply::Answer(reply) if reply["status"] == "verified" && reply["hostId"] == job["remote"]["hostId"] => {
            Ok(reply["artifacts"].clone())
        }
        Reply::Answer(reply) if reply["status"] == "verified" => {
            anyhow::bail!("{name} now reaches a different machine than the one job {} ran on", job["id"].as_str().unwrap_or(""))
        }
        Reply::Answer(reply) => anyhow::bail!("{name} did not check its artifacts: {}", reply["status"].as_str().unwrap_or("no status")),
        Reply::Refused(message) | Reply::NoAnswer(message) | Reply::Broken(message) | Reply::Unusable(message) => {
            anyhow::bail!("{name} did not check its artifacts: {message}")
        }
    }
}

/// How long a download waits for the one its machine serves at a time, for
/// the helper's first line, and between any two of its bytes (YN-83 S2):
/// `call`'s 30 s, and the remote session's silence and write-stall limits.
#[cfg(not(test))]
const FETCH_WAIT: Duration = Duration::from_secs(30);
#[cfg(test)]
pub(super) const FETCH_WAIT: Duration = Duration::from_secs(2);

/// One download at a time per machine, as remote_images.rs's TRANSFERS has
/// one permit: by Workspace data folder and machine.
static FETCHES: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, Arc<tokio::sync::Semaphore>>>> =
    std::sync::OnceLock::new();

/// Why a remote attempt's file is not served (the HTTP status it answers).
#[derive(Debug)]
pub(super) enum FetchRefusal {
    /// No such file of this attempt: 404.
    Missing(String),
    /// Refused before any byte, by Core or by the helper there: 409.
    Refused(String),
    /// Another download from that machine still runs: 503.
    Busy(String),
}

/// A remote attempt's file as it streams from its machine. The body ends in
/// an error, so a client sees fewer bytes than `bytes` and fails, unless
/// every byte came, the helper ended cleanly with its last line, and the
/// SHA-256 Core computed is the one the helper read and the one recorded.
pub(super) struct Download {
    pub bytes: u64,
    pub body: axum::body::Body,
}

/// The helper run on This Mac by its own python3, through the boot as on an
/// SSH machine (YN-280), with only what it needs of Core's environment.
fn mac_helper(programs: &Programs<'_>) -> tokio::process::Command {
    let mut command = tokio::process::Command::new(programs.mac.python);
    command.arg("-c").arg(boot_source()).env_clear().env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
    if let Some(home) = std::env::var_os("HOME") {
        command.env("HOME", home);
    }
    command
}

/// A verified artifact (`artifact`) or a declared output of a remote attempt
/// on an SSH machine or This Mac, by position, streamed from there on demand
/// and copied nowhere (YN-83 S2): the helper's `fetch` names the file from
/// the attempt's own records, never from this request. Its own connection,
/// so the one session other calls share (ssh_mux) is never held by it.
pub(super) async fn fetch(ws: &Arc<Workspace>, job: &Value, artifact: bool, index: usize, programs: &Programs<'_>)
    -> std::result::Result<Download, FetchRefusal> {
    use FetchRefusal::*;
    let name = machine_name(job);
    let recorded = if artifact {
        let entry = job["result"]["artifacts"].as_array().and_then(|all| all.get(index))
            .ok_or_else(|| Missing("This attempt has no verified artifact at that position".into()))?;
        if entry["ok"] != true {
            return Err(Refused(format!("{} did not pass its check ({}), so it is not served",
                entry["path"].as_str().unwrap_or("This artifact"), entry["problem"].as_str().unwrap_or("not verified"))));
        }
        Some(entry.clone())
    } else {
        job["outputs"].as_array().and_then(|all| all.get(index)).ok_or_else(|| Missing("Declared output not found".into()))?;
        None
    };
    if job["remote"]["startSentAt"].is_null() || job["remote"]["hostId"].is_null() {
        return Err(Missing(format!("Output file is not available yet: this attempt has not been started on {name}")));
    }
    let machine = machine_of(ws, job).await.map_err(|error| Refused(format!("{error:#}")))?;
    let key = format!("{}\0{}", ws.data_dir.display(), job["executor"]["machineId"].as_str().unwrap_or_default());
    let gate = FETCHES.get_or_init(Default::default).lock().unwrap().entry(key)
        .or_insert_with(|| Arc::new(tokio::sync::Semaphore::new(1))).clone();
    let busy = || Busy(format!("Another download from {name} is still running, and a machine serves one at a time; try again when it ends"));
    let permit = tokio::time::timeout(FETCH_WAIT, gate.acquire_owned()).await.map_err(|_| busy())?.map_err(|_| busy())?;
    let workspace = workspace_key(ws).await.map_err(|error| Refused(format!("{error:#}")))?;
    let mut request = bound(job, &workspace, "fetch");
    request["kind"] = json!(if artifact { "artifact" } else { "output" });
    request["index"] = json!(index);
    let mut opened = open_download(programs, &machine, &mut request, &name).await?;
    // Not installed there yet (YN-280): nothing ran; the helper is installed
    // and the download asked once more.
    if opened.head["status"] == "need_helper" {
        let _ = opened.child.start_kill();
        match install_helper(programs, &machine, &request["root"]).await {
            Reply::Answer(done) if done["status"] == "installed" && done["sha256"] == helper_sha256() => {}
            Reply::Answer(other) => return Err(Refused(format!("The download from {name} could not start: the Jobs helper could not be installed there (it answered {other})"))),
            Reply::Refused(why) | Reply::NoAnswer(why) | Reply::Broken(why) | Reply::Unusable(why) => {
                return Err(Refused(format!("The download from {name} could not start: {why}")))
            }
        }
        opened = open_download(programs, &machine, &mut request, &name).await?;
    }
    let Opened { child, stdout, head, buffer, prefix } = opened;
    let refused = |why: String| Refused(format!("{name} did not send it: {why}"));
    if let Some(error) = head["error"].as_str() {
        return Err(Refused(error.to_owned()));
    }
    match head["status"].as_str() {
        Some("fetch") if head["hostId"] == job["remote"]["hostId"] => {}
        Some("missing") => return Err(Missing(head["reason"].as_str().unwrap_or("Output file is not available").to_owned())),
        Some("fetch") | Some("other_host") => return Err(Refused(format!(
            "{name} now reaches a different machine than the one this attempt ran on; nothing was downloaded"))),
        other => return Err(Refused(format!("This attempt's record on {name} is {}; nothing was downloaded",
            head["reason"].as_str().or(other).unwrap_or("not readable")))),
    }
    let bytes = head["bytes"].as_u64().ok_or_else(|| refused("its first line names no size".into()))?;
    // The SHA-256 the bytes must have: the attempt's own record, which the
    // helper read the file against, or none (an output, or over 1 GiB).
    let expected = recorded.as_ref().and_then(|a| a["sha256"].as_str()).map(str::to_owned);
    if expected.is_some() && head["sha256"].as_str() != expected.as_deref() {
        return Err(Refused(format!("{name} has another record of this artifact; nothing was downloaded")));
    }
    let state = Streaming { stdout, child, _permit: permit, left: bytes, held: None, tail: buffer, hasher: Sha256::new(),
        expected, prefix, done: false };
    let body = futures_util::stream::unfold(state, |mut state| async move {
        if state.done {
            return None;
        }
        match state.next().await {
            Ok(Some(bytes)) => Some((Ok(bytes), state)),
            Ok(None) => None,
            Err(why) => {
                state.done = true;
                // Ended here: its process is killed and reaped, not left behind.
                let _ = state.child.start_kill();
                let _ = tokio::time::timeout(Duration::from_secs(5), state.child.wait()).await;
                Some((Err(std::io::Error::other(why)), state))
            }
        }
    });
    Ok(Download { bytes, body: axum::body::Body::from_stream(body) })
}

/// A download's process once its first line came: the line, what came after
/// it, and the mark its last line carries.
struct Opened {
    child: tokio::process::Child,
    stdout: tokio::process::ChildStdout,
    head: Value,
    buffer: Vec<u8>,
    prefix: String,
}

/// Start a download (a new nonce each time) and read its first line, after
/// whatever the account's login scripts print: one complete line with this
/// call's mark, within REPLY_LIMIT and FETCH_WAIT. Its own connection, so the
/// one session other calls share is never held by it.
async fn open_download(programs: &Programs<'_>, machine: &Machine, request: &mut Value, name: &str)
    -> std::result::Result<Opened, FetchRefusal> {
    use FetchRefusal::*;
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    request["replyNonce"] = json!(nonce);
    let mut command = match machine {
        Machine::Ssh(registered) => {
            crate::remote::validate_machine(registered).map_err(|error| Refused(format!("{error:#}")))?;
            let mut command = crate::remote::ssh_with_control(programs.ssh, crate::remote::Control::Off);
            command.args(["-o", "ClearAllForwardings=yes"]).arg(&registered.target).arg(boot_command());
            command
        }
        Machine::Local { .. } if !mac_tools_installed(programs.mac.xcode_select).await => return Err(Refused(NO_MAC_TOOLS.into())),
        Machine::Local { .. } => mac_helper(programs),
        Machine::Windows => return Err(Refused(WINDOWS_DOWNLOAD.into())),
    };
    let mut child = command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true).spawn()
        .map_err(|error| Refused(format!("The download from {name} could not start: {error}")))?;
    let (mut stdin, mut stdout) = (child.stdin.take().unwrap(), child.stdout.take().unwrap());
    // What it says on stderr, kept for a refusal; the rest is drained.
    let mut stderr = child.stderr.take().unwrap();
    let said = tokio::spawn(async move {
        let mut kept = Vec::new();
        let mut chunk = [0u8; 4096];
        while let Ok(n) = stderr.read(&mut chunk).await {
            if n == 0 {
                break;
            }
            kept.extend_from_slice(&chunk[..n.min(2048usize.saturating_sub(kept.len()))]);
        }
        String::from_utf8_lossy(&kept).trim().to_owned()
    });
    let payload = serde_json::to_vec(&*request).unwrap_or_default();
    let _ = async { stdin.write_all(&payload).await?; stdin.shutdown().await }.await;
    drop(stdin);
    let prefix = format!("{REPLY_MARK}{nonce} ");
    let mut buffer = Vec::new();
    let head = tokio::time::timeout(FETCH_WAIT, async {
        let mut skipped = 0usize;
        loop {
            while let Some(end) = buffer.iter().position(|b| *b == b'\n') {
                let line: Vec<u8> = buffer.drain(..=end).collect();
                if let Some(rest) = line.strip_prefix(prefix.as_bytes()) {
                    return Ok(serde_json::from_slice::<Value>(&rest[..rest.len() - 1]).ok().filter(Value::is_object));
                }
                skipped += line.len();
            }
            if (skipped + buffer.len()) as u64 > REPLY_LIMIT {
                return Err(format!("more than {} KiB came before its first line", REPLY_LIMIT / 1024));
            }
            let mut chunk = vec![0u8; 65536];
            match stdout.read(&mut chunk).await {
                Ok(0) => return Ok(None),
                Ok(n) => buffer.extend_from_slice(&chunk[..n]),
                Err(error) => return Err(error.to_string()),
            }
        }
    }).await;
    let refused = |why: String| Refused(format!("{name} did not send it: {why}"));
    let head = match head {
        Err(_) => return Err(refused("no answer within 30 seconds".into())),
        Ok(Err(why)) => return Err(refused(why)),
        Ok(Ok(None)) => {
            let _ = tokio::time::timeout(Duration::from_secs(5), child.wait()).await;
            let stderr = tokio::time::timeout(Duration::from_secs(1), said).await.ok().and_then(Result::ok).unwrap_or_default();
            return Err(refused(format!("no reply from its Jobs helper ({stderr})")));
        }
        Ok(Ok(Some(head))) => head,
    };
    Ok(Opened { child, stdout, head, buffer, prefix })
}

/// A download in flight: what is left to come, the last bytes held back
/// until every check passed, and its permit.
struct Streaming {
    stdout: tokio::process::ChildStdout,
    child: tokio::process::Child,
    _permit: tokio::sync::OwnedSemaphorePermit,
    left: u64,
    held: Option<axum::body::Bytes>,
    tail: Vec<u8>,
    hasher: Sha256,
    expected: Option<String>,
    prefix: String,
    done: bool,
}

impl Streaming {
    async fn read(&mut self) -> std::result::Result<Vec<u8>, String> {
        if !self.tail.is_empty() {
            return Ok(std::mem::take(&mut self.tail));
        }
        let mut chunk = vec![0u8; 256 * 1024];
        let n = tokio::time::timeout(FETCH_WAIT, self.stdout.read(&mut chunk)).await
            .map_err(|_| "no byte came for 30 seconds".to_owned())?
            .map_err(|error| error.to_string())?;
        chunk.truncate(n);
        Ok(chunk)
    }

    /// The next bytes to send, None at the end, or why it stopped.
    async fn next(&mut self) -> std::result::Result<Option<axum::body::Bytes>, String> {
        while self.left > 0 {
            let mut chunk = self.read().await?;
            if chunk.is_empty() {
                return Err(format!("it ended with {} byte(s) still to come", self.left));
            }
            if chunk.len() as u64 > self.left {
                self.tail = chunk.split_off(self.left as usize);
            }
            self.left -= chunk.len() as u64;
            self.hasher.update(&chunk);
            if let Some(previous) = self.held.replace(chunk.into()) {
                return Ok(Some(previous));
            }
        }
        // Every byte came: its last line, a clean exit and the digests, and
        // only then the bytes held back.
        let mut line = std::mem::take(&mut self.tail);
        while !line.contains(&b'\n') {
            let more = self.read().await?;
            if more.is_empty() || line.len() > 64 * 1024 {
                return Err("its last line did not come".into());
            }
            line.extend_from_slice(&more);
        }
        let end = line.iter().position(|b| *b == b'\n').unwrap_or_default();
        let last = line[..end].strip_prefix(self.prefix.as_bytes()).and_then(|rest| serde_json::from_slice::<Value>(rest).ok());
        let status = tokio::time::timeout(FETCH_WAIT, self.child.wait()).await.map_err(|_| "it did not end".to_owned())?
            .map_err(|error| error.to_string())?;
        let actual = format!("{:x}", std::mem::take(&mut self.hasher).finalize());
        match last {
            Some(last) if status.success() && last["status"] == "fetched" && last["sha256"] == actual.as_str()
                && self.expected.as_deref().is_none_or(|expected| expected == actual) => {}
            _ => return Err(format!("its bytes were not the file it checked (SHA-256 {actual}, exit {status})")),
        }
        self.done = true;
        Ok(self.held.take())
    }
}

/// What a remote Job freezes at submit. Its inputs are files on its machine:
/// that machine's helper reads them there now (inspect, which writes
/// nothing) and they are frozen by SHA-256 with the machine that answered.
/// No path is ever resolved on this host (for Windows on this PC, nothing is
/// read through /mnt either: its native helper reads them). Any input that is
/// missing, not a regular file, unreadable or too large refuses the submit, as
/// does a machine that does not answer.
pub(super) async fn remote_snapshot(ws: &Arc<Workspace>, programs: &Programs<'_>, machine_id: &str, cwd: &str,
    inputs: &[String]) -> Result<Value> {
    remote_snapshot_with(ws, programs, machine_id, cwd, inputs, None).await
}

/// The same with guardGit (`git`: its guardPaths and guardExclude) on an SSH
/// machine or This Mac: that machine's helper also freezes the Git state of
/// cwd's work tree there, by host.py's rules (remote_job.py git_snapshot),
/// and its changed tracked files join the inputs. The job's snapshot.git has
/// local jobs' shape and the machine that answered (hostId).
pub(super) async fn remote_snapshot_with(ws: &Arc<Workspace>, programs: &Programs<'_>, machine_id: &str, cwd: &str,
    inputs: &[String], git: Option<(&[String], &[String])>) -> Result<Value> {
    if inputs.is_empty() && git.is_none() {
        return Ok(json!({"cwd": cwd, "remote": true,
            "scope": "Nothing is frozen on the remote machine: Core does not see its files"}));
    }
    anyhow::ensure!(git.is_none() || machine_id != WINDOWS, "guardGit is not available on Windows on this PC");
    let (machine, frozen_on) = if machine_id == WINDOWS {
        (Machine::Windows, windows_snapshot())
    } else if machine_id == MAC {
        (Machine::local(&ws.data_dir), mac_snapshot())
    } else {
        let id = machine_id.to_owned();
        let machine = ws.stored(move |s| s.machine(&id)).await?;
        let frozen_on = machine_snapshot(&machine);
        (Machine::Ssh(machine), frozen_on)
    };
    let name = machine.name().to_owned();
    let windows = matches!(machine, Machine::Windows);
    // Nothing of the Store is held while the machine answers (at most 30
    // seconds, and the SSH process is ended with the call); the Job is
    // inserted after, only with the machine still registered as it was here
    // (store.rs create_job).
    let mut request = json!({"action": "inspect", "cwd": cwd, "inputs": inputs});
    if !matches!(machine, Machine::Windows) {
        // Where the machine keeps the installed helper (jobs_boot.py).
        request["root"] = json!(new_root(&machine));
    }
    if let Some((paths, exclude)) = git {
        request["git"] = json!({"guardPaths": paths, "guardExclude": exclude});
    }
    let reply = match call(programs, &machine, request).await {
        Reply::Answer(reply) if reply["status"] == "inspected" && reply["hostId"].is_string() => reply,
        Reply::Answer(reply) => anyhow::bail!("The inputs could not be read on {name}, so nothing was submitted: {}",
            reply["status"].as_str().unwrap_or("no status")),
        Reply::Refused(message) | Reply::NoAnswer(message) | Reply::Broken(message) | Reply::Unusable(message) => {
            anyhow::bail!("The inputs could not be read on {name}, so nothing was submitted: {message}")
        }
    };
    let files = reply["files"].as_array().cloned().unwrap_or_default();
    let mut problems: Vec<String> = files
        .iter()
        .filter_map(|f| f["problem"].as_str().map(|why| format!("{}: {why}", f["path"].as_str().unwrap_or_default())))
        .collect();
    problems.extend(reply["problem"].as_str().map(str::to_owned));
    anyhow::ensure!(problems.is_empty(), "Inputs on {name} cannot be frozen, so nothing was submitted: {}", problems.join("; "));
    // One entry per input, in order, each a file there with its digest, at
    // that machine's own kind of absolute path (on Windows, the final path
    // Windows gave: a drive path, or a network one a mapped drive leads to).
    let absolute = |path: &str| if windows { windows_final_path(path) } else { path.starts_with('/') };
    let hex = |sha: &str| sha.len() == 64 && sha.bytes().all(|b| b.is_ascii_hexdigit());
    // The explicit inputs first, in order; then, with guardGit, each changed
    // tracked file there, by absolute path (sha256 null: Git lists it as
    // deleted, frozen as missing as on this host).
    let (given, tracked) = files.split_at(inputs.len().min(files.len()));
    let frozen = given.len() == inputs.len() && given.iter().zip(inputs).all(|(file, given)| {
        file["path"] == given.as_str() && file["absolutePath"].as_str().is_some_and(absolute)
            && file["sha256"].as_str().is_some_and(hex)
    }) && (git.is_some() || tracked.is_empty()) && tracked.iter().all(|file| {
        file["tracked"] == true && file["path"].as_str().is_some_and(absolute) && file["absolutePath"].as_str().is_some_and(absolute)
            && (file["sha256"].is_null() || file["sha256"].as_str().is_some_and(hex))
    });
    anyhow::ensure!(frozen, "The inputs could not be read on {name}, so nothing was submitted: its reply does not name each input with its digest");
    let mut snapshot = json!({"cwd": cwd, "remote": true, "hostId": reply["hostId"], "frozenOn": frozen_on, "files": files, "totalBytes": reply["totalBytes"],
        "scope": format!("Inputs are files on {name}, frozen there by SHA-256 at submit with the machine that answered, and checked again there before the command runs. Nothing on this host is read for them")});
    if git.is_some() {
        let state = &reply["git"];
        let named = state.is_null() || ["root", "head", "statusSha256"].iter().all(|key| state[*key].is_string());
        anyhow::ensure!(reply.get("git").is_some() && named,
            "The Git state could not be read on {name}, so nothing was submitted: its reply does not name it");
        let mut state = state.clone();
        if state.is_object() {
            state["hostId"] = reply["hostId"].clone();
        }
        snapshot["git"] = state;
        snapshot["scope"] = json!(format!("Frozen on {name} at submit by its own helper, with the machine that answered, and checked again there before the command runs: the Git HEAD of cwd's work tree there (with guardPaths, only the tracked content under those paths), its changed tracked files and the explicit small inputs, by SHA-256. Untracked or ignored data, submodule contents and changes after launch are not frozen, and nothing on this host is read for them"));
    }
    Ok(snapshot)
}

/// A final path as Windows names a file: C:\... or \\server\share\...
fn windows_final_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    let drive = bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\';
    (drive || path.starts_with(r"\\") && !path.starts_with(r"\\?\") && !path.starts_with(r"\\.\"))
        && !path.chars().any(char::is_control)
}

/// What this executor can and cannot do, recorded with each remote job.
pub(super) fn capabilities() -> Value {
    json!({
        "executor": "ssh",
        "platform": "Linux",
        "limits": "Declared CPU, RAM and swap go with each attempt. Where the account's systemd user manager has the controllers, the helper holds memory (and CPU, where the cpu controller is delegated) in the attempt's own transient scope and reads them back before the command runs; swap only where the kernel accounts it, and nothing unless the account lingers (a scope of a user manager that may stop with the last session is not made). The machine's mode decides the rest: strict (a machine added now) starts nothing it cannot hold, limited runs and records what is only declared, and a machine registered before limits only records them, as before. Each attempt records what was held, and nothing limits the machine's own load",
        "slots": SLOTS,
        "admission": "Per machine: at most maxJobs attempts (2 unless set), within the machine's own budget when one is set; this host's budget is not used",
        "gpu": "By device UUID on that machine, as for local jobs: its remote session runs one NVIDIA GPU reader there while a GPU Job for it is queued or holds its slot, and a GPU Job starts only on a reading at most 60 s old, with CUDA_VISIBLE_DEVICES set to the devices reserved. Free memory is the whole card's, other programs and other Cores included; admission, not isolation",
        "pause": "Only for an attempt that runs in a scope of its own on that machine (its limits are held there: strict, or limited on an account that lingers): its scope is frozen through the account's systemd and read back from its cgroup, as for local jobs; its memory and the machine's reservation stay, and its timeout keeps counting. Otherwise unavailable, with the reason: nothing is stopped with signals instead",
        "inputs": "Files on that machine, frozen there by SHA-256 at submit and checked again there before the command runs; one that changed stops the start",
        "guardGit": "On the machine: its helper freezes cwd's Git work tree there at submit, with the Git on that account's PATH, by the rules, bounds and words of local jobs (HEAD, or with guardPaths only the content under those paths, and the changed tracked files, which count with the inputs), and checks it again there before the command runs; a change rejects the start",
        "artifacts": "Checked on that machine after a clean exit, as for local jobs; recorded with path, size and SHA-256, and whether a file was already at the path before the command ran (noted, not judged: a file left there earlier passes if it meets the rules); never copied here: a download streams it from there, refused or cut off unless it is still that file",
        "outputs": "Files on that machine, streamed from there as they are now when one is downloaded; never copied here",
        "downloads": "One at a time per machine, the whole file (no ranges), over a connection of its own",
        "processes": "Cancel and timeouts stop the attempt's own process group, checking each process (boot, PID, start time) before signalling it. A process group is not a cgroup: a process that starts its own session or group leaves it and is not stopped",
        "bootId": null,
    })
}

/// The same for a Mac reached over SSH (T-186): macOS has no cgroup, so
/// nothing there holds a declared limit, and nothing is paused.
pub(super) fn darwin_capabilities() -> Value {
    let mut value = capabilities();
    value["platform"] = json!("macOS");
    value["limits"] = json!("Declared CPU, RAM and swap are reserved for this Core's admission (the machine's maxJobs and its own budget, when set) and recorded with each attempt; macOS holds none of them: it has no cgroup, so nothing caps the command's CPU share or memory. The machine's mode decides the rest: strict starts nothing there, limited runs and records them as declared only, and a machine registered before limits only records them. Nothing limits the machine's own load");
    value["pause"] = json!("unavailable: pause freezes only an attempt's own scope, and macOS gives an attempt none; nothing is stopped with signals instead");
    value["gpu"] = json!("unavailable: macOS has no NVIDIA GPU");
    value
}

/// The same for This Mac, a macOS Core's own Jobs (YN-108 M2c): a Mac's
/// helper and limits, this Core's budget, and what needs Linux refused.
pub(super) fn mac_capabilities() -> Value {
    let mut value = darwin_capabilities();
    value["executor"] = json!(MAC);
    value["limits"] = json!("Every attempt runs in the limited mode, as on a Mac reached over SSH (YN-104): declared CPU, RAM and swap are reserved from this Core's Jobs budget for admission and recorded with each attempt, and macOS holds none of them: it has no cgroup, so nothing caps the command's CPU share or memory, and one Job can use the whole Mac");
    value["admission"] = json!("This Core's Jobs budget and its maxActive (Settings → Jobs), as local Jobs on Linux: at most maxActive attempts at once, within the budget, which is used only to queue and record them");
    if let Some(fields) = value.as_object_mut() {
        // Its slots are this Core's maxActive, not a machine's own.
        fields.remove("slots");
    }
    value["inputs"] = json!("Files on this Mac, frozen by SHA-256 at submit by the Jobs helper and checked again before the command runs; one that changed stops the start");
    value["guardGit"] = json!("On this Mac, as on a machine over SSH: the Jobs helper freezes cwd's Git work tree at submit with the Command Line Tools' git, by the rules of local jobs, and checks it again before the command runs");
    value["artifacts"] = json!("Checked on this Mac after a clean exit, as for local jobs; recorded with path, size and SHA-256, and whether a file was already at the path before the command ran; a download streams it through the Jobs helper, refused or cut off unless it is still that file");
    value["outputs"] = json!("Files on this Mac, streamed through the Jobs helper as they are now when one is downloaded");
    value["unavailable"] = json!("GPU admission, pause, a CPU range, exclusive, runs of stages, services and checkpoints need Linux with a systemd user manager: they are refused, with the reason, before anything is queued");
    value
}

/// What a job is told before its machine has named its platform (T-186):
/// what is held there depends on it, so nothing is promised yet.
pub(super) fn unknown_capabilities() -> Value {
    let mut value = capabilities();
    value["platform"] = json!("unknown");
    value["limits"] = json!("Not known yet: what can be held depends on the machine's platform, which Core learns when it first reaches the machine for an attempt; these capabilities are then replaced by that platform's. On Linux the account's systemd may hold memory and CPU in the attempt's own scope (strict starts nothing it cannot hold); on macOS nothing is held, and strict starts nothing. Until then, read the declared CPU, RAM and swap as reserved for this Core's admission and recorded, not as held");
    value["pause"] = json!("Not known yet: decided by the machine's platform and what it holds there, once it has answered");
    value
}

/// What a remote attempt is told it gets, by the platform its machine's
/// helper named at hello (T-186); not known before any attempt reached it.
pub(super) fn capabilities_for(platform: Option<&str>) -> Value {
    match platform {
        Some("Darwin") => darwin_capabilities(),
        Some("Linux") => capabilities(),
        _ => unknown_capabilities(),
    }
}

/// The same for Windows on this PC.
pub(super) fn windows_capabilities() -> Value {
    json!({
        "executor": "windows",
        "platform": "Windows",
        "limits": "Declared CPU and RAM are held by the attempt's Job Object, read back before the command runs: a hard cap on its share of all this PC's processors, and a job-wide limit on committed memory (paging file included, not resident memory as a Linux cgroup counts: an allocation beyond it fails, nothing is killed)",
        "admission": "Windows and this WSL are one PC: a Windows attempt reserves from this host's Jobs budget beside its Linux jobs, and at most Windows' maxJobs attempts run at once (2 unless the user set 1–64 in this host's Jobs settings; only a ceiling, never extra budget)",
        "slots": SLOTS,
        "gpu": "unavailable",
        "pause": "unavailable",
        "guardGit": "unavailable: list the files to freeze as inputs",
        "inputs": "Files on this PC's Windows, read by the native helper there (never through /mnt): frozen by SHA-256 and their final path at submit, and checked again while the command is still suspended, before it runs; one that changed stops the start. A check before the start, not a read-only snapshot while it runs",
        "artifacts": "Checked by the native helper on Windows after a clean exit, by the same rules as local jobs (json and jsonl by a syntax check of its own that follows Python's json reading, with stated bounds: nesting deeper than 1000 levels or an integer of more than 4300 digits leaves the check not completed); recorded with the final path, size and SHA-256, and whether a file was already at the path; never copied here",
        "outputs": "unavailable",
        "processes": "Each attempt's command runs in its own Windows Job Object, which its child processes join; cancel and timeouts terminate that Job Object, and the outcome is written only once it holds no process. What is still in it 5 s after the command exits (Windows' console host closes by then) is stopped and reported",
        "bootId": null,
    })
}

/// What the built-in Windows machine is recorded as on a Job.
pub(super) fn windows_snapshot() -> Value {
    json!({"id": WINDOWS, "name": WINDOWS_NAME, "kind": "windows"})
}

/// What This Mac is recorded as on a Job.
pub(super) fn mac_snapshot() -> Value {
    json!({"id": MAC, "name": MAC_NAME, "kind": MAC})
}

/// Whether this Core runs on a Mac, so that the built-in machine `mac` can
/// be offered at all.
pub(super) fn mac_available() -> bool {
    cfg!(target_os = "macos")
}

/// The machine a remote Job is accepted for, with the SSH destination it was
/// registered with then.
pub(super) fn machine_snapshot(machine: &RemoteMachine) -> Value {
    json!({"id": machine.id, "name": machine.name, "kind": "ssh", "target": machine.target})
}

/// The SSH machine as registered now, read inside the caller's transaction.
pub(super) fn machine_settings(tx: &rusqlite::Connection, id: &str) -> Result<Option<RemoteMachine>> {
    use rusqlite::OptionalExtension;
    let raw: Option<String> = tx.query_row("SELECT data FROM machines WHERE id=?1", [id], |r| r.get(0)).optional()?;
    Ok(raw.map(|raw| serde_json::from_str(&raw)).transpose()?)
}

/// What the attempts holding a slot on this machine reserve of its budget.
pub(super) fn machine_reserved(tx: &rusqlite::Connection, id: &str) -> Result<super::Resources> {
    let mut q = tx.prepare("SELECT data FROM local_jobs WHERE reserved=1 AND json_extract(data,'$.executor.machineId')=?1")?;
    let mut total = super::Resources::default();
    for row in q.query_map([id], |r| r.get::<_, String>(0))? {
        let value: Value = serde_json::from_str(&row?)?;
        total.add(&serde_json::from_value::<super::Resources>(value["reservation"].clone())?);
    }
    Ok(total)
}

/// The registered machine read inside the caller's transaction (see
/// Store::create_job), or the refusal when it is not registered.
pub(super) fn registered_machine(tx: &rusqlite::Connection, id: &str) -> Result<Value> {
    use rusqlite::OptionalExtension;
    if id == WINDOWS {
        // Tests drive it with a stand-in for the Windows helper on any host.
        anyhow::ensure!(cfg!(test) || windows_available(),
            "machineId windows is Windows on the PC this Core's WSL runs on; this Core does not run in WSL with Windows interop on");
        return Ok(windows_snapshot());
    }
    if id == MAC {
        // Tests drive it with a stand-in for the Mac's python3 on any host.
        anyhow::ensure!(cfg!(test) || mac_available(),
            "machineId mac is the Mac a macOS Core runs on; this Core runs on {}", std::env::consts::OS);
        return Ok(mac_snapshot());
    }
    let raw: Option<String> = tx
        .query_row("SELECT data FROM machines WHERE id=?1", [id], |r| r.get(0))
        .optional()?;
    let machine: RemoteMachine =
        serde_json::from_str(&raw.context("machineId is not a registered SSH machine of this Workspace")?)?;
    Ok(machine_snapshot(&machine))
}

/// An SSH machine's first-run facts (YN-280), from its Jobs helper's
/// preflight, run as a start there runs (through the boot, which installs the
/// helper first if it is not there, creating the data root and its helpers
/// folder owner-only as a first Job would): see machine_first_run.rs. Over a
/// connection of its own, as the check's probe: a machine check shows that a
/// new connection signs in, never this Core's shared one (review R1).
pub(crate) async fn machine_preflight(machine: &crate::remote::RemoteMachine) -> crate::machine_first_run::Preflight {
    use crate::machine_first_run::Preflight;
    let request = json!({"action": "preflight", "root": machine.root()});
    // Library tests: a machine that stands in for SSH answers it itself.
    #[cfg(test)]
    if let Some(answer) = crate::remote::stand_in_answer(machine) {
        return match answer(&request) {
            Ok(reply) if reply["status"] == "preflight" => Preflight::Answered(reply),
            Ok(reply) => Preflight::Failed(format!("it answered {reply}")),
            Err(error) => Preflight::Failed(format!("{error:#}")),
        };
    }
    let machine = Machine::Ssh(machine.clone());
    let programs = Programs { ssh: SSH, windows: None, mux: None, mac: MAC_TOOLS };
    match call(&programs, &machine, request).await {
        Reply::Answer(reply) if reply["status"] == "preflight" => Preflight::Answered(reply),
        Reply::Answer(reply) => Preflight::Failed(format!("the Jobs helper answered {}", reply["status"])),
        Reply::Unusable(why) => Preflight::Unusable(why),
        Reply::Refused(why) | Reply::NoAnswer(why) | Reply::Broken(why) => Preflight::Failed(why),
    }
}

/// The python3 a registered machine runs its helper with, from one hello:
/// for a command Core builds itself to run there (the cleanup inventory,
/// YN-74 ④a). Err says why none can run, in the machine's own words.
pub(crate) struct PythonThere {
    pub name: String,
    pub platform: String,
    pub version: String,
    /// Absolute, or empty when that python3 could not name itself.
    pub executable: String,
    /// The absolute data root a start there goes to (created at the start).
    pub root: String,
}

pub(crate) async fn python_there(ws: &Workspace, ssh: &str, machine_id: &str) -> std::result::Result<PythonThere, String> {
    let id = machine_id.to_owned();
    let machine = ws.stored(move |s| s.machine(&id)).await.map_err(|e| format!("{e:#}"))?;
    let machine = Machine::Ssh(machine);
    let name = machine.name().to_owned();
    // A stand-in program (tests) shares no connection, as tick's does not.
    let programs = Programs { ssh, windows: None, mux: (ssh == SSH).then_some(super::ssh_mux::shared()), mac: MAC_TOOLS };
    let reply = match call(&programs, &machine, json!({"action": "hello", "root": new_root(&machine)})).await {
        Reply::Answer(reply) if reply["status"] == "hello" => reply,
        Reply::Answer(_) => return Err(format!("{name} did not answer as the Jobs helper does")),
        Reply::Unusable(why) => return Err(format!("python3 cannot run on {name}: {why}")),
        Reply::Refused(why) | Reply::NoAnswer(why) | Reply::Broken(why) => return Err(format!("{name} did not answer: {why}")),
    };
    let root = pinned_root(&machine, &reply).ok_or_else(|| format!("{name} named no data root Core can use"))?;
    let executable = reply["executable"].as_str().filter(|path| path.starts_with('/') && !path.chars().any(char::is_control));
    Ok(PythonThere {
        name,
        platform: reply["platform"].as_str().unwrap_or_default().to_owned(),
        version: reply["python"].as_str().unwrap_or_default().to_owned(),
        executable: executable.unwrap_or_default().to_owned(),
        root,
    })
}
