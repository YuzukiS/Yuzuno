//! How each CLI is asked to sign in (YN-283), for `sign_in_launch`: the
//! protocol adapters, with no state or route of their own.
//! - Claude Code: `claude auth login --claudeai`, unmodified, under a
//!   pseudo-terminal of its own. Its output is read only for its sign-in link
//!   and how a code it was given went (`ClaudeScreen`), and never passed on;
//!   a code from the user is typed at its prompt. Its BROWSER only records
//!   the link it would open on its machine (`Recorder`), whose sign-in
//!   returns to it by itself; on an SSH machine Core forwards that return
//!   address (`forward_return`). Signed in, `claude auth status` says how
//!   (`machines::claude_sign_in`).
//! - Codex: its own `app-server`, asked for `account/login/start` with
//!   `chatgptDeviceCode` only; its official page and short code are passed
//!   on, a completed sign-in is followed by `account/read`. A cancel or the
//!   time limit is `account/login/cancel`.
//! - An SSH machine: the same, run by its helper (`remote_helper.py`
//!   `claude_login` / `codex_login`) over a connection of its own.
//! Each driver sends its events to `tx` and ends when it is done, asked to
//! stop (`cancelled`) or out of time (`seconds`).
use crate::remote::RemoteMachine;
use anyhow::{Context, Result};
use serde::Serialize;
use serde_json::{json, Value};
use std::time::Duration;
use tokio::sync::{mpsc, watch};

/// Longest event line taken from a machine's helper.
const LINE_BYTES: usize = 4096;

/// A device sign-in's official page and short code, as Codex gave them.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub verification_url: String,
    pub user_code: String,
}

/// The one page a Codex device sign-in is shown with: OpenAI's. Codex 0.156.1
/// and 0.177.4 (the versions on Yuzuno's machines) both give
/// `{issuer}/codex/device`, with the issuer `https://auth.openai.com` unless
/// the app-server's environment sets `CODEX_APP_SERVER_LOGIN_ISSUER`
/// (codex-rs/login `device_code_auth.rs` `request_device_code`, `server.rs`
/// `DEFAULT_ISSUER`; app-server `account_processor.rs`). Any other page is
/// not shown, nor its code.
pub const OFFICIAL_DEVICE_PAGE: &str = "https://auth.openai.com/codex/device";

/// Why a device sign-in's page and code are not shown.
#[derive(Debug, PartialEq)]
pub(crate) enum NotShown {
    /// No page or code, or a code not as Codex gives them.
    Unreadable,
    /// A page other than `OFFICIAL_DEVICE_PAGE`: the host it named, if any.
    Unverified(Option<String>),
}

/// A device sign-in's page and code as Core takes them, from Codex on the
/// Core host and from a machine's helper alike (`sign_in_launch::apply`).
/// The page must be OpenAI's: it is parsed, and then `OFFICIAL_DEVICE_PAGE`
/// itself is passed on, never the text Codex gave. The code is a short one.
pub(crate) fn device_of(url: &Value, code: &Value) -> Result<Device, NotShown> {
    let (Some(url), Some(code)) = (url.as_str(), code.as_str()) else {
        return Err(NotShown::Unreadable);
    };
    if !((4..=32).contains(&code.len()) && code.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')) {
        return Err(NotShown::Unreadable);
    }
    let page = reqwest::Url::parse(url).map_err(|_| NotShown::Unverified(None))?;
    let official = page.scheme() == "https" && page.host_str() == Some("auth.openai.com") && page.port().is_none()
        && page.username().is_empty() && page.password().is_none()
        && page.path() == "/codex/device" && page.query().is_none() && page.fragment().is_none();
    if !official {
        // A parsed host is ASCII (IDNA); bounded for the words that name it.
        let host = page.host_str().filter(|host| host.len() <= 100).map(str::to_owned);
        return Err(NotShown::Unverified(host));
    }
    Ok(Device { verification_url: OFFICIAL_DEVICE_PAGE.to_owned(), user_code: code.to_owned() })
}

/// Claude Code's sign-in link, as its `auth login` prints it under its
/// prompt for a code: Anthropic's page, which shows the user a code once
/// they sign in there (Claude Code docs, "OAuth login fails in WSL2, SSH or
/// containers").
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Authorize {
    pub url: String,
}

/// Where Anthropic shows the code of a sign-in opened by that link: the
/// `redirect_uri` Claude Code 2.1.337 gives it (`MANUAL_REDIRECT_URL`).
const CLAUDE_CODE_PAGE: &str = "https://platform.claude.com/oauth/code/callback";
/// Longest link taken from Claude Code's output.
const PAGE_BYTES: usize = 2048;

/// A Claude sign-in link as Core takes it, from the Core host and from a
/// machine's helper alike (`sign_in_launch::apply`): Anthropic's own page
/// only, passed on as parsed. Claude Code 2.1.337 prints
/// `https://claude.ai/oauth/authorize?z-<code challenge>`, and the whole
/// link (`claude.com/cai/oauth/authorize?...`) where its parameters are not
/// the usual ones; then its `redirect_uri` must be Anthropic's code page.
pub(crate) fn claude_page_of(url: &Value) -> Result<Authorize, NotShown> {
    let Some(url) = url.as_str().filter(|url| url.len() <= PAGE_BYTES) else {
        return Err(NotShown::Unreadable);
    };
    let page = reqwest::Url::parse(url).map_err(|_| NotShown::Unverified(None))?;
    let host = page.host_str();
    let plain = page.scheme() == "https" && page.port().is_none() && page.username().is_empty()
        && page.password().is_none() && page.fragment().is_none();
    let short = host == Some("claude.ai") && page.path() == "/oauth/authorize"
        && page.query().and_then(|query| query.strip_prefix("z-")).is_some_and(|challenge| (16..=256).contains(&challenge.len())
            && challenge.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
    let only = |name: &str, value: &str| {
        let mut given = page.query_pairs().filter(|(key, _)| key == name);
        given.next().is_some_and(|(_, given)| given == value) && given.next().is_none()
    };
    let whole = matches!((host, page.path()), (Some("claude.com"), "/cai/oauth/authorize") | (Some("claude.ai"), "/oauth/authorize"))
        && only("redirect_uri", CLAUDE_CODE_PAGE) && only("response_type", "code");
    if !(plain && (short || whole)) {
        return Err(NotShown::Unverified(host.filter(|host| host.len() <= 100).map(str::to_owned)));
    }
    Ok(Authorize { url: page.to_string() })
}

/// A code as Anthropic's page shows it, `<code>#<state>`: one line of
/// printable ASCII with one `#` inside. Nothing else is typed at the CLI's
/// prompt, so no keystroke but the code and its Enter reaches its terminal.
pub(crate) fn claude_code_ok(code: &str) -> bool {
    (8..=1024).contains(&code.len()) && code.bytes().all(|b| b.is_ascii_graphic())
        && code.matches('#').count() == 1 && !code.starts_with('#') && !code.ends_with('#')
}

/// Claude Code's link for a browser on its own machine, the one it opens
/// there itself where it can: Anthropic's page, which after a sign-in sends
/// the browser back to the CLI at `http://localhost:<port>/callback`, so no
/// code is shown or typed. Taken from its BROWSER (`Recorder`), Anthropic's
/// own page only, as parsed, with that port.
pub(crate) fn claude_return_of(url: &Value) -> Result<(Authorize, u16), NotShown> {
    let Some(url) = url.as_str().filter(|url| url.len() <= PAGE_BYTES) else {
        return Err(NotShown::Unreadable);
    };
    let page = reqwest::Url::parse(url).map_err(|_| NotShown::Unverified(None))?;
    let host = page.host_str();
    let plain = page.scheme() == "https" && page.port().is_none() && page.username().is_empty()
        && page.password().is_none() && page.fragment().is_none();
    let anthropic = matches!((host, page.path()), (Some("claude.com"), "/cai/oauth/authorize") | (Some("claude.ai"), "/oauth/authorize"));
    let only = |name: &str| {
        let mut given = page.query_pairs().filter(|(key, _)| key == name).map(|(_, value)| value.into_owned());
        given.next().filter(|_| given.next().is_none())
    };
    let port = only("redirect_uri").and_then(|back| reqwest::Url::parse(&back).ok()).and_then(|back| {
        let local = back.scheme() == "http" && back.host_str() == Some("localhost") && back.path() == "/callback"
            && back.query().is_none() && back.fragment().is_none() && back.username().is_empty() && back.password().is_none();
        back.port().filter(|port| local && *port >= 1024)
    });
    match port {
        Some(port) if plain && anthropic && only("response_type").as_deref() == Some("code") => Ok((Authorize { url: page.to_string() }, port)),
        _ => Err(NotShown::Unverified(host.filter(|host| host.len() <= 100).map(str::to_owned))),
    }
}

/// A BROWSER for Claude Code that opens nothing: a script, in a folder only
/// Core's user can enter, that records the first link it is given there for
/// Core to read. The folder goes with it.
pub(crate) struct Recorder {
    dir: tempfile::TempDir,
}

impl Recorder {
    pub(crate) fn new() -> Result<Self> {
        let dir = tempfile::Builder::new().prefix("yuzuno-claude-").tempdir()?;
        let link = dir.path().join("link");
        let link = link.to_str().filter(|link| !link.contains('\'') && !link.chars().any(char::is_control))
            .context("No folder for Claude Code's link")?;
        // Only the shell's own commands: nothing is looked up on its PATH.
        let script = format!("#!/bin/sh\n[ -e '{link}' ] || printf '%s\\n' \"$1\" > '{link}'\n");
        let program = dir.path().join("browser");
        std::fs::write(&program, script)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700))?;
        }
        Ok(Self { dir })
    }

    pub(crate) fn program(&self) -> std::path::PathBuf {
        self.dir.path().join("browser")
    }

    /// The link, once it is all written (with its line end).
    pub(crate) fn link(&self) -> Option<String> {
        use std::io::Read;
        let mut text = String::new();
        std::fs::File::open(self.dir.path().join("link")).ok()?
            .take(PAGE_BYTES as u64 + 2).read_to_string(&mut text).ok()?;
        text.strip_suffix('\n').filter(|line| !line.contains('\n')).map(str::to_owned)
    }
}

/// Most of Claude Code's output kept while it is read.
const SCREEN_BYTES: usize = 64 * 1024;

#[derive(Default, Clone, Copy, PartialEq, Debug)]
enum Stage {
    #[default]
    Starting,
    /// Its prompt for a code is up.
    Asking,
    /// Given a code; how it went is not known yet.
    Sent,
    Done,
}

/// What Claude Code's sign-in prints, read for the few things Core passes on:
/// its link once it asks for a code (`authorize`), and how a code it was
/// given, or a browser that came back to it, went (`codeIncomplete`,
/// `loginFailed`). Its output itself is never passed on: given a code, the
/// CLI prints it back. Kept only since the last step, bounded; the helper
/// reads the same (remote_helper.py `ClaudeScreen`). As Claude Code 2.1.337
/// prints it.
#[derive(Default)]
pub(crate) struct ClaudeScreen {
    raw: Vec<u8>,
    stage: Stage,
    /// The code last typed, only to keep it out of what is passed on.
    code: Option<String>,
}

impl ClaudeScreen {
    fn mark(&mut self, stage: Stage) {
        self.raw.clear();
        self.stage = stage;
    }

    /// The next of its output; an event when this shows one.
    pub(crate) fn read(&mut self, chunk: &[u8]) -> Option<Value> {
        self.raw.extend_from_slice(chunk);
        if self.raw.len() > SCREEN_BYTES {
            self.raw.drain(..self.raw.len() - SCREEN_BYTES);
        }
        let (text, links) = screen(&self.raw);
        match self.stage {
            Stage::Starting => {
                let at = text.find("Paste code here")?;
                // Its hyperlink's target, else the link as printed above the prompt.
                let shown = text[..at].split_whitespace().filter(|word| word.starts_with("https://")).last();
                let link = links.last().map(String::as_str).or(shown).filter(|link| link.len() <= PAGE_BYTES).map(str::to_owned);
                self.mark(Stage::Asking);
                Some(json!({"event": "authorize", "url": link}))
            }
            Stage::Sent if text.contains("look like the full code") => {
                self.mark(Stage::Asking);
                Some(json!({"event": "codeIncomplete"}))
            }
            Stage::Sent | Stage::Asking => self.failure(&text, false),
            Stage::Done => None,
        }
    }

    /// A code is about to be typed at its prompt.
    pub(crate) fn sent(&mut self, code: &str) {
        self.code = Some(code.to_owned());
        self.mark(Stage::Sent);
    }

    /// Once it exited: a refusal it printed last without a line end.
    pub(crate) fn finish(&mut self) -> Option<Value> {
        if !matches!(self.stage, Stage::Sent | Stage::Asking) {
            return None;
        }
        let (text, _) = screen(&self.raw);
        self.failure(&text, true)
    }

    /// "Couldn't log in: <why>", its words without the code.
    fn failure(&mut self, text: &str, ended: bool) -> Option<Value> {
        let (at, said) = ["Couldn't log in:", "Couldn\u{2019}t log in:"].iter()
            .find_map(|said| text.find(said).map(|at| (at, said.len())))?;
        let rest = &text[at + said..];
        let line = match rest.find('\n') {
            Some(end) => &rest[..end],
            None if ended => rest,
            None => return None,
        };
        let mut message = line.to_owned();
        if let Some(code) = self.code.take() {
            for part in std::iter::once(code.as_str()).chain(code.split('#')).filter(|part| part.len() >= 4) {
                message = message.replace(part, "…");
            }
        }
        // A code from a browser that came back is unknown here: any long run that could be one.
        let message = without_long_runs(&message);
        self.mark(Stage::Done);
        Some(json!({"event": "loginFailed", "message": message}))
    }
}

/// `text` with each run of 16 or more letters, digits, `_` or `-` (as long
/// as a code could be) as `…`.
fn without_long_runs(text: &str) -> String {
    let (mut out, mut run) = (String::with_capacity(text.len()), String::new());
    let flush = |out: &mut String, run: &mut String| {
        out.push_str(if run.chars().count() >= 16 { "…" } else { run.as_str() });
        run.clear();
    };
    for c in text.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            run.push(c);
        } else {
            flush(&mut out, &mut run);
            out.push(c);
        }
    }
    flush(&mut out, &mut run);
    out
}

/// The text a terminal shows of `raw`, and the targets of its hyperlinks
/// (OSC 8): escape sequences dropped, line ends as `\n`, other control
/// characters dropped. An unfinished sequence at its end is dropped too.
fn screen(raw: &[u8]) -> (String, Vec<String>) {
    let (mut text, mut links, mut at) = (Vec::new(), Vec::new(), 0);
    while at < raw.len() {
        if raw[at] != 0x1b {
            match raw[at] {
                b'\r' | b'\n' => text.push(b'\n'),
                0..=0x1f | 0x7f => {}
                byte => text.push(byte),
            }
            at += 1;
            continue;
        }
        at = match raw.get(at + 1) {
            // CSI: parameters and intermediates, then its final byte.
            Some(b'[') => raw[at + 2..].iter().position(|b| (0x40..=0x7e).contains(b)).map_or(raw.len(), |end| at + 3 + end),
            // OSC, to BEL or ESC \.
            Some(b']') => {
                let body = &raw[at + 2..];
                let Some(end) = body.iter().position(|b| *b == 0x07 || *b == 0x1b) else { break };
                if let Some(link) = body[..end].strip_prefix(b"8;").and_then(|rest| rest.iter().position(|b| *b == b';').map(|i| &rest[i + 1..])) {
                    if !link.is_empty() {
                        links.push(String::from_utf8_lossy(link).into_owned());
                    }
                }
                at + 2 + end + if body[end] == 0x1b { 2 } else { 1 }
            }
            // Another escape: intermediates, then its final byte.
            Some(_) => raw[at + 1..].iter().position(|b| (0x30..=0x7e).contains(b)).map_or(raw.len(), |end| at + 2 + end),
            None => raw.len(),
        };
    }
    (String::from_utf8_lossy(&text).into_owned(), links)
}

/// Once the user asked a launch to end (or its entry is gone). The watch's
/// guard is dropped here, so no select! holds it across an await.
pub(crate) async fn asked(cancelled: &mut watch::Receiver<bool>) {
    let _ = cancelled.wait_for(|asked| *asked).await;
}

/// What a Claude sign-in on the Core host finds there.
pub(crate) struct ClaudeHost {
    /// The `claude` Core runs, from Core's PATH.
    pub executable: Option<String>,
    /// claude-swap keeps this host's Claude logins: its accounts are added
    /// and switched in claude-swap, so Yuzuno does not sign the CLI in here.
    pub swapped: bool,
}

impl ClaudeHost {
    pub(crate) fn here() -> Self {
        Self {
            executable: crate::machines::find_executable("claude"),
            swapped: crate::machines::find_executable("cswap").is_some(),
        }
    }
}

/// How long after Claude Code asks for a code its BROWSER may still be given
/// the link that returns to it: 2.1.337 prints its prompt, then opens that
/// link at once, unless its listener didn't start. The machine helper is
/// given it too (`noReturnAfter`). Shorter in tests.
pub(crate) const NO_RETURN_AFTER: Duration = Duration::from_secs(if cfg!(test) { 2 } else { 10 });

/// `claude auth login --claudeai` on the Core host, unmodified, under a
/// terminal of its own and Core's environment (Core's Claude runs with it).
/// Its link is passed on once it asks for a code (`ClaudeScreen`), a code
/// from `codes` is typed at its prompt, and nothing else of its output is
/// passed on. The link it would open in a browser here goes on as
/// `returnPage`: a sign-in there returns to it here by itself. Asking for a
/// code with no such link within NO_RETURN_AFTER, it gives `noReturn`.
pub(crate) async fn local_claude(host: &ClaudeHost, tx: &mpsc::Sender<Value>, mut codes: mpsc::Receiver<String>,
    mut cancelled: watch::Receiver<bool>, seconds: u64) -> Result<()> {
    let refused = match (&host.executable, host.swapped) {
        (None, _) => Some("claudeMissing"),
        (_, true) => Some("cswap"),
        _ => None,
    };
    let (Some(executable), None) = (host.executable.clone(), refused) else {
        tx.send(json!({"event": "ended", "reason": refused})).await?;
        return Ok(());
    };
    #[cfg(unix)]
    {
        let recorder = Recorder::new()?;
        let (mut child, mut output, input) = terminal::spawn(&executable, &["auth", "login", "--claudeai"], &recorder.program())?;
        tx.send(json!({"event": "started"})).await?;
        let pid = child.id();
        let mut screen = ClaudeScreen::default();
        let deadline = tokio::time::sleep(Duration::from_secs(seconds));
        tokio::pin!(deadline);
        let mut look = tokio::time::interval(Duration::from_millis(250));
        let mut looked = false;
        let mut asked_at: Option<tokio::time::Instant> = None;
        let stopped = loop {
            tokio::select! {
                status = child.wait() => { let _ = status?; break None; }
                _ = look.tick(), if !looked => if let Some(link) = recorder.link() {
                    looked = true;
                    tx.send(json!({"event": "returnPage", "url": link})).await?;
                } else if asked_at.is_some_and(|at| at.elapsed() >= NO_RETURN_AFTER) {
                    looked = true;
                    tx.send(json!({"event": "noReturn"})).await?;
                },
                Some(chunk) = output.recv() => if let Some(event) = screen.read(&chunk) {
                    if event["event"] == "authorize" {
                        asked_at.get_or_insert_with(tokio::time::Instant::now);
                    }
                    tx.send(event).await?;
                },
                Some(code) = codes.recv() => {
                    screen.sent(&code);
                    // A CLI that ended meanwhile is told by its exit.
                    let _ = terminal::type_in(&input, code).await;
                }
                _ = asked(&mut cancelled) => break Some("cancelled"),
                _ = &mut deadline => break Some("timedOut"),
            }
        };
        let status = match stopped {
            None => child.wait().await?,
            Some(_) => terminal::end(&mut child, pid).await?,
        };
        if stopped.is_none() {
            // What it printed last (why a code was refused, say), before its exit.
            let until = tokio::time::Instant::now() + Duration::from_secs(1);
            while let Ok(Some(chunk)) = tokio::time::timeout_at(until, output.recv()).await {
                if let Some(event) = screen.read(&chunk) {
                    tx.send(event).await?;
                }
            }
            if let Some(event) = screen.finish() {
                tx.send(event).await?;
            }
        }
        let code = terminal::code(&status);
        let mut exited = json!({"event": "exited", "code": code});
        if let Some(why) = stopped {
            exited["stopped"] = why.into();
        }
        tx.send(exited).await?;
        if stopped.is_none() && code == 0 {
            let sign_in = crate::machines::claude_sign_in(&executable, Duration::from_secs(15)).await;
            tx.send(match sign_in.state.as_str() {
                "signedIn" | "signedOut" => json!({"event": "status", "claudeLoggedIn": sign_in.state == "signedIn",
                    "claudeAuthMethod": sign_in.method, "claudeApiProvider": sign_in.provider}),
                _ => json!({"event": "status", "unreadable": true}),
            }).await?;
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let _ = (executable, &mut codes, &mut cancelled, seconds, Recorder::new);
        tx.send(json!({"event": "ended", "reason": "unsupported"})).await?;
        Ok(())
    }
}

/// A Codex device sign-in on the Core host: Codex's own app-server, with
/// Core's environment (its CODEX_HOME), asked for `chatgptDeviceCode` only.
/// A request of Codex's is refused: a sign-in asks nothing of anyone.
pub(crate) async fn local_codex(program: &str, tx: &mpsc::Sender<Value>, mut cancelled: watch::Receiver<bool>, seconds: u64) -> Result<()> {
    if crate::machines::find_executable(program).is_none() {
        tx.send(json!({"event": "ended", "reason": "codexMissing"})).await?;
        return Ok(());
    }
    let step = Duration::from_secs(30);
    let (events_tx, mut events) = mpsc::channel::<Value>(32);
    let rpc = crate::rpc::Rpc::spawn_env(program, &[], &[], events_tx).await?;
    let result = async {
        rpc.request_within("initialize", json!({"clientInfo": {"name": "yuzuno_v2", "title": "Yuzuno", "version": "0.1.0"},
            "capabilities": {"experimentalApi": true}}), step).await?;
        rpc.send(json!({"method": "initialized"})).await?;
        let started = match rpc.request_within("account/login/start", json!({"type": "chatgptDeviceCode"}), step).await {
            Ok(started) => started,
            Err(error) => {
                let message = error.downcast_ref::<crate::rpc::RpcError>().map(|error| error.message.clone());
                tx.send(json!({"event": "startFailed", "message": message})).await?;
                return Ok(());
            }
        };
        let login = started["loginId"].as_str().filter(|id| !id.is_empty() && id.len() <= 200);
        let Some(login) = login.filter(|_| started["type"] == "chatgptDeviceCode").map(str::to_owned) else {
            tx.send(json!({"event": "ended", "reason": "codexUnreadable"})).await?;
            return Ok(());
        };
        // As Codex gave them: Core checks the page where it takes it in
        // (`sign_in_launch::apply`), for this host and an SSH machine alike,
        // and a page it doesn't show ends the launch, which cancels this.
        tx.send(json!({"event": "device", "verificationUrl": started["verificationUrl"], "userCode": started["userCode"]})).await?;
        let deadline = tokio::time::sleep(Duration::from_secs(seconds));
        tokio::pin!(deadline);
        let completed = loop {
            let why = tokio::select! {
                event = events.recv() => match event {
                    None => break None,
                    Some(event) if event.get("id").is_some() => {
                        let _ = rpc.try_send(json!({"id": event["id"], "error": {"code": -32601, "message": "sign-in only"}}));
                        continue;
                    }
                    // Its loginId, or none: this app-server runs only this sign-in.
                    Some(event) if event["method"] == "account/login/completed"
                        && (event["params"]["loginId"].is_null() || event["params"]["loginId"] == login.as_str()) =>
                        break Some(event["params"].clone()),
                    Some(event) if event["method"] == "yuzuno/disconnected" => break None,
                    Some(_) => continue,
                },
                _ = asked(&mut cancelled) => "cancelled",
                _ = &mut deadline => "timedOut",
            };
            let status = rpc.request_within("account/login/cancel", json!({"loginId": login}), Duration::from_secs(5)).await
                .ok().and_then(|answer| answer["status"].as_str().filter(|s| matches!(*s, "canceled" | "notFound")).map(str::to_owned));
            tx.send(json!({"event": "ended", "reason": why, "cancel": status.unwrap_or_else(|| "unknown".into())})).await?;
            return Ok(());
        };
        let Some(params) = completed else {
            tx.send(json!({"event": "ended", "reason": "codexEnded"})).await?;
            return Ok(());
        };
        if params["success"] != true {
            tx.send(json!({"event": "completed", "success": false, "error": params["error"]})).await?;
            return Ok(());
        }
        tx.send(json!({"event": "completed", "success": true})).await?;
        let read = rpc.request_within("account/read", json!({"refreshToken": false}), step).await?;
        let account = &read["account"];
        tx.send(json!({"event": "account", "accountType": account["type"], "planType": account["planType"]})).await?;
        Result::<()>::Ok(())
    }.await;
    rpc.close();
    result
}

/// A sign-in on an SSH machine: the machine's helper over a connection of
/// its own, given the request on its first line, then a line for each code
/// from `codes` (`{"code": ...}`) and `cancel`; its event lines are passed
/// on, at most LINE_BYTES each. Claude Code's return link goes on once its
/// return address is forwarded here (`Forward`), for as long as the sign-in
/// runs. However it ends (the helper done, a cancel, the time limit, or an
/// error writing to the helper, reading its lines or passing them on), the
/// helper and the forward are ended and waited for before this returns: until
/// then the launch would stay running, refusing the machine's next sign-in,
/// and the forwarded port stay held.
pub(crate) async fn over_ssh(machine: &RemoteMachine, action: &'static str, tx: &mpsc::Sender<Value>,
    mut codes: mpsc::Receiver<String>, mut cancelled: watch::Receiver<bool>, seconds: u64) -> Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};
    let mut request = json!({"action": action, "seconds": seconds, "root": machine.root(), "contained": machine.contained,
        "noReturnAfter": NO_RETURN_AFTER.as_secs()});
    if action == "codex_login" {
        request["codex"] = json!(machine.codex);
    }
    let mut child = crate::remote::sign_in_helper(machine)?
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .context("Could not start OpenSSH")?;
    let mut stdin = child.stdin.take().context("SSH stdin is not available")?;
    let stdout = child.stdout.take().context("SSH stdout is not available")?;
    let mut lines = tokio::io::BufReader::new(stdout).take(64 * LINE_BYTES as u64).lines();
    let mut forward: Option<Forward> = None;
    let result = async {
        let mut line = serde_json::to_vec(&request)?;
        line.push(b'\n');
        stdin.write_all(&line).await?;
        stdin.flush().await?;
        // The helper ends itself at its deadline; this is in case it does not.
        let backstop = tokio::time::sleep(Duration::from_secs(seconds + 60));
        tokio::pin!(backstop);
        let mut sent = false;
        loop {
            tokio::select! {
                next = lines.next_line() => match next? {
                    Some(text) if text.len() <= LINE_BYTES => match serde_json::from_str::<Value>(&text) {
                        // One only; a link not Anthropic's goes on to end the launch.
                        Ok(event) if event["event"] == "returnPage" => match claude_return_of(&event["url"]) {
                            Ok((_, port)) if forward.is_none() => {
                                forward = Some(Forward::start(machine.clone(), port, event, tx.clone()));
                            }
                            Ok(_) => {}
                            Err(_) => tx.send(event).await?,
                        },
                        Ok(event) => tx.send(event).await?,
                        Err(_) => {}
                    },
                    Some(_) => {}
                    None => break,
                },
                Some(code) = codes.recv(), if !sent => {
                    let mut line = serde_json::to_vec(&json!({"code": code}))?;
                    line.push(b'\n');
                    let _ = stdin.write_all(&line).await;
                    let _ = stdin.flush().await;
                }
                _ = asked(&mut cancelled), if !sent => {
                    sent = true;
                    let _ = stdin.write_all(b"cancel\n").await;
                    let _ = stdin.flush().await;
                }
                _ = &mut backstop => {
                    let _ = child.kill().await;
                    tx.send(json!({"event": "ended", "reason": "timedOut"})).await?;
                    break;
                }
            }
        }
        Result::<()>::Ok(())
    }.await;
    // Its stdin closing stops the helper's CLI as a cancel does
    // (remote_helper.py `Stop`); a helper still there after 5 s is killed.
    // Either way it is waited for.
    drop(stdin);
    if tokio::time::timeout(Duration::from_secs(5), child.wait()).await.is_err() {
        let _ = child.kill().await;
    }
    if let Some(forward) = forward {
        forward.end().await;
    }
    result
}

/// What binding one loopback address at a port found.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Bind {
    /// Nothing listens there: bound, and let go at once.
    Free,
    /// Something listens there.
    InUse,
    /// This host has no such address: an IPv4- or IPv6-only one.
    Absent,
    /// Another error: whether something listens there is not known.
    Failed,
}

impl Bind {
    pub(crate) fn of(bound: std::io::Result<std::net::TcpListener>) -> Self {
        use rustix::io::Errno;
        let Err(error) = bound else {
            return Self::Free;
        };
        match Errno::from_io_error(&error) {
            Some(errno) if errno == Errno::ADDRINUSE => Self::InUse,
            Some(errno) if [Errno::ADDRNOTAVAIL, Errno::AFNOSUPPORT, Errno::PFNOSUPPORT, Errno::PROTONOSUPPORT].contains(&errno) => Self::Absent,
            _ => Self::Failed,
        }
    }
}

/// Whether something holds a port on this host's loopback.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Port {
    /// Nothing listens there, on either loopback address this host has.
    Free,
    /// Something listens there, on 127.0.0.1 or ::1: what a CLI's own
    /// listener or a forward looks like, whichever address it took.
    Held,
    /// Not known: a bind failed for another reason, and nothing was found
    /// listening; or this host has neither address.
    Unknown,
}

impl Port {
    /// From each address's bind: held where either is in use; an address
    /// this host doesn't have says nothing either way, so it never makes a
    /// port held.
    pub(crate) fn of(ipv4: Bind, ipv6: Bind) -> Self {
        match (ipv4, ipv6) {
            (Bind::InUse, _) | (_, Bind::InUse) => Self::Held,
            (Bind::Failed, _) | (_, Bind::Failed) | (Bind::Absent, Bind::Absent) => Self::Unknown,
            _ => Self::Free,
        }
    }
}

/// Whether something listens at `port` on this host's loopback, 127.0.0.1
/// and ::1 alike (Claude Code's listener may take either): a probe that
/// binds each and lets go, and so never reaches what listens there.
pub(crate) fn port_at(port: u16) -> Port {
    let bind = |address: std::net::IpAddr| Bind::of(std::net::TcpListener::bind((address, port)));
    Port::of(bind(std::net::Ipv4Addr::LOCALHOST.into()), bind(std::net::Ipv6Addr::LOCALHOST.into()))
}

/// A Claude sign-in's return address forwarded here from its SSH machine
/// (`forward_return`), held until `end`.
struct Forward {
    end: Option<tokio::sync::oneshot::Sender<()>>,
    task: tokio::task::JoinHandle<()>,
}

impl Forward {
    fn start(machine: RemoteMachine, port: u16, event: Value, tx: mpsc::Sender<Value>) -> Self {
        let (end, ended) = tokio::sync::oneshot::channel();
        Self { end: Some(end), task: tokio::spawn(forward_return(machine, port, event, tx, ended)) }
    }

    /// Ends it and waits until it ended: its SSH stopped and waited for, so
    /// the port is let go, and its sender of the sign-in's events dropped.
    /// One not ended within 5 s is aborted, its SSH killed as it is dropped.
    async fn end(mut self) {
        drop(self.end.take());
        if tokio::time::timeout(Duration::from_secs(5), &mut self.task).await.is_err() {
            self.task.abort();
            let _ = (&mut self.task).await;
        }
    }
}

impl Drop for Forward {
    /// Dropped without `end` (its driver dropped): aborted, its SSH killed
    /// as it is dropped.
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// Where a browser on the Core host is sent back after signing in to the
/// machine's Claude Code: `localhost:<port>` there, forwarded to the same
/// port on this host's loopback by OpenSSH (`remote::sign_in_forward`), which
/// carries it unread. Once the forward listens, its link goes on (`event`);
/// then it is held until the sign-in ends (`ended`). Its SSH is stopped and
/// waited for however this ends, so the port is let go. A port already
/// taken here, one whose state here can't be read, or a forward that does
/// not listen within 15 s or ends before the sign-in, is `noReturn`, saying
/// which.
async fn forward_return(machine: RemoteMachine, port: u16, event: Value, tx: mpsc::Sender<Value>,
    mut ended: tokio::sync::oneshot::Receiver<()>) {
    let no_return = |reason: &str| json!({"event": "noReturn", "reason": reason});
    match port_at(port) {
        Port::Free => {}
        Port::Held => {
            let _ = tx.send(no_return("claudeReturnPortTaken")).await;
            return;
        }
        Port::Unknown => {
            let _ = tx.send(no_return("claudeReturnPortUnknown")).await;
            return;
        }
    }
    let started = crate::remote::sign_in_forward(&machine, port).and_then(|mut command| Ok(command
        .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null()).kill_on_drop(true).spawn()?));
    let Ok(mut forward) = started else {
        let _ = tx.send(no_return("claudeReturnForwardFailed")).await;
        return;
    };
    let failed = tokio::select! {
        failed = held(&mut forward, port, event, &tx) => failed,
        _ = &mut ended => None,
    };
    let _ = forward.kill().await;
    if let Some(reason) = failed {
        let _ = tx.send(no_return(reason)).await;
    }
}

/// Holds a forward: its link goes on once it listens here (on 127.0.0.1 or
/// ::1, `port_at`), then it is held while it runs. Why it failed while the
/// sign-in runs, if it did: not seen listening within 15 s, or gone once
/// its link went on, which then no longer returns, as
/// `claudeReturnForwardFailed`; never seen either way within 15 s, the
/// port's state not readable here, as `claudeReturnPortUnknown`.
async fn held(forward: &mut tokio::process::Child, port: u16, event: Value, tx: &mpsc::Sender<Value>) -> Option<&'static str> {
    let until = tokio::time::Instant::now() + Duration::from_secs(15);
    let mut seen = false;
    loop {
        match port_at(port) {
            Port::Held => break,
            Port::Free => seen = true,
            Port::Unknown => {}
        }
        if !matches!(forward.try_wait(), Ok(None)) || tokio::time::Instant::now() >= until {
            return Some(if seen { "claudeReturnForwardFailed" } else { "claudeReturnPortUnknown" });
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    if tx.send(event).await.is_err() {
        return None;
    }
    let _ = forward.wait().await;
    Some("claudeReturnForwardFailed")
}

/// The CLI under a pseudo-terminal of its own, as the leader of a new
/// session: Claude Code's sign-in reads from a terminal. Its output is read
/// all along and handed over in chunks, and what is typed at its prompt is
/// written to it.
#[cfg(unix)]
mod terminal {
    use anyhow::{Context, Result};
    use std::os::unix::process::ExitStatusExt;
    use std::sync::Arc;
    use std::time::Duration;
    use tokio::sync::mpsc;

    /// The CLI, with `browser` as its BROWSER, its output and its
    /// terminal's input. Its output is drained until its terminal closes,
    /// whether or not it is still taken: a process may not finish exiting
    /// while output it wrote waits unread.
    pub(super) fn spawn(executable: &str, args: &[&str], browser: &std::path::Path) -> Result<(tokio::process::Child, mpsc::Receiver<Vec<u8>>, Arc<std::fs::File>)> {
        use rustix::pty::{grantpt, openpt, ptsname, unlockpt, OpenptFlags};
        use std::os::unix::{ffi::OsStrExt, fs::OpenOptionsExt};
        // Not inherited by other children: asked for at once where the
        // platform can (Linux), set right after elsewhere (macOS).
        #[cfg(target_os = "linux")]
        let flags = OpenptFlags::RDWR | OpenptFlags::NOCTTY | OpenptFlags::CLOEXEC;
        #[cfg(not(target_os = "linux"))]
        let flags = OpenptFlags::RDWR | OpenptFlags::NOCTTY;
        let main = openpt(flags).context("No pseudo-terminal")?;
        rustix::io::fcntl_setfd(&main, rustix::io::FdFlags::CLOEXEC)?;
        grantpt(&main)?;
        unlockpt(&main)?;
        let name = ptsname(&main, Vec::new())?;
        let side = std::fs::OpenOptions::new().read(true).write(true)
            .custom_flags(rustix::fs::OFlags::NOCTTY.bits() as i32)
            .open(std::ffi::OsStr::from_bytes(name.as_bytes()))
            .context("The pseudo-terminal could not be opened")?;
        let mut command = tokio::process::Command::new(executable);
        command.args(args)
            .env("BROWSER", browser)
            .stdin(side.try_clone()?)
            .stdout(side.try_clone()?)
            .stderr(side)
            .kill_on_drop(true);
        if std::env::var_os("TERM").is_none_or(|term| term.is_empty() || term == "dumb") {
            command.env("TERM", "xterm-256color");
        }
        // SAFETY: between fork and exec, only setsid and an ioctl on the
        // terminal already set up as its stdin.
        unsafe {
            command.pre_exec(|| {
                rustix::process::setsid().map_err(std::io::Error::from)?;
                let terminal = std::os::fd::BorrowedFd::borrow_raw(0);
                rustix::process::ioctl_tiocsctty(terminal).map_err(std::io::Error::from)
            });
        }
        let child = command.spawn().context("Could not start Claude Code")?;
        let mut output = std::fs::File::from(main);
        let input = Arc::new(output.try_clone()?);
        let (chunks, taken) = mpsc::channel(256);
        std::thread::spawn(move || {
            use std::io::Read;
            let mut buffer = [0u8; 8192];
            while let Ok(n @ 1..) = output.read(&mut buffer) {
                // Not taken (full, or its reader gone): dropped.
                let _ = chunks.try_send(buffer[..n].to_vec());
            }
        });
        Ok((child, taken, input))
    }

    /// Types `text` and Enter at the CLI's prompt.
    pub(super) async fn type_in(input: &Arc<std::fs::File>, text: String) -> Result<()> {
        let input = input.clone();
        let mut keys = text.into_bytes();
        keys.push(b'\r');
        tokio::task::spawn_blocking(move || {
            use std::io::Write;
            (&*input).write_all(&keys)
        }).await??;
        Ok(())
    }

    /// SIGTERM to its session's group, SIGKILL after 3 s. Each goes to the
    /// CLI itself too, so it ends even where its group cannot be signalled.
    /// Its terminal is drained meanwhile (spawn's reader).
    pub(super) async fn end(child: &mut tokio::process::Child, pid: Option<u32>) -> Result<std::process::ExitStatus> {
        use rustix::process::{kill_process, kill_process_group, Pid, Signal};
        let leader = pid.and_then(|pid| Pid::from_raw(pid as i32));
        let send = |signal: Signal| {
            if let Some(leader) = leader {
                let _ = kill_process_group(leader, signal);
                let _ = kill_process(leader, signal);
            }
        };
        send(Signal::TERM);
        if let Ok(status) = tokio::time::timeout(Duration::from_secs(3), child.wait()).await {
            return Ok(status?);
        }
        send(Signal::KILL);
        let _ = child.start_kill();
        Ok(child.wait().await?)
    }

    pub(super) fn code(status: &std::process::ExitStatus) -> i32 {
        status.code().unwrap_or_else(|| 128 + status.signal().unwrap_or(0))
    }
}
