//! Machine checks. A check records what Core could reach and run at that
//! moment; it is never a live status, and nothing re-runs it in the
//! background. Results live apart from machine configuration.
//!
//! The user's own check (`Trigger::Manual`: the Machines page, the check
//! after a sign-in) is the one that may end a stop of the machine's remote
//! session. An automatic one (`Trigger::Auto`, `POST
//! /api/machines/{id}/auto-check`, YN-293), which a page makes by itself,
//! reads and records the same things and never does: it joins a check of
//! the machine, as stored, that is already running, and otherwise runs one
//! of its own. Every check runs as its own task, so a caller that leaves
//! takes nothing from the others.
use crate::{remote::{self, RemoteMachine}, remote_service::CheckTicket, store::Store, workspace::Workspace};
use anyhow::{Context, Result};
use futures_util::{future::{BoxFuture, Shared}, FutureExt};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, path::Path, process::Stdio, sync::Arc, time::Instant};
use tokio::{process::Command, time::{timeout, Duration}};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HostFacts {
    pub hostname: String,
    pub platform: String,
    pub home: String,
    /// The user Core's commands run as there (YN-283): on the Core host
    /// Core's own, on an SSH machine the one SSH signs in as.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
}

/// Whether a Harness CLI was found and answered `--version`. Finding it does
/// not prove that it is signed in or that a model request would succeed.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HarnessCheck {
    pub harness: String,
    pub supported: bool,
    pub found: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executable: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Claude Code: what its own `claude auth status` said, on the Core host
    /// run as Core runs it, on an SSH machine run as SSH runs it there (the
    /// check's own probe). None where it was not asked or did not say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sign_in: Option<SignIn>,
    /// Codex (YN-283): its login as this check read it there; None where it
    /// was not read (Codex not found, or a contained machine, where Codex
    /// doesn't run).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<CodexAccount>,
}

/// A machine's Codex login as its check read it (YN-283): Codex's own
/// `account/read` and, for a ChatGPT login, its `codex` limit's week, asked
/// of a model-less app-server in that machine's environment as routing asks
/// it (YN-175): `routing_readings::quota::codex_login` on the Core host, the
/// helper's `quota` on an SSH machine. A read, never a sign-in. How it is
/// signed in, the plan Codex named and the week; never an email, account ID
/// or token. What could not be read is said with why, never taken for
/// signed out, and an API key never has a plan or week.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CodexAccount {
    /// `signedIn`, `signedOut` or `unknown`.
    pub state: String,
    /// Codex's account type: `chatgpt`, `apiKey`, ...; None when it didn't say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    /// A ChatGPT login's plan, as Codex named it; None when it didn't say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
    /// A ChatGPT login's week, as routing reads it: `{leftPct, resetsAt}`,
    /// each null when Codex didn't say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub week: Option<serde_json::Value>,
    /// Why the login, or a ChatGPT login's week, is unknown, as a code
    /// (`codexTimeout`, `codexUnreadable`, `codexMissing`, `limitsUnreadable`,
    /// `machineUnreachable`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// A Codex login's answer (`codex_login`, or a machine helper's `quota`), as
/// a CodexAccount.
pub fn codex_account_of(answer: &serde_json::Value) -> CodexAccount {
    let code = answer["error"].as_str().filter(|code| !code.is_empty() && code.len() <= 40
        && code.chars().all(|c| c.is_ascii_alphanumeric())).map(str::to_owned);
    match answer["signedIn"].as_bool() {
        Some(false) => CodexAccount { state: "signedOut".into(), ..Default::default() },
        Some(true) => {
            let method = short_name(&answer["accountType"]);
            if method.as_deref() != Some("chatgpt") {
                return CodexAccount { state: "signedIn".into(), method, ..Default::default() };
            }
            let week = Some(crate::routing_readings::quota::codex_windows(&answer["limits"])["week"].clone()).filter(|week| week.is_object());
            let detail = week.is_none().then(|| code.unwrap_or_else(|| "limitsUnreadable".into()));
            CodexAccount { state: "signedIn".into(), method, plan: crate::routing_readings::quota::codex_plan(&answer["plan"]), week, detail }
        }
        None => CodexAccount { state: "unknown".into(), detail: Some(code.unwrap_or_else(|| "codexUnreadable".into())), ..Default::default() },
    }
}

/// One answer of `claude auth status --json`, and nothing of the account:
/// whether it is signed in, the method's short name, the folder it uses, and
/// (YN-283) its API provider, an API key's source by name and when a stored
/// login is expected to end. Never its email, organization or any token. A
/// failed, timed-out or unreadable answer is `unknown` with the reason,
/// never taken for signed out.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SignIn {
    /// `signedIn`, `signedOut` or `unknown`; on an SSH machine that keeps
    /// its Agents contained, `notSetUp` while the folders its sessions use
    /// are not made yet (with `folder` the one Claude will use there): the
    /// CLI was found, its login not asked, and a sign-in's start makes them.
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    /// The configuration folder it reported using (`configDirectory`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// `apiProvider`: `firstParty`, or the cloud platform it runs on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    /// `apiKeySource` of an API key login: one of KEY_SOURCES, never the key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_source: Option<String>,
    /// `loginExpiresAt` (Claude Code 2.1.318+): a stored login's latest
    /// expected end, as RFC 3339; None when it gave none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
}

/// The `apiKeySource` names Claude Code reports; any other value is not kept.
pub const KEY_SOURCES: &[&str] = &["ANTHROPIC_API_KEY", "apiKeyHelper", "/login managed key"];

/// A short name it reported (a method or provider), kept only when it looks like one.
fn short_name(value: &serde_json::Value) -> Option<String> {
    value.as_str().filter(|name| !name.is_empty() && name.len() <= 40
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))).map(Into::into)
}

/// `loginExpiresAt` as RFC 3339, from a time string or epoch milliseconds.
fn expiry(value: &serde_json::Value) -> Option<String> {
    let at = match value {
        serde_json::Value::String(text) if text.len() <= 64 => chrono::DateTime::parse_from_rfc3339(text).ok()?.with_timezone(&chrono::Utc),
        serde_json::Value::Number(ms) => chrono::DateTime::from_timestamp_millis(ms.as_i64()?)?,
        _ => return None,
    };
    Some(at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
}

/// What `claude auth status --json` answered, as a SignIn; None when it did
/// not say whether it is signed in.
pub fn sign_in_of(status: &serde_json::Value) -> Option<SignIn> {
    let signed_in = status.get("loggedIn")?.as_bool()?;
    Some(SignIn {
        state: if signed_in { "signedIn" } else { "signedOut" }.into(),
        method: short_name(&status["authMethod"]),
        folder: status["configDirectory"].as_str().filter(|folder| !folder.is_empty() && folder.len() <= 4096).map(Into::into),
        detail: None,
        provider: short_name(&status["apiProvider"]),
        key_source: status["apiKeySource"].as_str().filter(|source| KEY_SOURCES.contains(source)).map(Into::into),
        expires_at: expiry(&status["loginExpiresAt"]),
    })
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FolderCheck {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MachineCheck {
    pub machine_id: String,
    pub started_at: String,
    pub checked_at: String,
    pub duration_ms: u64,
    /// Core reached the machine: itself, or SSH plus the helper for SSH machines.
    pub reachable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<HostFacts>,
    #[serde(default)]
    pub harnesses: Vec<HarnessCheck>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_folder: Option<FolderCheck>,
    /// An SSH machine's first-run items (YN-280): what a first Job or Agent
    /// there needs, each with where it is fixed. Empty for the Core host and
    /// for a check from before them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub first_run: Vec<crate::machine_first_run::FirstRunItem>,
}

/// Why an SSH machine's check was not kept (`Store::record_ssh_machine_check`):
/// the machine was changed or removed while it was being checked. Answered
/// with its `code` (server.rs), and kept as this type for every caller of a
/// shared check (`unshared`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CheckRefused {
    MachineChanged,
    MachineRemoved,
}

impl CheckRefused {
    pub fn code(self) -> &'static str {
        match self {
            CheckRefused::MachineChanged => "machine_changed",
            CheckRefused::MachineRemoved => "machine_removed",
        }
    }
}

impl std::fmt::Display for CheckRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            CheckRefused::MachineChanged => "This machine was changed while it was being tested; test it again",
            CheckRefused::MachineRemoved => "This machine was removed while it was being tested",
        })
    }
}

impl std::error::Error for CheckRefused {}

/// What a check of an SSH machine was given, and so what it describes: the
/// fields `Store::record_ssh_machine_check` compares with the record as
/// stored, the same ones whose change drops the last check
/// (`Store::update_machine`). The Core host's is always the same.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct CheckKey {
    target: String,
    codex: String,
    default_cwd: String,
    root: String,
    contained: bool,
}

impl CheckKey {
    fn of(machine: Option<&RemoteMachine>) -> CheckKey {
        machine.map_or_else(CheckKey::default, |machine| CheckKey {
            target: machine.target.clone(),
            codex: machine.codex.clone(),
            default_cwd: machine.default_cwd.clone(),
            root: machine.root().to_owned(),
            contained: machine.contained,
        })
    }
}

/// What an SSH machine runs on, as Core last learnt it (YN-104): its newest
/// check when that reached it, else what the newest Job attempt at its
/// current SSH destination was told at hello (Store::attempt_platforms); None
/// before either. Read only for the Machines page, never saved with the
/// machine: whether an attempt runs as on a Mac is decided at its own hello.
pub fn known_platform(machine: &RemoteMachine, check: Option<&MachineCheck>,
    attempts: &HashMap<(String, String), String>) -> Option<String> {
    check.filter(|check| check.reachable).and_then(|check| check.host.as_ref()).map(|host| host.platform.clone())
        .or_else(|| attempts.get(&(machine.id.clone(), machine.target.clone())).cloned())
}

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS machine_checks(
            machine_id TEXT PRIMARY KEY, started_ms INTEGER NOT NULL, data TEXT NOT NULL);",
    )?;
    Ok(())
}

impl Store {
    /// Keeps the most recently *started* check, so a slow earlier check that
    /// finishes late cannot replace a newer result.
    pub fn record_machine_check(&self, check: &MachineCheck, started_ms: i64) -> Result<MachineCheck> {
        let db = self.db.write()?;
        upsert_check(&db, check, started_ms)
    }

    /// An SSH machine's check, kept only while the machine is still the one
    /// it reached: an edit or removal during a check (which can take many
    /// seconds) leaves it describing nothing stored, so it is refused. What
    /// the probe was given counts, data root and `contained` included: the
    /// same fields whose change drops the last check (Store::update_machine).
    /// Refused as `CheckRefused`.
    pub fn record_ssh_machine_check(&self, check: &MachineCheck, started_ms: i64, probed: &RemoteMachine) -> Result<MachineCheck> {
        let db = self.db.write()?;
        let raw: Option<String> = db.query_row(
            "SELECT data FROM machines WHERE id=?1", [&probed.id], |r| r.get(0)).optional()?;
        let Some(raw) = raw else { return Err(CheckRefused::MachineRemoved.into()) };
        let stored: RemoteMachine = serde_json::from_str(&raw)?;
        if CheckKey::of(Some(&stored)) != CheckKey::of(Some(probed)) {
            return Err(CheckRefused::MachineChanged.into());
        }
        upsert_check(&db, check, started_ms)
    }

    pub fn machine_checks(&self) -> Result<HashMap<String, MachineCheck>> {
        let db = self.db.read()?;
        let mut query = db.prepare("SELECT machine_id,data FROM machine_checks")?;
        let rows = query.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        let mut checks = HashMap::new();
        for row in rows {
            let (id, data) = row?;
            // A record this build cannot read is reported as never checked.
            if let Ok(check) = serde_json::from_str(&data) {
                checks.insert(id, check);
            }
        }
        Ok(checks)
    }
}

pub(crate) fn find_executable(program: &str) -> Option<String> {
    let candidate = Path::new(program);
    let candidates: Vec<std::path::PathBuf> = if candidate.components().count() > 1 {
        vec![candidate.to_path_buf()]
    } else {
        std::env::var_os("PATH")
            .map(|path| std::env::split_paths(&path).map(|dir| dir.join(program)).collect())
            .unwrap_or_default()
    };
    candidates.into_iter().find_map(|path| {
        let metadata = std::fs::metadata(&path).ok()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if metadata.permissions().mode() & 0o111 == 0 {
                return None;
            }
        }
        metadata.is_file().then(|| std::fs::canonicalize(&path).unwrap_or(path).to_string_lossy().into_owned())
    })
}

/// Runs `program --version` without a shell, with a bounded wait.
async fn version_of(harness: &str, program: &str, missing: &str) -> HarnessCheck {
    let mut check = HarnessCheck { harness: harness.into(), supported: true, ..Default::default() };
    let Some(executable) = find_executable(program) else {
        check.error = Some(missing.into());
        return check;
    };
    check.executable = Some(executable.clone());
    let run = Command::new(&executable).arg("--version")
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true).output();
    match timeout(Duration::from_secs(10), run).await {
        Err(_) => check.error = Some(format!("{program} --version did not answer within 10 seconds")),
        Ok(Err(error)) => check.error = Some(format!("Could not run {program}: {error}")),
        Ok(Ok(output)) if !output.status.success() => {
            let stderr = String::from_utf8_lossy(&output.stderr);
            check.error = Some(format!("{program} --version failed: {}", stderr.trim().chars().take(300).collect::<String>()));
        }
        Ok(Ok(output)) => {
            check.found = true;
            check.version = Some(String::from_utf8_lossy(&output.stdout).trim().chars().take(200).collect());
        }
    }
    check
}

fn local_hostname() -> String {
    std::fs::read_to_string("/proc/sys/kernel/hostname")
        .ok()
        .or_else(|| std::process::Command::new("hostname").output().ok()
            .filter(|o| o.status.success()).map(|o| String::from_utf8_lossy(&o.stdout).into_owned()))
        .map(|name| name.trim().to_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "unknown".into())
}

/// The account Core runs as, by its user ID's entry (`getpwuid_r`, where
/// Core links libc: Linux with glibc and macOS, as `updates::start`'s
/// `user_info`); USER when that has none, and elsewhere.
fn local_user() -> Option<String> {
    #[cfg(any(all(target_os = "linux", target_env = "gnu"), target_os = "macos"))]
    {
        // getpwuid_r into a buffer of our own: no shared static entry.
        let mut entry: libc::passwd = unsafe { std::mem::zeroed() };
        let mut found: *mut libc::passwd = std::ptr::null_mut();
        let mut buffer = vec![0 as libc::c_char; 4096];
        // SAFETY: every pointer refers to storage that outlives the call.
        let status = unsafe { libc::getpwuid_r(libc::geteuid(), &mut entry, buffer.as_mut_ptr(), buffer.len(), &mut found) };
        if status == 0 && !found.is_null() && !entry.pw_name.is_null() {
            let name = unsafe { std::ffi::CStr::from_ptr(entry.pw_name) }.to_string_lossy().into_owned();
            if !name.is_empty() {
                return Some(name);
            }
        }
    }
    std::env::var("USER").ok().filter(|name| !name.is_empty() && name.len() <= 256)
}

fn platform_name() -> String {
    // Same wording as Python's platform.system() on SSH machines.
    match std::env::consts::OS {
        "linux" => "Linux".into(),
        "macos" => "Darwin".into(),
        "windows" => "Windows".into(),
        other => other.into(),
    }
}

fn millis(at: chrono::DateTime<chrono::Utc>) -> i64 {
    at.timestamp_millis()
}

fn stamp(at: chrono::DateTime<chrono::Utc>) -> String {
    at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

async fn check_local(ws: &Workspace) -> (HostFacts, Vec<HarnessCheck>, FolderCheck) {
    let host = HostFacts {
        hostname: local_hostname(),
        platform: platform_name(),
        home: dirs::home_dir().map(|h| h.to_string_lossy().into_owned()).unwrap_or_default(),
        user: local_user(),
    };
    let mut codex = version_of("codex", ws.codex_program(), "Codex was not found on Core's PATH").await;
    if codex.found {
        // Its login, as routing reads the host's own (YN-283): a read only.
        let answer = crate::routing_readings::quota::codex_login(ws.codex_program(), &[]).await;
        codex.account = Some(codex_account_of(&answer));
    }
    let mut claude = version_of("claude", "claude", "Claude Code was not found on Core's PATH").await;
    // The Claude harness also runs Yuzuno's Node bridge on this host.
    let node = std::env::var("YUZUNO_NODE").unwrap_or_else(|_| "node".into());
    if claude.found && find_executable(&node).is_none() {
        claude.found = false;
        claude.error = Some(format!("Claude Code was found, but {node} (needed by Yuzuno's Claude bridge) was not"));
    }
    if claude.found {
        let executable = claude.executable.clone().unwrap_or_else(|| "claude".into());
        let sign_in = claude_sign_in(&executable, Duration::from_secs(15)).await;
        // Only a clear "not logged in" makes it unusable; an unknown answer
        // leaves it found, with the reason kept in sign_in.
        if sign_in.state == "signedOut" {
            claude.found = false;
            let config = std::env::var("CLAUDE_CONFIG_DIR").ok().filter(|dir| !dir.is_empty());
            claude.error = Some(local_claude_login_hint(&host.hostname, &executable, config.as_deref(),
                sign_in.folder.as_deref(), sign_in.method.as_deref()));
        }
        claude.sign_in = Some(sign_in);
    }
    let folder = match std::fs::canonicalize(&ws.default_cwd) {
        Ok(path) if path.is_dir() => FolderCheck {
            path: ws.default_cwd.clone(), resolved: Some(path.to_string_lossy().into_owned()), error: None },
        Ok(_) => FolderCheck { path: ws.default_cwd.clone(), resolved: None, error: Some("Not a folder".into()) },
        Err(error) => FolderCheck { path: ws.default_cwd.clone(), resolved: None, error: Some(error.to_string()) },
    };
    let dsh = dsh_check(&ws.data_dir).await;
    (host, vec![codex, claude, dsh], folder)
}

/// DeepSeek Harness (YN-119 S4b), on the Core host only: the dsh this Core
/// starts (`YUZUNO_DSH_BIN`, else `dsh` on Core's PATH), its `--version` read
/// in Core's own folder and judged as each start judges it (§5.1): found when
/// a start would take it, with its note when it is newer than the verified one.
async fn dsh_check(data: &Path) -> HarnessCheck {
    dsh_check_of(&crate::dsh::program(), data).await
}

async fn dsh_check_of(program: &Path, data: &Path) -> HarnessCheck {
    let mut check = HarnessCheck { harness: "dsh".into(), supported: true, ..Default::default() };
    let Some(executable) = find_executable(&program.to_string_lossy()) else {
        check.error = Some("DeepSeek Harness (dsh) was not found on Core's PATH or at YUZUNO_DSH_BIN".into());
        return check;
    };
    check.executable = Some(executable);
    match crate::dsh_agent::version_in(program, &crate::dsh_agent::version_home(data)).await {
        Ok((version, standing)) => {
            check.found = true;
            check.version = Some(match standing.note() {
                Some(note) => format!("{version} ({note})"),
                None => version.to_string(),
            });
        }
        Err(error) => check.error = Some(format!("{error:#}")),
    }
    check
}

/// `claude auth status --json` run as Core runs Claude: the executable the
/// check found on Core's PATH, with Core's own environment (its
/// CLAUDE_CONFIG_DIR, if any), which the Claude bridge inherits too. No model
/// call. Only what `sign_in_of` keeps is kept; anything it prints about the
/// account is not.
pub(crate) async fn claude_sign_in(executable: &str, wait: Duration) -> SignIn {
    let unknown = |detail: String| SignIn {
        state: "unknown".into(), detail: Some(detail.chars().take(300).collect()), ..Default::default() };
    let run = Command::new(executable).args(["auth", "status", "--json"])
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true).output();
    let output = match timeout(wait, run).await {
        Err(_) => return unknown(format!("`claude auth status` did not answer within {wait:?}")),
        Ok(Err(error)) => return unknown(format!("Could not run `claude auth status`: {error}")),
        Ok(Ok(output)) => output,
    };
    // It may exit non-zero when signed out; what it printed decides.
    let status: Option<serde_json::Value> = serde_json::from_slice(&output.stdout).ok();
    match status.as_ref().and_then(sign_in_of) {
        Some(sign_in) => sign_in,
        None => {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stderr = stderr.trim();
            unknown(format!("`claude auth status --json` ({}) did not say whether it is signed in{}",
                output.status, if stderr.is_empty() { String::new() } else { format!(": {stderr}") }))
        }
    }
}

/// Where and how to sign Claude Code in for Core on the Core host: that host,
/// as the user Core runs as, in the configuration folder Core's Claude uses.
/// Yuzuno never signs in or copies a login itself.
fn local_claude_login_hint(host: &str, executable: &str, config_dir: Option<&str>, reported: Option<&str>, method: Option<&str>) -> String {
    let command = match config_dir {
        Some(dir) => format!("CLAUDE_CONFIG_DIR={} {} auth login", remote::shell_quote(dir), remote::shell_quote(executable)),
        None => format!("{} auth login", remote::shell_quote(executable)),
    };
    // The folder Claude Code itself reported using, else what Core's environment implies.
    let folder = match (reported, config_dir) {
        (Some(folder), Some(_)) => format!("its configuration folder {folder} (Core's CLAUDE_CONFIG_DIR)"),
        (Some(folder), None) => format!("its configuration folder {folder}"),
        (None, Some(dir)) => format!("the folder Core's CLAUDE_CONFIG_DIR names, {dir}"),
        (None, None) => "Claude Code's default folder for that user (~/.claude)".to_owned(),
    };
    format!(
        "Claude Code on the Core host ({host}) is not signed in for Core: `claude auth status`, run as Core runs it, reports \
         not logged in (auth method: {}). Sign in on {host} as the user Core runs as, in {folder}: for example `{command}`, \
         or another method from Claude Code's authentication guide. Then check the machine again.",
        method.unwrap_or("unknown")
    )
}

/// Why Claude Code there cannot run a turn for Yuzuno, and where to sign in.
/// What it reports is a fact; why is only a likely reason. Its login stays
/// there: Yuzuno never copies one over or chooses a method for the user. On
/// a contained machine its sessions use their own configuration folder under
/// the data root (YN-283): a plain `claude auth login` there would sign in
/// the account's own folder instead, so the hint names that folder.
fn claude_login_hint(method: Option<&str>, contained_folder: Option<&str>) -> String {
    let method = method.unwrap_or("unknown");
    match contained_folder {
        Some(folder) => format!(
            "Claude Code is installed there but not logged in for Yuzuno's sessions on this machine: run over SSH with their \
             configuration folder {folder}, `claude auth status` reports not logged in (auth method: {method}). Sign in with \
             this machine's \"Sign in to Claude subscription\" on its Machines page, or in an SSH session there with \
             `CLAUDE_CONFIG_DIR={} claude auth login`, so the login is kept for that folder (in {folder}/.credentials.json when \
             the Keychain is locked) and not for the account's own ~/.claude. Then check the machine again.",
            remote::shell_quote(folder)
        ),
        None => format!(
            "Claude Code is installed there but not logged in for SSH sessions: run over SSH, `claude auth status` reports not logged in (auth method: {method}). \
             One possible reason is a login kept in the macOS Keychain, which an SSH session may not be able to read. \
             Sign in on that machine in a way its SSH sessions can use (for example `claude auth login` in an SSH session there; \
             Claude Code then keeps the login in ~/.claude/.credentials.json when the Keychain is locked), or choose another method from \
             Claude Code's authentication guide. Then check the machine again."
        ),
    }
}

/// An SSH machine's Harness CLIs as the check's probe found them. Claude there
/// runs Yuzuno's bridge on that machine's Node, with that machine's own
/// installed and logged-in CLI. Its sign-in is what the probe's
/// `claude auth status` said, run as SSH runs it: only whether it is signed in
/// and the method's short name. A probe that didn't say (an older helper, or
/// a CLI that didn't answer) leaves it unasked, never signed out.
fn ssh_harnesses(info: &remote::RemoteInfo, contained: bool) -> Vec<HarnessCheck> {
    // As on the Core host, sign-in is said only of a CLI that can run there:
    // with another error (no Node, say), that error is the one that counts.
    let runnable = info.claude_error.is_none() && info.node_error.is_none();
    // A contained machine before its first Claude start: the CLI there runs,
    // and only Yuzuno's folders for it are still to be made, by a sign-in's
    // start. Said as such, so it can be signed in at once rather than read as
    // a missing CLI; like a signed-out one it is not usable until then. A CLI
    // that isn't there or can't run keeps its own error.
    let not_set_up = info.claude_session_unset == Some(true) && runnable && info.claude.is_some();
    let claude_error = info.claude_error.clone().or_else(|| {
        info.node_error.as_ref().map(|_| "Claude Code was found, but node (needed by Yuzuno's Claude bridge) was not".to_owned())
    }).or_else(|| (info.claude_logged_in == Some(false)).then(|| claude_login_hint(info.claude_auth_method.as_deref(),
        info.claude_config_dir.as_deref().filter(|folder| contained && !folder.is_empty() && folder.len() <= 4096))))
    .or_else(|| not_set_up.then(|| "Claude Code is installed there, but Yuzuno's folders for its sessions on this machine \
        are not set up yet. Signing in from this machine's page sets them up.".to_owned()));
    // What the helper passed on, filtered again here as the Core host's answer is.
    let ssh_sign_in = info.claude_logged_in.filter(|_| runnable).and_then(|signed_in| sign_in_of(&serde_json::json!({
        "loggedIn": signed_in, "authMethod": info.claude_auth_method, "configDirectory": info.claude_config_dir,
        "apiProvider": info.claude_api_provider, "apiKeySource": info.claude_api_key_source,
        "loginExpiresAt": info.claude_login_expires_at,
    })));
    let ssh_sign_in = ssh_sign_in.or_else(|| not_set_up.then(|| SignIn {
        state: "notSetUp".into(),
        folder: info.claude_config_dir.as_ref().filter(|folder| !folder.is_empty() && folder.len() <= 4096).cloned(),
        ..Default::default()
    }));
    vec![HarnessCheck {
        harness: "codex".into(), supported: true, found: info.codex_error.is_none() && info.codex.is_some(),
        executable: info.codex.clone(), version: info.codex_version.clone(), error: info.codex_error.clone(), sign_in: None, account: None,
    }, HarnessCheck {
        harness: "claude".into(), supported: true, found: claude_error.is_none() && info.claude.is_some(),
        executable: info.claude.clone(), version: info.claude_version.clone(), error: claude_error, sign_in: ssh_sign_in, account: None,
    }]
}

/// The user's own check (`Trigger::Manual`). Runs one check and stores it,
/// whether it succeeds or fails. Unknown machines are an error; an
/// unreachable machine is a recorded result.
pub async fn check(ws: &Arc<Workspace>, machine_id: &str) -> Result<MachineCheck> {
    check_with(ws, machine_id, Trigger::Manual).await
}

/// Who asked for a check (see the module's note).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Trigger {
    /// The user's own: never joins another, and may end a stop.
    Manual,
    /// One a page makes by itself: joins one running of the machine as
    /// stored, and never ends a stop.
    Auto,
}

/// A check as `trigger` asks for it. The machine is read as stored now, and
/// the check registered before anything else is awaited, so a check asked
/// for later always finds it. The answer is the check stored for the
/// machine once this one was recorded (the latest started), or why it was
/// not: `CheckRefused` when the machine changed or went meanwhile.
pub async fn check_with(ws: &Arc<Workspace>, machine_id: &str, trigger: Trigger) -> Result<MachineCheck> {
    let machine = if machine_id == "local" {
        None
    } else {
        let id = machine_id.to_owned();
        Some(ws.stored(move |store| store.machine(&id)).await.context("Machine is not registered in this Workspace")?)
    };
    let check = ws.machine_checks_running.join_or_start(ws, machine_id, machine, trigger);
    check.await.map_err(|error| unshared(&error))
}

type SharedCheck = Shared<BoxFuture<'static, Result<MachineCheck, Arc<anyhow::Error>>>>;

/// The checks running in this Core, by machine id (YN-293): the newest
/// started of each, which an automatic check of the machine as it is
/// stored joins.
#[derive(Default)]
pub(crate) struct Running(std::sync::Mutex<RunningState>);

#[derive(Default)]
struct RunningState {
    generations: u64,
    /// The newest start stamp given, in milliseconds (`next_start`).
    started_ms: i64,
    runs: HashMap<String, Run>,
}

struct Run {
    generation: u64,
    key: CheckKey,
    check: SharedCheck,
}

impl RunningState {
    /// When a check starting now started: later than every check started
    /// before it in this Core, by a millisecond if need be. Its result is
    /// kept only over a check started no later (`upsert_check`), so of two
    /// started in the same millisecond the older can never replace the
    /// newer one's, a manual check's included.
    fn next_start(&mut self, now: chrono::DateTime<chrono::Utc>) -> chrono::DateTime<chrono::Utc> {
        let ms = millis(now).max(self.started_ms.saturating_add(1));
        self.started_ms = ms;
        chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms).unwrap_or(now)
    }
}

impl Running {
    /// An automatic check joins the running one of the machine as stored;
    /// otherwise a check starts, registered as the machine's newest. A manual
    /// one never joins: an automatic check started before it may have read
    /// the machine before the user acted.
    fn join_or_start(&self, ws: &Arc<Workspace>, id: &str, machine: Option<RemoteMachine>, trigger: Trigger) -> SharedCheck {
        let key = CheckKey::of(machine.as_ref());
        let mut state = self.0.lock().unwrap();
        if trigger == Trigger::Auto {
            if let Some(run) = state.runs.get(id).filter(|run| run.key == key) {
                return run.check.clone();
            }
        }
        state.generations += 1;
        let generation = state.generations;
        let now = chrono::Utc::now();
        #[cfg(test)]
        let now = STARTS_AT.lock().unwrap().iter().find(|(machine, _)| machine == id).map_or(now, |(_, at)| *at);
        let started = state.next_start(now);
        // Only the user's own check of an SSH machine is numbered for its
        // stop (remote_service::registry).
        let ticket = machine.as_ref().filter(|_| trigger == Trigger::Manual).map(|machine| ws.machine_live.check_started(machine));
        let task = tokio::spawn(run(ws.clone(), id.to_owned(), machine, ticket, started, generation));
        let check = async move {
            match task.await {
                Ok(result) => result.map_err(Arc::new),
                Err(error) => Err(Arc::new(anyhow::anyhow!("The check ended before it was recorded: {error}"))),
            }
        }.boxed().shared();
        state.runs.insert(id.to_owned(), Run { generation, key, check: check.clone() });
        check
    }

    #[cfg(test)]
    pub(crate) fn running(&self, id: &str) -> bool {
        self.0.lock().unwrap().runs.contains_key(id)
    }
}

/// Unregisters a check as its task ends, however it ends, unless a newer
/// one of the machine has been registered since. Made as the task first
/// runs, never while `join_or_start` holds the lock.
struct Finished {
    ws: Arc<Workspace>,
    id: String,
    generation: u64,
}

impl Drop for Finished {
    fn drop(&mut self) {
        let mut state = self.ws.machine_checks_running.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.runs.get(&self.id).is_some_and(|run| run.generation == self.generation) {
            state.runs.remove(&self.id);
        }
    }
}

/// A shared check's failure as each of its callers gets it: a refusal as
/// its own type (`CheckRefused`), anything else with its message and causes.
fn unshared(error: &Arc<anyhow::Error>) -> anyhow::Error {
    match error.downcast_ref::<CheckRefused>() {
        Some(refused) => anyhow::Error::new(*refused),
        None => anyhow::Error::new(SharedFailure(error.clone())),
    }
}

#[derive(Debug)]
struct SharedFailure(Arc<anyhow::Error>);

impl std::fmt::Display for SharedFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl std::error::Error for SharedFailure {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.0.source()
    }
}

/// One check, run as its own task: probes, records and, for the user's own
/// check (`ticket`) of an SSH machine, may end a stop there.
async fn run(ws: Arc<Workspace>, machine_id: String, probed: Option<RemoteMachine>, ticket: Option<CheckTicket>,
    started: chrono::DateTime<chrono::Utc>, generation: u64) -> Result<MachineCheck> {
    let _finished = Finished { ws: ws.clone(), id: machine_id.clone(), generation };
    let clock = Instant::now();
    let mut result = MachineCheck {
        machine_id: machine_id.clone(), started_at: stamp(started), checked_at: String::new(), duration_ms: 0,
        reachable: false, error: None, host: None, harnesses: vec![], default_folder: None, first_run: vec![],
    };
    if let Some(machine) = &probed {
        // Unknown until the machine answers.
        let unsupported = HarnessCheck { harness: "claude".into(), supported: true, ..Default::default() };
        match remote::probe(machine).await {
            Ok(info) => {
                result.reachable = true;
                // What a first Job there would find (YN-280), read by the
                // Jobs helper as a start would read it.
                let preflight = crate::jobs::machine_preflight(machine).await;
                // GPUs as the machine session last read them; the check reads none (T-58).
                let id = machine.id.clone();
                let gpu = ws.stored(move |store| store.remote_gpu_sample(&id)).await.ok().flatten();
                result.first_run = crate::machine_first_run::items(machine, &info, &preflight, gpu.as_ref());
                result.harnesses = ssh_harnesses(&info, machine.contained);
                // Its Codex login, as routing reads a machine's (YN-283): a read
                // only, of the Codex its Agents run, as SSH signs in there.
                // Codex doesn't run on a contained machine, so none is read.
                if let Some(codex) = result.harnesses.iter_mut().find(|h| h.harness == "codex" && h.found).filter(|_| !machine.contained) {
                    codex.account = Some(match remote::quota(machine, false, Some(&machine.codex)).await {
                        Ok(answer) => codex_account_of(&answer["codex"]),
                        Err(_) => CodexAccount { state: "unknown".into(), detail: Some("machineUnreachable".into()), ..Default::default() },
                    });
                }
                result.default_folder = Some(FolderCheck {
                    path: machine.default_cwd.clone(), resolved: info.default_cwd, error: info.default_cwd_error });
                result.host = Some(HostFacts { hostname: info.hostname, platform: info.platform, home: info.home,
                    user: info.user.filter(|user| !user.is_empty() && user.len() <= 256) });
            }
            Err(error) => {
                result.error = Some(error.to_string().chars().take(2000).collect());
                result.first_run = crate::machine_first_run::unreachable(&format!("{error:#}"));
                result.harnesses = vec![unsupported];
            }
        }
    } else {
        let (host, harnesses, folder) = check_local(&ws).await;
        result.reachable = true;
        result.host = Some(host);
        result.harnesses = harnesses;
        result.default_folder = Some(folder);
    }
    result.checked_at = stamp(chrono::Utc::now());
    result.duration_ms = clock.elapsed().as_millis() as u64;
    let stored = match probed {
        // Automatic or not, against the record as stored (an edit or removal
        // meanwhile refuses it).
        Some(machine) => {
            #[cfg(test)]
            paused(&BEFORE_RECORD, &machine_id).await;
            let made = result.clone();
            // Under the remote sessions' gate, taken only now the probe is
            // done: from the check against the record as stored, through
            // its write, to its effect on a stop, no edit of the machine and
            // no other check's write comes between (server.rs takes the same
            // gate around its machine writes).
            let held = ws.machine_live.hold().await;
            let stored = ws.stored(move |store| store.record_ssh_machine_check(&result, millis(started), &machine)).await?;
            #[cfg(test)]
            paused(&AFTER_RECORD, &machine_id).await;
            // Only the user's own check that reached the machine and is the
            // one kept (the latest started) may end a stop there.
            if let Some(ticket) = ticket.filter(|_| stored.reachable && stored == made) {
                ws.machine_live.check_reached(&held, &ticket);
            }
            drop(held);
            stored
        }
        None => ws.stored(move |store| store.record_machine_check(&result, millis(started))).await?,
    };
    let _ = ws.changes.send(serde_json::json!({"machines":true}));
    Ok(stored)
}

/// Tests: the next check of a machine listed in `BEFORE_RECORD` stops once
/// it has probed, before it records; one in `AFTER_RECORD` once its result
/// is stored (YN-83 PR4b). Each says so, and goes on when let.
#[cfg(test)]
pub(crate) type Pause = (String, std::sync::Arc<tokio::sync::Notify>, std::sync::Arc<tokio::sync::Semaphore>);
/// Tests: every check of a machine listed here reads this as the time it
/// starts (`RunningState::next_start`).
#[cfg(test)]
pub(crate) static STARTS_AT: std::sync::Mutex<Vec<(String, chrono::DateTime<chrono::Utc>)>> = std::sync::Mutex::new(Vec::new());
#[cfg(test)]
pub(crate) static BEFORE_RECORD: std::sync::Mutex<Vec<Pause>> = std::sync::Mutex::new(Vec::new());
#[cfg(test)]
pub(crate) static AFTER_RECORD: std::sync::Mutex<Vec<Pause>> = std::sync::Mutex::new(Vec::new());
#[cfg(test)]
async fn paused(pauses: &std::sync::Mutex<Vec<Pause>>, id: &str) {
    let pause = {
        let mut pauses = pauses.lock().unwrap();
        pauses.iter().position(|(machine, ..)| machine == id).map(|at| pauses.remove(at))
    };
    if let Some((_, stopped, go)) = pause {
        stopped.notify_one();
        let _ = go.acquire().await;
    }
}

/// Keeps the most recently *started* check of a machine (see
/// `Store::record_machine_check`).
fn upsert_check(db: &Connection, check: &MachineCheck, started_ms: i64) -> Result<MachineCheck> {
    db.execute(
        "INSERT INTO machine_checks(machine_id,started_ms,data) VALUES(?1,?2,?3)
         ON CONFLICT(machine_id) DO UPDATE SET started_ms=excluded.started_ms, data=excluded.data
         WHERE excluded.started_ms >= machine_checks.started_ms",
        params![check.machine_id, started_ms, serde_json::to_string(check)?],
    )?;
    let stored: String = db.query_row(
        "SELECT data FROM machine_checks WHERE machine_id=?1", [&check.machine_id], |r| r.get(0))?;
    Ok(serde_json::from_str(&stored)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A Codex login's answer read as the machine's page says it (YN-283):
    /// signed out, an API key (no plan or week), ChatGPT with its plan and
    /// week, and each thing it could not read as unknown with why; nothing of
    /// the account beyond that.
    #[test]
    fn a_codex_login_is_read_as_how_it_is_signed_in_its_plan_and_week() {
        let limits = serde_json::json!({"rateLimitsByLimitId": {"codex": {
            "primary": {"usedPercent": 90, "windowDurationMins": 300, "resetsAt": 1794120000},
            "secondary": {"usedPercent": 36, "windowDurationMins": 10080, "resetsAt": 1794500000}}}});
        let plus = codex_account_of(&serde_json::json!({"signedIn": true, "accountType": "chatgpt", "plan": "plus",
            "email": "someone@example.invalid", "accountId": "acct-1", "limits": limits}));
        assert_eq!((plus.state.as_str(), plus.method.as_deref(), plus.plan.as_deref(), plus.detail.as_deref()),
            ("signedIn", Some("chatgpt"), Some("plus"), None));
        assert_eq!(plus.week, Some(serde_json::json!({"leftPct": 64.0, "resetsAt": "2026-11-12T16:13:20+00:00"})), "the week, not the 5 hours");
        let shown = serde_json::to_string(&plus).unwrap();
        assert!(!shown.contains('@') && !shown.contains("acct-1"), "{shown}");
        let key = codex_account_of(&serde_json::json!({"signedIn": true, "accountType": "apiKey", "plan": "plus", "limits": limits}));
        assert_eq!(key, CodexAccount { state: "signedIn".into(), method: Some("apiKey".into()), ..Default::default() },
            "an API key has no plan or week to show");
        assert_eq!(codex_account_of(&serde_json::json!({"signedIn": false})), CodexAccount { state: "signedOut".into(), ..Default::default() });
        let no_week = codex_account_of(&serde_json::json!({"signedIn": true, "accountType": "chatgpt", "plan": "pro", "error": "limitsUnreadable"}));
        assert_eq!((no_week.plan.as_deref(), no_week.week.is_none(), no_week.detail.as_deref()), (Some("pro"), true, Some("limitsUnreadable")));
        let unsaid = codex_account_of(&serde_json::json!({"signedIn": true, "accountType": "chatgpt", "plan": "<b>plus</b>", "limits": {}}));
        assert_eq!((unsaid.plan, unsaid.week, unsaid.detail.as_deref()), (None, None, Some("limitsUnreadable")), "no plan or week said: unknown");
        for (answer, code) in [(serde_json::json!({"error": "codexTimeout", "seconds": 15}), "codexTimeout"),
            (serde_json::json!({"error": "codexMissing"}), "codexMissing"), (serde_json::json!({}), "codexUnreadable"),
            (serde_json::json!(null), "codexUnreadable"), (serde_json::json!({"error": "a b"}), "codexUnreadable")] {
            assert_eq!(codex_account_of(&answer), CodexAccount { state: "unknown".into(), detail: Some(code.into()), ..Default::default() }, "{answer}");
        }
    }

    /// The Core host's Codex login, read as routing reads it (YN-283): an
    /// app-server stand-in for a ChatGPT login, an API key and none.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_core_hosts_codex_login_is_read_as_routing_reads_it() {
        let dir = tempfile::tempdir().unwrap();
        let program = dir.path().join("codex");
        std::fs::write(&program, r#"#!/usr/bin/env python3
import json, os, sys
mode = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "mode")).read().strip()
with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "asked"), "a") as asked:
    for line in sys.stdin:
        msg = json.loads(line)
        if "id" not in msg:
            continue
        asked.write(msg.get("method", "") + "\n"); asked.flush()
        m = msg.get("method")
        if m == "account/read":
            account = {"chatgpt": {"type": "chatgpt", "email": "someone@example.invalid", "planType": "plus"},
                       "apikey": {"type": "apiKey"}, "out": None}[mode]
            result = {"account": account, "requiresOpenaiAuth": True}
        elif m == "account/rateLimits/read":
            result = {"rateLimits": {"limitId": "codex", "secondary": {"usedPercent": 36, "windowDurationMins": 10080, "resetsAt": 1794500000}}}
        else:
            result = {}
        print(json.dumps({"id": msg["id"], "result": result}), flush=True)
"#).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        let read = |mode: &str| {
            std::fs::write(dir.path().join("mode"), mode).unwrap();
            let program = program.to_string_lossy().into_owned();
            async move { codex_account_of(&crate::routing_readings::quota::codex_login(&program, &[]).await) }
        };
        let plus = read("chatgpt").await;
        assert_eq!((plus.method.as_deref(), plus.plan.as_deref(), plus.week.as_ref().map(|w| w["leftPct"].clone())),
            (Some("chatgpt"), Some("plus"), Some(serde_json::json!(64.0))));
        assert_eq!(read("apikey").await, CodexAccount { state: "signedIn".into(), method: Some("apiKey".into()), ..Default::default() });
        assert_eq!(read("out").await.state, "signedOut");
        let asked = std::fs::read_to_string(dir.path().join("asked")).unwrap();
        assert!(asked.lines().all(|method| matches!(method, "initialize" | "account/read" | "account/rateLimits/read")),
            "a read, never a sign-in: {asked}");
        let missing = codex_account_of(&crate::routing_readings::quota::codex_login(&dir.path().join("gone").to_string_lossy(), &[]).await);
        assert_eq!((missing.state.as_str(), missing.detail.as_deref()), ("unknown", Some("codexUnreadable")));
    }

    /// Each SSH machine's check reads that machine's own Codex login with
    /// the helper's `quota`, as routing does, and nothing else: two machines
    /// in different states read apart, an unanswered read is unknown, and a
    /// contained machine (no Codex runs there) has none read. A check never
    /// asks for a sign-in.
    #[tokio::test(flavor = "multi_thread")]
    async fn each_machines_check_reads_its_own_codex_login_and_never_signs_in() {
        let tmp = tempfile::tempdir().unwrap();
        let cwd = tmp.path().join("work");
        std::fs::create_dir(&cwd).unwrap();
        let ws = Workspace::new(tmp.path().join("data"), cwd.to_string_lossy().into_owned(), "/nonexistent/codex".into()).unwrap();
        let asked = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let plus = serde_json::json!({"signedIn": true, "accountType": "chatgpt", "plan": "plus", "limits": {"rateLimits": {
            "secondary": {"usedPercent": 36, "windowDurationMins": 10080, "resetsAt": 1794500000}}}});
        let key = serde_json::json!({"signedIn": true, "accountType": "apiKey"});
        let machines = [("codex-plus", false, Some(plus)), ("codex-key", false, Some(key)),
            ("codex-out", false, Some(serde_json::json!({"signedIn": false}))), ("codex-silent", false, None),
            ("codex-boxed", true, Some(serde_json::json!({"signedIn": false})))];
        for (id, contained, answer) in machines.clone() {
            ws.store.add_machine(&RemoteMachine { id: id.into(), name: id.into(), target: "tester@192.0.2.10".into(),
                codex: format!("/opt/{id}/codex"), contained, ..Default::default() }).unwrap();
            let asked = asked.clone();
            crate::remote::STAND_INS.lock().unwrap().push((id.into(), crate::remote::StandIn { program: String::new(),
                answer: std::sync::Arc::new(move |request: &serde_json::Value| {
                    let action = request["action"].as_str().unwrap_or_default().to_owned();
                    asked.lock().unwrap().push(format!("{id} {action} {}", request["codex"]));
                    match action.as_str() {
                        "probe" => Ok(serde_json::json!({"hostname": id, "platform": "Linux", "home": "/home/tester",
                            "codex": format!("/opt/{id}/codex"), "codexVersion": "codex-cli 0.177.4"})),
                        "quota" => answer.clone().map(|codex| serde_json::json!({"codex": codex}))
                            .ok_or_else(|| anyhow::anyhow!("this machine doesn't answer its quota")),
                        other => Err(anyhow::anyhow!("not asked of a check: {other}")),
                    }
                }) }));
        }
        let mut read = HashMap::new();
        for (id, ..) in &machines {
            let check = check(&ws, id).await.unwrap();
            let codex = check.harnesses.iter().find(|h| h.harness == "codex").unwrap();
            assert!(codex.found, "{id}: {codex:?}");
            read.insert(*id, codex.account.clone());
        }
        let plus = read["codex-plus"].clone().unwrap();
        assert_eq!((plus.method.as_deref(), plus.plan.as_deref(), plus.week.as_ref().map(|w| w["leftPct"].clone())),
            (Some("chatgpt"), Some("plus"), Some(serde_json::json!(64.0))));
        assert_eq!(read["codex-key"], Some(CodexAccount { state: "signedIn".into(), method: Some("apiKey".into()), ..Default::default() }));
        assert_eq!(read["codex-out"], Some(CodexAccount { state: "signedOut".into(), ..Default::default() }));
        assert_eq!(read["codex-silent"], Some(CodexAccount { state: "unknown".into(), detail: Some("machineUnreachable".into()), ..Default::default() }));
        assert_eq!(read["codex-boxed"], None, "Codex doesn't run on a contained machine: none is read");
        // Stored with the check, as the machine's page reads it.
        let stored = ws.stored(|store| store.machine_checks()).await.unwrap().remove("codex-plus").unwrap();
        assert_eq!(stored.harnesses.iter().find(|h| h.harness == "codex").and_then(|h| h.account.clone()).and_then(|a| a.plan), Some("plus".into()));
        let asked = asked.lock().unwrap().clone();
        for (id, contained, _) in &machines {
            let quota: Vec<_> = asked.iter().filter(|line| line.starts_with(&format!("{id} quota"))).collect();
            if *contained {
                assert!(quota.is_empty(), "{asked:?}");
            } else {
                assert_eq!(quota, [&format!("{id} quota \"/opt/{id}/codex\"")], "its own Codex, read once: {asked:?}");
            }
        }
        assert!(asked.iter().all(|line| !line.contains("login")), "a check never asks for a sign-in: {asked:?}");
        crate::remote::STAND_INS.lock().unwrap().retain(|(id, _)| !id.starts_with("codex-"));
    }

    /// The Core host's dsh (YN-119 S4b), as each start judges its version:
    /// found with it; newer than the verified one, with that note; too old or
    /// unreadable, with why; not there, with where it was looked for.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_core_hosts_dsh_is_found_with_its_version_as_a_start_judges_it() {
        const FIXTURE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/dsh_acp.py");
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let program = dir.path().join("dsh");
        std::os::unix::fs::symlink(FIXTURE, &program).unwrap();
        let home = crate::dsh_agent::version_home(&data);
        let with = |control: Option<serde_json::Value>| {
            std::fs::create_dir_all(&home).unwrap();
            match control {
                Some(control) => std::fs::write(home.join("fixture.json"), control.to_string()).unwrap(),
                None => { let _ = std::fs::remove_file(home.join("fixture.json")); }
            }
        };
        with(None);
        let found = dsh_check_of(&program, &data).await;
        assert_eq!((found.harness.as_str(), found.found, found.version.as_deref()), ("dsh", true, Some("0.2.2-rc.3")), "{found:?}");
        assert!(found.executable.is_some() && found.error.is_none());
        with(Some(serde_json::json!({"version": "0.2.9"})));
        let newer = dsh_check_of(&program, &data).await;
        assert_eq!(newer.version, Some(format!("0.2.9 (newer than the verified {})", crate::dsh::VERIFIED)), "{newer:?}");
        for (control, why) in [(serde_json::json!({"version": "0.2.2-rc.0"}), "npm i -g @deepseek-ai/dsh@latest"),
            (serde_json::json!({"versionExit": 2}), "--version")] {
            with(Some(control));
            let refused = dsh_check_of(&program, &data).await;
            assert!(!refused.found && refused.error.as_deref().unwrap_or_default().contains(why), "{why}: {refused:?}");
        }
        let missing = dsh_check_of(&dir.path().join("no-dsh"), &data).await;
        assert!(!missing.found && missing.error.as_deref().unwrap().contains("YUZUNO_DSH_BIN"), "{missing:?}");
    }

    /// What the Machines page shows a machine as (YN-104): its check when that
    /// reached it, else its newest attempt at its current address, else
    /// nothing; an attempt at an address it no longer has says nothing of it.
    #[test]
    fn a_machines_platform_is_its_checks_else_its_newest_attempts_at_its_address() {
        let machine = RemoteMachine { id: "m1".into(), target: "mac-mini".into(), ..Default::default() };
        let attempts = HashMap::from([
            (("m1".to_owned(), "mac-mini".to_owned()), "Darwin".to_owned()),
            (("m1".to_owned(), "old-box".to_owned()), "Linux".to_owned()),
        ]);
        assert_eq!(known_platform(&machine, None, &attempts).as_deref(), Some("Darwin"));
        let moved = RemoteMachine { target: "new-box".into(), ..machine.clone() };
        assert_eq!(known_platform(&moved, None, &attempts), None);
        let reached = MachineCheck { machine_id: "m1".into(), started_at: "s".into(), checked_at: "c".into(), duration_ms: 1,
            reachable: true, error: None, harnesses: vec![], default_folder: None, first_run: vec![],
            host: Some(HostFacts { hostname: "box".into(), platform: "Linux".into(), home: "/home/u".into(), user: None }) };
        assert_eq!(known_platform(&machine, Some(&reached), &attempts).as_deref(), Some("Linux"));
        let unreached = MachineCheck { reachable: false, host: None, error: Some("refused".into()), ..reached.clone() };
        assert_eq!(known_platform(&machine, Some(&unreached), &attempts).as_deref(), Some("Darwin"));
        assert_eq!(known_platform(&moved, Some(&unreached), &HashMap::new()), None);
    }

    /// A stand-in `claude` that answers `auth status --json` with this script.
    fn fake_claude(dir: &Path, name: &str, body: &str) -> String {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path.to_string_lossy().into_owned()
    }

    #[tokio::test]
    async fn only_a_clear_answer_counts_as_signed_in_or_out() {
        let tmp = tempfile::tempdir().unwrap();
        let wait = Duration::from_secs(5);
        // Signed out, as Claude Code 2.1.295 answers with an empty profile
        // (seen on a fresh host): JSON, then exit 1. What it printed decides.
        let out = fake_claude(tmp.path(), "out", r#"echo '{"loggedIn": false, "authMethod": "none", "apiProvider": "firstParty",
  "analyticsDisabled": false, "projectsDirectory": "/p/claude-config/projects", "configDirectory": "/p/claude-config"}'; exit 1"#);
        assert_eq!(claude_sign_in(&out, wait).await, SignIn { state: "signedOut".into(), method: Some("none".into()),
            folder: Some("/p/claude-config".into()), provider: Some("firstParty".into()), ..Default::default() });
        // Signed in: nothing of the account is kept, only the method's short name.
        let signed = fake_claude(tmp.path(), "in",
            r#"echo '{"loggedIn":true,"authMethod":"claude.ai","email":"someone@example.com","orgName":"Org"}'"#);
        let answer = claude_sign_in(&signed, wait).await;
        assert_eq!(answer, SignIn { state: "signedIn".into(), method: Some("claude.ai".into()), ..Default::default() });
        assert!(!serde_json::to_string(&answer).unwrap().contains("example.com"));
        // A failure, an answer without loggedIn, a hang: unknown with the reason, never signed out.
        let failed = fake_claude(tmp.path(), "failed", "echo 'config folder unreadable' >&2; exit 2");
        let unknown = claude_sign_in(&failed, wait).await;
        assert_eq!(unknown.state, "unknown");
        assert!(unknown.detail.as_deref().unwrap().ends_with("did not say whether it is signed in: config folder unreadable"), "{unknown:?}");
        let other = fake_claude(tmp.path(), "other", "echo 'Logged in as someone'");
        assert_eq!(claude_sign_in(&other, wait).await.state, "unknown");
        let slow = fake_claude(tmp.path(), "slow", "exec sleep 30");
        let late = claude_sign_in(&slow, Duration::from_millis(300)).await;
        assert_eq!((late.state.as_str(), late.detail.as_deref()),
            ("unknown", Some("`claude auth status` did not answer within 300ms")));
        let missing = claude_sign_in(&tmp.path().join("gone").to_string_lossy(), wait).await;
        assert!(missing.detail.unwrap().starts_with("Could not run `claude auth status`"));
    }

    /// A probe's answer as the remote helper prints it (remote_helper.py).
    fn probed(extra: serde_json::Value) -> remote::RemoteInfo {
        let mut info = serde_json::json!({"hostname": "box", "platform": "linux", "home": "/home/u",
            "codex": "/usr/bin/codex", "codexVersion": "codex-cli 0.162.1",
            "node": "/usr/bin/node", "nodeVersion": "v22.23.2", "claude": "/usr/bin/claude", "claudeVersion": "2.1.296 (Claude Code)"});
        info.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        serde_json::from_value(info).unwrap()
    }

    #[test]
    fn an_ssh_check_keeps_what_claude_auth_status_said_there_and_nothing_it_did_not() {
        let claude = |info: &remote::RemoteInfo| ssh_harnesses(info, false).into_iter().find(|h| h.harness == "claude").unwrap();
        let signed_in = claude(&probed(serde_json::json!({"claudeLoggedIn": true, "claudeAuthMethod": "claude.ai"})));
        assert!(signed_in.found && signed_in.error.is_none(), "{signed_in:?}");
        assert_eq!(signed_in.sign_in, Some(SignIn { state: "signedIn".into(), method: Some("claude.ai".into()), ..Default::default() }));
        let json = serde_json::to_value(&signed_in).unwrap();
        assert_eq!(json["signIn"], serde_json::json!({"state": "signedIn", "method": "claude.ai"}));
        // Signed out: not usable, with where to sign in, and said as signed out.
        let signed_out = claude(&probed(serde_json::json!({"claudeLoggedIn": false, "claudeAuthMethod": "none"})));
        assert!(!signed_out.found);
        assert!(signed_out.error.as_deref().unwrap().contains("not logged in for SSH sessions"), "{signed_out:?}");
        assert_eq!(signed_out.sign_in.as_ref().map(|s| (s.state.as_str(), s.method.as_deref())), Some(("signedOut", Some("none"))));
        // Not said (an older helper, or a CLI that didn't answer): unasked, still found.
        let unsaid = claude(&probed(serde_json::json!({})));
        assert!(unsaid.found && unsaid.sign_in.is_none(), "{unsaid:?}");
        assert!(serde_json::to_value(&unsaid).unwrap().get("signIn").is_none());
        // A method name past the bound is not kept; the state still is.
        let long = claude(&probed(serde_json::json!({"claudeLoggedIn": true, "claudeAuthMethod": "x".repeat(41)})));
        assert_eq!(long.sign_in.as_ref().map(|s| (s.state.as_str(), s.method.is_none())), Some(("signedIn", true)));
        // Without Node there, the bridge can't run: that is the error, and no
        // sign-in is said, whatever `claude auth status` answered.
        for signed_in in [true, false] {
            let no_node = claude(&probed(serde_json::json!({"nodeError": "找不到 node", "claudeLoggedIn": signed_in, "claudeAuthMethod": "none"})));
            assert!(!no_node.found && no_node.sign_in.is_none(), "{no_node:?}");
            assert!(no_node.error.as_deref().unwrap().contains("node (needed by Yuzuno's Claude bridge) was not"), "{no_node:?}");
        }
        // Codex there has no sign-in of its own in a machine check.
        assert!(ssh_harnesses(&probed(serde_json::json!({"claudeLoggedIn": true})), false).iter().all(|h| h.harness != "codex" || h.sign_in.is_none()));
    }

    /// YN-283 (Lead 15016): a contained machine before its first Claude
    /// start, its CLI found and runnable, is said as not set up, with the
    /// folder its sessions will use, so it can be signed in at once; like a
    /// signed-out one it is not usable until then. With the CLI missing or
    /// failing, or no Node, that error stays and no sign-in is offered.
    #[test]
    fn a_contained_machine_not_set_up_yet_is_offered_a_sign_in_only_when_its_cli_runs() {
        let claude = |info: &remote::RemoteInfo| ssh_harnesses(info, false).into_iter().find(|h| h.harness == "claude").unwrap();
        let unset = serde_json::json!({"claudeSessionUnset": true, "claudeConfigDir": "/home/u/.yuzuno/claude-config"});
        let fresh = claude(&probed(unset.clone()));
        assert_eq!(fresh.sign_in, Some(SignIn { state: "notSetUp".into(), folder: Some("/home/u/.yuzuno/claude-config".into()), ..Default::default() }));
        assert!(!fresh.found && fresh.version.is_some(), "{fresh:?}");
        assert!(fresh.error.as_deref().unwrap().contains("not set up yet"), "{fresh:?}");
        assert_eq!(serde_json::to_value(&fresh).unwrap()["signIn"], serde_json::json!({"state": "notSetUp", "folder": "/home/u/.yuzuno/claude-config"}));
        let with = |extra: serde_json::Value| {
            let mut info = unset.clone();
            info.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            claude(&probed(info))
        };
        // The CLI missing or failing, or no Node: its own error, no sign-in.
        for (extra, why) in [
            (serde_json::json!({"claude": null, "claudeVersion": null, "claudeError": "找不到 claude"}), "找不到 claude"),
            (serde_json::json!({"claudeVersion": null, "claudeError": "Permission denied"}), "Permission denied"),
            (serde_json::json!({"nodeError": "找不到 node"}), "node (needed by Yuzuno's Claude bridge) was not"),
        ] {
            let check = with(extra);
            assert!(!check.found && check.sign_in.is_none(), "{why}: {check:?}");
            assert!(check.error.as_deref().unwrap().contains(why), "{why}: {check:?}");
        }
        // A folder too long to keep: the state is still said, the folder not.
        let long = with(serde_json::json!({"claudeConfigDir": "x".repeat(4097)}));
        assert_eq!(long.sign_in.map(|s| (s.state, s.folder)), Some(("notSetUp".into(), None)));
        // Something in the way of the folders (the helper's own error): not set up is not said.
        let blocked = claude(&probed(serde_json::json!({"claudeError": "/home/u/.yuzuno 必须是当前用户独占的目录，且不能是符号链接"})));
        assert!(!blocked.found && blocked.sign_in.is_none(), "{blocked:?}");
        // Once its folders exist and it is signed out there, the hint names
        // that folder, never a plain `claude auth login` into ~/.claude.
        let signed_out = serde_json::json!({"claudeLoggedIn": false, "claudeAuthMethod": "none", "claudeConfigDir": "/home/u/lab root/claude-config"});
        let contained = ssh_harnesses(&probed(signed_out.clone()), true).into_iter().find(|h| h.harness == "claude").unwrap();
        let hint = contained.error.unwrap();
        assert!(hint.contains("not logged in for Yuzuno's sessions on this machine"), "{hint}");
        assert!(hint.contains("`CLAUDE_CONFIG_DIR='/home/u/lab root/claude-config' claude auth login`"), "{hint}");
        assert!(hint.contains("in /home/u/lab root/claude-config/.credentials.json when the Keychain is locked"), "{hint}");
        assert!(hint.contains("\"Sign in to Claude subscription\""), "{hint}");
        assert!(!hint.contains("~/.claude/.credentials.json"), "{hint}");
        let open = claude(&probed(signed_out)).error.unwrap();
        assert!(open.contains("not logged in for SSH sessions") && open.contains("~/.claude/.credentials.json"), "{open}");
    }

    /// A check reports on the machine as it was probed. Its data root and
    /// `contained` go to the probe too, and an edit of either drops the last
    /// check, so a check still running when either changes describes nothing
    /// stored and must not be written back (YN-83 S1 PR4b).
    #[test]
    fn a_check_of_an_older_root_or_containment_is_not_written_back() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
        let probed = RemoteMachine {
            id: "m1".into(), name: "Lab box".into(), target: "box-a".into(), codex: "codex".into(),
            default_cwd: "/srv/synthetic/work".into(), data_root: Some("/srv/synthetic/root-a".into()), ..Default::default()
        };
        store.add_machine(&probed).unwrap();
        let check = |started: &str| MachineCheck {
            machine_id: "m1".into(), started_at: started.into(), checked_at: started.into(), duration_ms: 1,
            reachable: true, error: None, host: None, harnesses: vec![], default_folder: None, first_run: vec![],
        };
        // The data root changes while the check runs: its result is refused.
        let moved = RemoteMachine { data_root: Some("/srv/synthetic/root-b".into()), ..probed.clone() };
        store.update_machine(&moved).unwrap();
        let refused = |error: anyhow::Error| error.downcast_ref::<CheckRefused>().copied();
        assert_eq!(refused(store.record_ssh_machine_check(&check("2026-11-10T00:00:01.000Z"), 1, &probed).unwrap_err()),
            Some(CheckRefused::MachineChanged));
        assert!(!store.machine_checks().unwrap().contains_key("m1"));
        // So is one that ran before the machine was contained.
        let boxed = RemoteMachine { contained: true, ..moved.clone() };
        store.update_machine(&boxed).unwrap();
        assert_eq!(refused(store.record_ssh_machine_check(&check("2026-11-10T00:00:02.000Z"), 2, &moved).unwrap_err()),
            Some(CheckRefused::MachineChanged));
        assert!(!store.machine_checks().unwrap().contains_key("m1"));
        // A check of the machine as it is stays, and the latest started one still wins.
        let current = check("2026-11-10T00:00:04.000Z");
        assert_eq!(store.record_ssh_machine_check(&current, 4, &boxed).unwrap(), current);
        assert_eq!(store.record_ssh_machine_check(&check("2026-11-10T00:00:03.000Z"), 3, &boxed).unwrap(), current);
        assert_eq!(store.machine_checks().unwrap()["m1"], current);
        // A removed machine's check is refused as removed.
        store.remove_machine("m1").unwrap();
        assert_eq!(refused(store.record_ssh_machine_check(&check("2026-11-10T00:00:05.000Z"), 5, &boxed).unwrap_err()),
            Some(CheckRefused::MachineRemoved));
    }

    /// YN-283: the provider, an API key's source by name and a login's end
    /// are kept; a source not among Claude Code's names, the account and
    /// anything malformed are not, on the Core host and from a probe alike.
    #[test]
    fn a_sign_in_keeps_its_provider_key_source_and_end_and_nothing_of_the_account() {
        let read = sign_in_of(&serde_json::json!({"loggedIn": true, "authMethod": "api_key", "apiProvider": "firstParty",
            "apiKeySource": "ANTHROPIC_API_KEY", "loginExpiresAt": "2027-01-02T03:04:05.678+08:00",
            "email": "someone@example.com", "orgName": "Org", "configDirectory": "/home/u/.claude"})).unwrap();
        assert_eq!(read, SignIn { state: "signedIn".into(), method: Some("api_key".into()), folder: Some("/home/u/.claude".into()),
            provider: Some("firstParty".into()), key_source: Some("ANTHROPIC_API_KEY".into()),
            expires_at: Some("2027-01-01T19:04:05Z".into()), detail: None });
        assert!(!serde_json::to_string(&read).unwrap().contains("example.com"));
        let odd = sign_in_of(&serde_json::json!({"loggedIn": true, "authMethod": "claude.ai",
            "apiKeySource": "sk-ant-not-a-source-name", "apiProvider": "first party!", "loginExpiresAt": "soon"})).unwrap();
        assert_eq!((odd.key_source, odd.provider, odd.expires_at), (None, None, None));
        let millis = sign_in_of(&serde_json::json!({"loggedIn": true, "loginExpiresAt": 1_800_000_000_000_i64})).unwrap();
        assert_eq!(millis.expires_at.as_deref(), Some("2027-01-15T08:00:00Z"));
        assert!(sign_in_of(&serde_json::json!({"authMethod": "claude.ai"})).is_none());
        // A probe's fields go through the same filter.
        let claude = ssh_harnesses(&probed(serde_json::json!({"claudeLoggedIn": true, "claudeAuthMethod": "oauth_token",
            "claudeApiKeySource": "something-else", "claudeConfigDir": "/home/u/.claude", "claudeLoginExpiresAt": null})), false)
            .into_iter().find(|h| h.harness == "claude").unwrap();
        assert_eq!(claude.sign_in, Some(SignIn { state: "signedIn".into(), method: Some("oauth_token".into()),
            folder: Some("/home/u/.claude".into()), ..Default::default() }));
    }

    #[cfg(any(all(target_os = "linux", target_env = "gnu"), target_os = "macos"))]
    #[test]
    fn the_core_hosts_user_is_named() {
        let user = local_user().expect("a user name");
        assert!(!user.is_empty() && !user.contains('\0'));
    }

    #[test]
    fn the_sign_in_hint_names_the_host_the_folder_and_the_command() {
        let dir = "/home/u/jobs-lab/run/claude config";
        let hint = local_claude_login_hint("lab_host-Server", "/home/u/.local/bin/claude", Some(dir), Some(dir), Some("none"));
        assert!(hint.starts_with("Claude Code on the Core host (lab_host-Server) is not signed in for Core"), "{hint}");
        assert!(hint.contains("(auth method: none)"));
        assert!(hint.contains("in its configuration folder /home/u/jobs-lab/run/claude config (Core's CLAUDE_CONFIG_DIR)"), "{hint}");
        assert!(hint.contains("`CLAUDE_CONFIG_DIR='/home/u/jobs-lab/run/claude config' '/home/u/.local/bin/claude' auth login`"), "{hint}");
        // Without a reported folder, what Core's environment implies.
        let unreported = local_claude_login_hint("lab_host-Server", "/usr/bin/claude", Some(dir), None, None);
        assert!(unreported.contains("in the folder Core's CLAUDE_CONFIG_DIR names, /home/u/jobs-lab/run/claude config"), "{unreported}");
        let reported = local_claude_login_hint("host", "/usr/bin/claude", None, Some("/home/u/.claude"), None);
        assert!(reported.contains("in its configuration folder /home/u/.claude: for example `'/usr/bin/claude' auth login`"), "{reported}");
        let default = local_claude_login_hint("host", "/usr/bin/claude", None, None, None);
        assert!(default.contains("in Claude Code's default folder for that user (~/.claude): for example `'/usr/bin/claude' auth login`"), "{default}");
        assert!(default.contains("(auth method: unknown)"));
    }
}
