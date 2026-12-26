//! Signing a machine's Claude Code or Codex in to the user's own
//! subscription (YN-283; R-100 #8 and #9), started only by the user.
//!
//! The boundary:
//! - Only the user starts, reads or cancels one: the routes are in
//!   `server::settings_routes`, which refuse any Agent credential; there is
//!   no MCP tool. A start is the user's consent in the page's dialog.
//! - Core runs the machine's own CLI, unmodified, with fixed arguments, as
//!   the machine's system user and with the environment its Agents run with
//!   there: `claude auth login --claudeai` (its subscription sign-in), or Codex's `app-server` asked for a ChatGPT
//!   device sign-in (`account/login/start` with `chatgptDeviceCode`). Never an
//!   API key, a token, another way to sign in or a fallback.
//! - What the CLI asks the user for is shown only to the browser that
//!   started the launch (its `key`), and only on the service's own page,
//!   checked where Core takes it in, from this host or a machine's helper
//!   (`apply`); any other page ends the launch, naming its host, and its
//!   sign-in is stopped.
//!   - Claude: the link Claude Code would open in a browser on its machine,
//!     recorded by its BROWSER (`claude_return_of`), whose sign-in sends the
//!     browser back to that CLI at `localhost:<port>`, where the CLI checks
//!     it and redeems it with Anthropic itself. For a browser on the Core
//!     host: from an SSH machine, OpenSSH forwards that one port here for as
//!     long as the sign-in runs, and carries the return unread. Core gives
//!     that link only once the browser that started the launch opened the
//!     launch's own check address (`reach`): a one-time path on this host's
//!     loopback, answered by Core alone, opened while the way back is still
//!     held. That shows only that this browser reaches Core's own loopback
//!     for this sign-in: the CLI's return address is another port, which it
//!     may still not reach, and whether it signed in is only what the CLI
//!     says then. A browser that did not open that check (on a phone or
//!     another computer, or a page that reached some other service) is not
//!     given the link.
//!     With no way back (its port taken here, say), the launch ends, saying
//!     why.
//!   - Claude, with a code: the link Claude Code prints under its prompt for
//!     a code, if it is Anthropic's page (`sign_in_drivers::claude_page_of`),
//!     and the one-time code Anthropic's page then shows, given back in the
//!     same dialog (`code`) and typed at that same CLI's prompt. Not in a
//!     build users run (`State::takes_codes`): whether a page of Yuzuno may
//!     pass that code on for the user is not settled (R-100), so only tests
//!     give one, made up. A build users run takes that printed link in
//!     nowhere (`apply`): not checked, kept or shown, and it ends no
//!     sign-in. Where a code is taken, it is taken from the browser that started
//!     the launch only, while that CLI asks for it, only in the form
//!     Anthropic gives it, and kept, logged and shown nowhere; the CLI's
//!     output, which repeats it, is never passed on.
//!   - Either way the CLI keeps what it is given: Core exchanges and holds
//!     no token.
//!   - Codex: its device sign-in's page and short code, if the page is
//!     OpenAI's own (`sign_in_drivers::OFFICIAL_DEVICE_PAGE`); the user
//!     enters the code on that page, and Codex keeps what it is given. Core
//!     takes in nothing.
//! - A launch lives in memory only, one at a time per machine and CLI, and
//!   nothing of it is logged or stored. After it, the CLI is asked whether
//!   it is signed in, and the machine is checked again.
pub use crate::sign_in_drivers::{Authorize, Device, OFFICIAL_DEVICE_PAGE};
use crate::sign_in_drivers::{claude_code_ok, claude_page_of, claude_return_of, device_of, local_claude, local_codex, over_ssh, ClaudeHost, NotShown};
use crate::{remote::RemoteMachine, server::ApiError, workspace::Workspace};
use anyhow::{bail, Context, Result};
use axum::{
    extract::{Path, State as ApiState},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::Arc};
use tokio::sync::{mpsc, watch};

/// How long a Claude sign-in waits for the user. Claude Code itself does not
/// stop waiting (it waited out a 20-minute probe), so Yuzuno ends it.
pub(crate) const CLAUDE_SECONDS: u64 = 600;
/// Codex ends its own device sign-in after 15 minutes; this is a backstop.
pub(crate) const CODEX_SECONDS: u64 = 960;
/// The header a browser that started a launch sends to see its device code.
pub(crate) const KEY_HEADER: &str = "x-yuzuno-sign-in-key";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Harness {
    Claude,
    Codex,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    Starting,
    /// Waiting for the user: on Anthropic's page, for the code it shows them
    /// (or in a browser on the machine, which returns by itself) for Claude;
    /// on OpenAI's page with the device code for Codex.
    Waiting,
    /// The CLI has what it waited for (its sign-in returned, or the user's
    /// code); waiting for it to finish, then asking whether it is signed in.
    Verifying,
    SignedIn,
    Failed,
    /// Codex refused a device sign-in: turned off for this account,
    /// workspace or server.
    Disabled,
    Expired,
    Cancelled,
    TimedOut,
}

impl Phase {
    pub fn ended(self) -> bool {
        !matches!(self, Self::Starting | Self::Waiting | Self::Verifying)
    }
}

/// What the CLI said after the sign-in: how it is signed in, never an
/// email, organization or token.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub signed_in: bool,
    /// Claude's `authMethod` (claude.ai, api_key, ...) or Codex's account
    /// type (chatgpt, apiKey, ...).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    /// Codex's ChatGPT plan, as it named it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Launch {
    pub id: String,
    pub machine_id: String,
    pub harness: Harness,
    pub phase: Phase,
    pub started_at: String,
    pub deadline: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<String>,
    /// Only in answers to the browser that started it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device: Option<Device>,
    /// Claude's sign-in link that ends in a code; only in answers to the
    /// browser that started it, and only where a code is taken.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub authorize: Option<Authorize>,
    /// Claude's link for a browser on the Core host, whose sign-in returns
    /// to the CLI by itself (`claude_return_of`); only in answers to the
    /// browser that started it, once it `reached` this host.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub return_page: Option<Authorize>,
    /// Until then, while that link waits: the address that browser opens
    /// first, a one-time path on this host's loopback answered by this
    /// launch's check alone (`open_check`); only to the browser that
    /// started it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reach: Option<Reach>,
    /// Whether that browser opened it while the way back was held: only then
    /// is `return_page` given.
    #[serde(skip)]
    pub(crate) reached: bool,
    /// Whether this launch takes a code (`State::takes_codes`, when it
    /// started).
    #[serde(skip)]
    pub(crate) takes_code: bool,
    /// Why it ended, as a code (`claudeMissing`, `foldersRefused`, `exit`,
    /// `claudeNoReturn`, `claudeReturnPortTaken`, `claudeReturnPortUnknown`,
    /// `claudeReturnForwardFailed`,
    /// `claudeReturnFailed`, `claudeLoginFailed`, `denied`, ...); while it
    /// waits again, why (`claudeCodeIncomplete`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// The CLI's own words for a refusal, bounded; for `foldersRefused`,
    /// the helper's: which of the machine's folders can't be used, and why.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    /// The host of a page the CLI gave that is not the service's own
    /// (`claudeUnverifiedPage`, `codexUnverifiedPage`); it is not shown.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unverified_host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<Account>,
    /// Whether the machine check after a sign-in was stored.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checked: Option<bool>,
}

/// Where a browser on the Core host is asked to go first (`Launch::reach`).
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Reach {
    pub url: String,
}

struct Entry {
    launch: Launch,
    /// SHA-256 of the key handed to the browser that started it.
    holder: String,
    cancel: watch::Sender<bool>,
    /// To its Claude CLI's prompt: a code the user gave, passed on once.
    code: mpsc::Sender<String>,
    /// The listener answering its `reach` address, while it is open.
    check: Option<tokio::task::AbortHandle>,
}

/// The launches of this Core, in memory only.
#[derive(Default)]
pub struct State {
    entries: std::sync::Mutex<HashMap<(String, Harness), Entry>>,
    /// A test's: its launches take a code.
    #[cfg(test)]
    codes: std::sync::atomic::AtomicBool,
}

impl State {
    /// Whether a Claude sign-in takes the code Anthropic's page shows, to
    /// type it at the CLI's prompt. Never in a build users run: whether a
    /// page of Yuzuno may pass that code on for the user is not settled
    /// (R-100), so there the code's route is not built (`router`), and no
    /// launch shows the link that ends in a code. A test may take one, made
    /// up (`take_codes`).
    pub(crate) fn takes_codes(&self) -> bool {
        #[cfg(test)]
        let takes = self.codes.load(std::sync::atomic::Ordering::SeqCst);
        #[cfg(not(test))]
        let takes = false;
        takes
    }

    #[cfg(test)]
    pub(crate) fn take_codes(&self) {
        self.codes.store(true, std::sync::atomic::Ordering::SeqCst);
    }
}

/// A start refused because one already runs for that machine and CLI.
#[derive(Debug)]
pub struct Running(pub Launch);

impl std::fmt::Display for Running {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("A sign-in is already running for this CLI on this machine; finish or cancel it first")
    }
}

impl std::error::Error for Running {}

/// Why a code was not passed on to a launch's CLI.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CodeRefused {
    NoSuchLaunch,
    /// Not the browser that started it.
    NotYours,
    /// Its CLI is not asking for a code now (or it is Codex's).
    NotAsked,
    /// Not in the form Anthropic's page shows a code.
    NotACode,
    /// This Core takes no code (`State::takes_codes`).
    NotTaken,
}

impl CodeRefused {
    fn status(self) -> StatusCode {
        match self {
            Self::NoSuchLaunch | Self::NotTaken => StatusCode::NOT_FOUND,
            Self::NotYours => StatusCode::FORBIDDEN,
            Self::NotAsked => StatusCode::CONFLICT,
            Self::NotACode => StatusCode::BAD_REQUEST,
        }
    }

    fn code(self) -> &'static str {
        match self {
            Self::NoSuchLaunch => "sign_in_not_found",
            Self::NotYours => "sign_in_not_yours",
            Self::NotAsked => "sign_in_not_asking",
            Self::NotACode => "sign_in_not_a_code",
            Self::NotTaken => "sign_in_no_code",
        }
    }
}

impl std::fmt::Display for CodeRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::NoSuchLaunch => "No such sign-in on this machine",
            Self::NotYours => "Only the page that started this sign-in can finish it",
            Self::NotAsked => "This sign-in is not waiting for a code",
            Self::NotACode => "That is not a whole code: copy all of it, including the # in the middle",
            Self::NotTaken => "This Yuzuno takes no code for a sign-in",
        })
    }
}

impl std::error::Error for CodeRefused {}

fn stamp(at: chrono::DateTime<chrono::Utc>) -> String {
    at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn digest(key: &str) -> String {
    Sha256::digest(key.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// A native message, bounded and without control characters.
fn words(value: &Value) -> Option<String> {
    let text: String = value.as_str()?.chars().filter(|c| !c.is_control()).take(300).collect();
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_owned())
}

/// A short name a CLI reported (a method, provider or plan).
fn short(value: &Value) -> Option<String> {
    value.as_str().filter(|name| !name.is_empty() && name.len() <= 40
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))).map(Into::into)
}

/// How Codex's words for a refused or failed device sign-in read (0.177.4):
/// turned off, expired, denied, timed out, or another failure.
fn codex_refusal(message: &str) -> (Phase, &'static str) {
    let lower = message.to_lowercase();
    if lower.contains("not enabled") || lower.contains("is disabled") || lower.contains("not allowed") {
        (Phase::Disabled, "disabled")
    } else if lower.contains("expired") {
        (Phase::Expired, "expired")
    } else if lower.contains("denied") {
        (Phase::Failed, "denied")
    } else if lower.contains("timed out") {
        (Phase::TimedOut, "codexTimedOut")
    } else {
        (Phase::Failed, "codexFailed")
    }
}

/// One event of a launch's CLI, as the helper prints it (remote_helper.py)
/// or a local run gives it, applied to the launch.
pub(crate) fn apply(launch: &mut Launch, event: &Value) {
    if launch.phase.ended() {
        return;
    }
    let ended = |launch: &mut Launch, phase: Phase, reason: &str| {
        launch.phase = phase;
        launch.reason = Some(reason.to_owned());
    };
    match event["event"].as_str().unwrap_or_default() {
        "started" => launch.phase = Phase::Waiting,
        // The one place a device sign-in's page is taken in, from this host
        // or a machine's helper; a page not shown ends the launch.
        "device" => match device_of(&event["verificationUrl"], &event["userCode"]) {
            Ok(device) => {
                launch.device = Some(device);
                launch.phase = Phase::Waiting;
            }
            Err(NotShown::Unverified(host)) => {
                launch.unverified_host = host;
                ended(launch, Phase::Failed, "codexUnverifiedPage");
            }
            Err(NotShown::Unreadable) => ended(launch, Phase::Failed, "codexUnreadable"),
        },
        // The link Claude Code prints under its prompt for a code. A launch
        // that takes no code (a build users run) takes none in: that link is
        // not checked, kept or shown, and whatever it is doesn't end the
        // sign-in, which goes on with the link that returns by itself.
        "authorize" if !launch.takes_code => {}
        // Where a code is taken (tests): the one place that link is taken in,
        // from this host or a machine's helper; a link not shown ends it.
        "authorize" => match claude_page_of(&event["url"]) {
            Ok(page) => {
                launch.authorize = Some(page);
                launch.phase = Phase::Waiting;
            }
            Err(NotShown::Unverified(host)) => {
                launch.unverified_host = host;
                ended(launch, Phase::Failed, "claudeUnverifiedPage");
            }
            Err(NotShown::Unreadable) => ended(launch, Phase::Failed, "claudeUnreadable"),
        },
        // Its link for a browser on the Core host: shown while it waits; a
        // link not Anthropic's ends the launch, as above.
        "returnPage" if launch.harness == Harness::Claude => match claude_return_of(&event["url"]) {
            Ok((page, _)) => {
                // Another link is reached anew.
                if launch.return_page.as_ref() != Some(&page) {
                    launch.reached = false;
                }
                launch.return_page = Some(page);
            }
            Err(NotShown::Unverified(host)) => {
                launch.unverified_host = host;
                ended(launch, Phase::Failed, "claudeUnverifiedPage");
            }
            Err(NotShown::Unreadable) => ended(launch, Phase::Failed, "claudeUnreadable"),
        },
        // No link that returns by itself, or none any more: the CLI gave none
        // (its listener didn't start, say), its port is taken here, or the
        // forward to its machine didn't come up or is gone. While it waits,
        // a launch that takes no code has nothing left to show: it ends, why.
        "noReturn" if launch.harness == Harness::Claude => {
            launch.return_page = None;
            if launch.phase == Phase::Waiting && !launch.takes_code {
                let reason = match event["reason"].as_str() {
                    Some(reason @ ("claudeReturnPortTaken" | "claudeReturnPortUnknown" | "claudeReturnForwardFailed")) => reason,
                    _ => "claudeNoReturn",
                };
                ended(launch, Phase::Failed, reason);
            }
        }
        // Claude Code took the code as not whole and asks again.
        "codeIncomplete" if launch.authorize.is_some() => {
            launch.phase = Phase::Waiting;
            launch.reason = Some("claudeCodeIncomplete".into());
        }
        // Claude Code refused the code: its own words, without the code. Still
        // waiting (no code given here), it was the browser that came back.
        "loginFailed" => {
            let message = words(&event["message"]);
            let expired = message.as_deref().is_some_and(|message| message.to_lowercase().contains("expired"));
            let returned = launch.phase == Phase::Waiting;
            launch.message = message;
            match (expired, returned) {
                (true, _) => ended(launch, Phase::Expired, "claudeCodeExpired"),
                (false, true) => ended(launch, Phase::Failed, "claudeReturnFailed"),
                (false, false) => ended(launch, Phase::Failed, "claudeLoginFailed"),
            }
        }
        "exited" => {
            let code = event["code"].as_i64().and_then(|code| i32::try_from(code).ok());
            launch.exit_code = code;
            match event["stopped"].as_str() {
                Some("cancelled") => ended(launch, Phase::Cancelled, "cancelled"),
                Some("timedOut") => ended(launch, Phase::TimedOut, "timedOut"),
                _ if code == Some(0) => launch.phase = Phase::Verifying,
                _ => ended(launch, Phase::Failed, "exit"),
            }
        }
        "status" => {
            if event["unreadable"] == true {
                return ended(launch, Phase::Failed, "statusUnreadable");
            }
            let signed_in = event["claudeLoggedIn"] == true;
            launch.account = Some(Account {
                signed_in,
                method: short(&event["claudeAuthMethod"]),
                provider: short(&event["claudeApiProvider"]),
                plan: None,
            });
            if signed_in {
                launch.phase = Phase::SignedIn;
            } else {
                ended(launch, Phase::Failed, "stillSignedOut");
            }
        }
        "startFailed" => {
            let message = words(&event["message"]);
            let (phase, reason) = codex_refusal(message.as_deref().unwrap_or_default());
            launch.message = message;
            ended(launch, phase, reason);
        }
        "completed" => {
            if event["success"] == true {
                launch.phase = Phase::Verifying;
            } else {
                let message = words(&event["error"]);
                let (phase, reason) = codex_refusal(message.as_deref().unwrap_or_default());
                launch.message = message;
                ended(launch, phase, reason);
            }
        }
        "account" => {
            let kind = short(&event["accountType"]);
            launch.account = Some(Account {
                signed_in: kind.is_some(),
                plan: if kind.as_deref() == Some("chatgpt") { short(&event["planType"]) } else { None },
                method: kind.clone(),
                provider: None,
            });
            if kind.is_some() {
                launch.phase = Phase::SignedIn;
            } else {
                ended(launch, Phase::Failed, "stillSignedOut");
            }
        }
        "ended" => {
            let reason = short(&event["reason"]).unwrap_or_else(|| "helperEnded".into());
            if reason == "foldersRefused" {
                // Which of a contained machine's folders can't be used, and
                // why: folder names only, never the CLI's output.
                launch.message = words(&event["message"]);
            }
            match reason.as_str() {
                "cancelled" => ended(launch, Phase::Cancelled, "cancelled"),
                "timedOut" => ended(launch, Phase::TimedOut, "timedOut"),
                _ => ended(launch, Phase::Failed, &reason),
            }
        }
        _ => {}
    }
}

/// Where a launch runs: the Core host, or an SSH machine as registered.
enum Target {
    Local,
    Ssh(RemoteMachine),
}

impl Workspace {
    /// Starts a sign-in on the user's consent; its launch and the key that
    /// shows its device code to this browser only.
    pub async fn sign_in_start(self: &Arc<Self>, machine_id: &str, harness: Harness) -> Result<(Launch, String)> {
        let target = if machine_id == "local" {
            Target::Local
        } else {
            let id = machine_id.to_owned();
            Target::Ssh(self.stored(move |store| store.machine(&id)).await.context("Machine is not registered in this Workspace")?)
        };
        if let (Target::Ssh(machine), Harness::Codex) = (&target, harness) {
            if machine.contained {
                bail!("Codex does not run on a contained machine, so it is not signed in there");
            }
        }
        let seconds = match harness {
            Harness::Claude => CLAUDE_SECONDS,
            Harness::Codex => CODEX_SECONDS,
        };
        let now = chrono::Utc::now();
        let launch = Launch {
            id: uuid::Uuid::new_v4().to_string(),
            machine_id: machine_id.to_owned(),
            harness,
            phase: Phase::Starting,
            started_at: stamp(now),
            deadline: stamp(now + chrono::Duration::seconds(seconds as i64)),
            ended_at: None, device: None, authorize: None, return_page: None, reach: None, reached: false,
            takes_code: self.sign_in.takes_codes(),
            reason: None, message: None, exit_code: None, unverified_host: None, account: None, checked: None,
        };
        let key = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
        let (cancel, cancelled) = watch::channel(false);
        let (code, codes) = mpsc::channel(1);
        {
            let mut entries = self.sign_in.entries.lock().unwrap();
            let slot = (machine_id.to_owned(), harness);
            if let Some(entry) = entries.get(&slot).filter(|entry| entry.launch.ended_at.is_none()) {
                return Err(Running(entry.launch.clone()).into());
            }
            if let Some(check) = entries.get_mut(&slot).and_then(|entry| entry.check.take()) {
                check.abort();
            }
            entries.insert(slot, Entry { launch: launch.clone(), holder: digest(&key), cancel, code, check: None });
        }
        let ws = self.clone();
        let started = launch.clone();
        tokio::spawn(async move { ws.sign_in_run(started, target, seconds, cancelled, codes).await });
        Ok((launch, key))
    }

    /// This machine's launches, the device code and the sign-in links only
    /// for the browser whose key started that one; the link that ends in a
    /// code only where a code is taken; the link that returns by itself only
    /// once that browser `reached` this host, and until then where to check.
    pub fn sign_in_launches(&self, machine_id: &str, key: Option<&str>) -> Vec<Launch> {
        let held = key.map(digest);
        let entries = self.sign_in.entries.lock().unwrap();
        let mut out: Vec<Launch> = [Harness::Claude, Harness::Codex].into_iter()
            .filter_map(|harness| entries.get(&(machine_id.to_owned(), harness)))
            .map(|entry| {
                let mut launch = entry.launch.clone();
                if held.as_deref() != Some(entry.holder.as_str()) {
                    launch.device = None;
                    launch.authorize = None;
                    launch.return_page = None;
                    launch.reach = None;
                }
                if !launch.takes_code {
                    launch.authorize = None;
                }
                if !launch.reached {
                    launch.return_page = None;
                }
                launch
            })
            .collect();
        out.sort_by(|a, b| a.started_at.cmp(&b.started_at));
        out
    }

    /// Asks a running launch to end; it ends as cancelled once its CLI has.
    pub fn sign_in_cancel(&self, machine_id: &str, launch_id: &str) -> Result<Launch> {
        let entries = self.sign_in.entries.lock().unwrap();
        let entry = entries.iter()
            .find(|((machine, _), entry)| machine == machine_id && entry.launch.id == launch_id)
            .map(|(_, entry)| entry)
            .context("No such sign-in on this machine")?;
        if entry.launch.ended_at.is_none() {
            let _ = entry.cancel.send(true);
        }
        let mut launch = entry.launch.clone();
        launch.device = None;
        launch.authorize = None;
        launch.return_page = None;
        launch.reach = None;
        Ok(launch)
    }

    /// Passes a code the user gave on to the Claude CLI of their launch, if
    /// it is asking for one; then the launch waits on that CLI. The code is
    /// kept nowhere: it goes from here to that CLI's prompt only.
    pub fn sign_in_code(&self, machine_id: &str, launch_id: &str, key: Option<&str>, code: &str) -> Result<Launch, CodeRefused> {
        let mut entries = self.sign_in.entries.lock().unwrap();
        let entry = entries.iter_mut()
            .find(|((machine, _), entry)| machine == machine_id && entry.launch.id == launch_id)
            .map(|(_, entry)| entry)
            .ok_or(CodeRefused::NoSuchLaunch)?;
        if !entry.launch.takes_code {
            return Err(CodeRefused::NotTaken);
        }
        if key.map(digest).as_deref() != Some(entry.holder.as_str()) {
            return Err(CodeRefused::NotYours);
        }
        let launch = &mut entry.launch;
        if launch.harness != Harness::Claude || launch.phase != Phase::Waiting || launch.authorize.is_none() {
            return Err(CodeRefused::NotAsked);
        }
        if !claude_code_ok(code) {
            return Err(CodeRefused::NotACode);
        }
        entry.code.try_send(code.to_owned()).map_err(|_| CodeRefused::NotAsked)?;
        launch.phase = Phase::Verifying;
        launch.reason = None;
        Ok(launch.clone())
    }

    /// Asks this launch's CLI to stop; nothing else of the launch changes.
    fn sign_in_stop(&self, launch: &Launch) {
        let entries = self.sign_in.entries.lock().unwrap();
        if let Some(entry) = entries.get(&(launch.machine_id.clone(), launch.harness)).filter(|entry| entry.launch.id == launch.id) {
            let _ = entry.cancel.send(true);
        }
    }

    fn sign_in_update(&self, launch: &Launch, change: impl FnOnce(&mut Launch)) -> Option<Launch> {
        let mut entries = self.sign_in.entries.lock().unwrap();
        let entry = entries.get_mut(&(launch.machine_id.clone(), launch.harness))
            .filter(|entry| entry.launch.id == launch.id)?;
        change(&mut entry.launch);
        Some(entry.launch.clone())
    }

    /// Opens this launch's check while its return link waits for a browser
    /// that reached this host, and closes it otherwise: once reached, once
    /// that link is gone (no way back any more) and once the launch ends.
    fn sign_in_check(self: &Arc<Self>, launch: &Launch) {
        let mut entries = self.sign_in.entries.lock().unwrap();
        let Some(entry) = entries.get_mut(&(launch.machine_id.clone(), launch.harness)).filter(|entry| entry.launch.id == launch.id) else {
            return;
        };
        if entry.launch.return_page.is_none() {
            entry.launch.reached = false;
        }
        let wants = entry.launch.phase == Phase::Waiting && entry.launch.return_page.is_some() && !entry.launch.reached;
        if wants && entry.check.is_none() {
            // Not opened (no port here, say): no browser is told apart, so
            // no link is given; the launch goes on to its end.
            if let Ok((check, url)) = open_check(self.clone(), (launch.machine_id.clone(), launch.harness), launch.id.clone()) {
                entry.check = Some(check);
                entry.launch.reach = Some(Reach { url });
            }
        } else if !wants {
            if let Some(check) = entry.check.take() {
                check.abort();
            }
            entry.launch.reach = None;
        }
    }

    /// The browser that started this launch opened its check address: if
    /// the launch still waits, wasn't reached already and its way back is
    /// still held here (by its CLI, or the forward to its machine), its
    /// return link is given from now on. Otherwise nothing changes: of
    /// requests that come at once, one alone reaches it.
    fn sign_in_reached(&self, slot: &(String, Harness), launch_id: &str) -> bool {
        let mut entries = self.sign_in.entries.lock().unwrap();
        let Some(entry) = entries.get_mut(slot).filter(|entry| entry.launch.id == launch_id) else {
            return false;
        };
        let launch = &mut entry.launch;
        // Something listens at its port here, on either loopback address:
        // not taken for held where a bind failed only because this host has
        // no such address, or for a reason that says nothing either way.
        let held = launch.return_page.as_ref()
            .and_then(|page| claude_return_of(&json!(page.url)).ok())
            .is_some_and(|(_, port)| crate::sign_in_drivers::port_at(port) == crate::sign_in_drivers::Port::Held);
        if launch.phase != Phase::Waiting || launch.ended_at.is_some() || launch.reached || !held {
            return false;
        }
        launch.reached = true;
        launch.reach = None;
        // Its check closes by itself, before it tells that browser.
        entry.check = None;
        true
    }

    async fn sign_in_run(self: Arc<Self>, launch: Launch, target: Target, seconds: u64, cancelled: watch::Receiver<bool>,
        codes: mpsc::Receiver<String>) {
        let (tx, mut rx) = mpsc::channel::<Value>(16);
        let driver = {
            let ws = self.clone();
            let harness = launch.harness;
            let cancelled = cancelled.clone();
            tokio::spawn(async move {
                let result = match (target, harness) {
                    (Target::Local, Harness::Claude) => local_claude(&ClaudeHost::here(), &tx, codes, cancelled, seconds).await,
                    (Target::Local, Harness::Codex) => local_codex(ws.codex_program(), &tx, cancelled, seconds).await,
                    (Target::Ssh(machine), Harness::Claude) => over_ssh(&machine, "claude_login", &tx, codes, cancelled, seconds).await,
                    (Target::Ssh(machine), Harness::Codex) => over_ssh(&machine, "codex_login", &tx, codes, cancelled, seconds).await,
                };
                if let Err(error) = result {
                    // Its kind only: what a CLI or SSH said may name the account.
                    let reason = if error.downcast_ref::<std::io::Error>().is_some() { "startFailed" } else { "helperFailed" };
                    let _ = tx.send(json!({"event": "ended", "reason": reason})).await;
                }
            })
        };
        while let Some(event) = rx.recv().await {
            let now = self.sign_in_update(&launch, |launch| apply(launch, &event));
            self.sign_in_check(&launch);
            // Ended by what Core read (a page it doesn't show, say) while the
            // CLI still runs: that CLI is asked to stop, as a cancel does.
            if now.is_some_and(|now| now.phase.ended()) {
                self.sign_in_stop(&launch);
            }
        }
        let _ = driver.await;
        let ended = self.sign_in_update(&launch, |launch| {
            if !launch.phase.ended() {
                let asked = *cancelled.borrow();
                launch.phase = if asked { Phase::Cancelled } else { Phase::Failed };
                launch.reason = Some(if asked { "cancelled" } else { "helperEnded" }.into());
            }
            launch.device = None;
            launch.authorize = None;
            launch.return_page = None;
        });
        self.sign_in_check(&launch);
        // Signed in: the machine as Turns will find it, for its page and the
        // New agent dialog. The launch ends once that check is stored, so a
        // page told it ended reads the machine as checked.
        let checked = if ended.is_some_and(|launch| launch.phase == Phase::SignedIn) {
            Some(crate::machines::check(&self, &launch.machine_id).await.is_ok())
        } else {
            None
        };
        self.sign_in_update(&launch, |launch| {
            launch.checked = checked;
            launch.ended_at = Some(stamp(chrono::Utc::now()));
        });
    }
}

/// The path a launch's check answers, before its one-time part.
const CHECK_PATH: &str = "/yuzuno-reach/";

/// A launch's check: a listener on this host's IPv4 loopback, at a port the
/// system picks, answering `GET /yuzuno-reach/<nonce>` with this launch's
/// own nonce (`sign_in_reached`). Its address goes only to the browser that
/// started the launch. Opening it shows only that this browser reaches
/// Core's own loopback for this sign-in, not that it reaches the CLI's
/// return address, another port. Nothing else of a request is read; the
/// CLI's own address is never touched.
fn open_check(ws: Arc<Workspace>, slot: (String, Harness), launch_id: String) -> std::io::Result<(tokio::task::AbortHandle, String)> {
    let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))?;
    listener.set_nonblocking(true)?;
    let listener = tokio::net::TcpListener::from_std(listener)?;
    let port = listener.local_addr()?.port();
    let nonce = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
    let url = format!("http://localhost:{port}{CHECK_PATH}{nonce}");
    let task = tokio::spawn(answer_checks(listener, digest(&nonce), ws, slot, launch_id));
    Ok((task.abort_handle(), url))
}

/// Answers a launch's check until a browser opened it while the way back
/// held: then it closes, the other connections it holds with it, and only
/// then tells that browser 204, so once told, nothing answers there any
/// more. Anything else is a 404: another path, method or nonce, a launch
/// that no longer waits, was reached already or whose way back is gone.
/// Up to 8 connections at once, so a browser's idle one doesn't hold up the
/// request it then sends on another.
async fn answer_checks(listener: tokio::net::TcpListener, nonce: String, ws: Arc<Workspace>, slot: (String, Harness), launch_id: String) {
    let mut open = tokio::task::JoinSet::new();
    let mut browser = loop {
        tokio::select! {
            accepted = listener.accept(), if open.len() < 8 => {
                let Ok((stream, _)) = accepted else {
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                    continue;
                };
                let (nonce, ws, slot, launch_id) = (nonce.clone(), ws.clone(), slot.clone(), launch_id.clone());
                open.spawn(async move { answer_check(stream, &nonce, &ws, &slot, &launch_id).await });
            }
            Some(done) = open.join_next() => {
                if let Ok(Some(stream)) = done {
                    break stream;
                }
            }
        }
    };
    drop(listener);
    drop(open);
    answer(&mut browser, "204 No Content").await;
}

/// One connection to a launch's check: that launch's browser, while the way
/// back held (`sign_in_reached`), given back unanswered for `answer_checks`
/// to tell once it closed; anything else is answered 404 here. Only the
/// request's first line is read, for 2 s at most.
async fn answer_check(mut stream: tokio::net::TcpStream, nonce: &str, ws: &Workspace, slot: &(String, Harness), launch_id: &str)
    -> Option<tokio::net::TcpStream> {
    let line = tokio::time::timeout(std::time::Duration::from_secs(2), request_line(&mut stream)).await.ok().flatten();
    let mine = line.as_deref().and_then(|line| line.strip_prefix("GET "))
        .and_then(|rest| rest.split(' ').next())
        .and_then(|target| target.strip_prefix(CHECK_PATH))
        .is_some_and(|given| digest(given) == nonce);
    if mine && ws.sign_in_reached(slot, launch_id) {
        return Some(stream);
    }
    answer(&mut stream, "404 Not Found").await;
    None
}

/// Tells a connection to a launch's check `status`, and ends it.
async fn answer(stream: &mut tokio::net::TcpStream, status: &str) {
    use tokio::io::AsyncWriteExt;
    let answer = format!("HTTP/1.1 {status}\r\nCache-Control: no-store\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    let _ = stream.write_all(answer.as_bytes()).await;
    let _ = stream.shutdown().await;
}

/// A request's first line, up to 2 KiB; none if it doesn't come whole.
async fn request_line(stream: &mut tokio::net::TcpStream) -> Option<String> {
    use tokio::io::AsyncReadExt;
    let mut seen = Vec::with_capacity(256);
    let mut chunk = [0u8; 512];
    while seen.len() < 2048 {
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 {
            return None;
        }
        seen.extend_from_slice(&chunk[..read]);
        if let Some(end) = seen.windows(2).position(|pair| pair == b"\r\n") {
            return String::from_utf8(seen[..end].to_vec()).ok();
        }
    }
    None
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Start {
    harness: Harness,
}

fn key_of(headers: &HeaderMap) -> Option<&str> {
    headers.get(KEY_HEADER).and_then(|value| value.to_str().ok()).filter(|key| key.len() == 64)
}

async fn start(ApiState(ws): ApiState<Arc<Workspace>>, Path(id): Path<String>, Json(request): Json<Start>) -> Result<Response, ApiError> {
    match ws.sign_in_start(&id, request.harness).await {
        Ok((launch, key)) => Ok(Json(json!({"launch": launch, "key": key})).into_response()),
        Err(error) => match error.downcast::<Running>() {
            Ok(running) => {
                let message = running.to_string();
                let mut launch = running.0;
                launch.device = None;
                launch.authorize = None;
                launch.return_page = None;
                launch.reach = None;
                Ok((StatusCode::CONFLICT, Json(json!({"error": message, "code": "sign_in_running", "launch": launch}))).into_response())
            }
            Err(error) => Err(error.into()),
        },
    }
}

/// This machine's launches, and whether a Claude sign-in here would take a
/// code (`State::takes_codes`): without one, the page offers it only where
/// the sign-in can return by itself.
async fn read(ApiState(ws): ApiState<Arc<Workspace>>, Path(id): Path<String>, headers: HeaderMap) -> Json<Value> {
    Json(json!({"launches": ws.sign_in_launches(&id, key_of(&headers)), "takesCode": ws.sign_in.takes_codes()}))
}

async fn cancel(ApiState(ws): ApiState<Arc<Workspace>>, Path((id, launch)): Path<(String, String)>) -> Result<Json<Value>, ApiError> {
    Ok(Json(json!({"launch": ws.sign_in_cancel(&id, &launch)?})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Code {
    code: String,
}

/// A code from Anthropic's page, for the launch this browser started.
async fn code(ApiState(ws): ApiState<Arc<Workspace>>, Path((id, launch)): Path<(String, String)>, headers: HeaderMap,
    Json(request): Json<Code>) -> Response {
    match ws.sign_in_code(&id, &launch, key_of(&headers), request.code.trim()) {
        Ok(launch) => Json(json!({"launch": launch})).into_response(),
        Err(refused) => (refused.status(), Json(json!({"error": refused.to_string(), "code": refused.code()}))).into_response(),
    }
}

/// The sign-in routes: in `server::settings_routes`, so no Agent credential
/// reaches them, on Core's own port and on the phone entry. The code's route
/// is built only for tests (`State::takes_codes`): a build users run has
/// none, so no code reaches it.
pub fn router() -> Router<Arc<Workspace>> {
    let routes = Router::new()
        .route("/api/machines/{id}/sign-in", get(read).post(start))
        .route("/api/machines/{id}/sign-in/{launch}", delete(cancel));
    if cfg!(test) {
        routes.route("/api/machines/{id}/sign-in/{launch}/code", post(code))
    } else {
        routes
    }
}

#[cfg(test)]
#[path = "sign_in_launch_tests.rs"]
mod tests;
