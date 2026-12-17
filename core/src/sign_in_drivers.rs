//! How each CLI is asked to sign in (YN-283), for `sign_in_launch`: the
//! protocol adapters, with no state or route of their own.
//! - Claude Code: `claude auth login --claudeai`, unmodified, under a
//!   pseudo-terminal of its own; its output is read and dropped. Signed in,
//!   `claude auth status` says how (`machines::claude_sign_in`).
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
    /// Linux with no display and no BROWSER in Core's environment: nowhere
    /// for Claude Code to open its sign-in page.
    pub no_browser: bool,
}

impl ClaudeHost {
    pub(crate) fn here() -> Self {
        let unset = |name: &str| std::env::var(name).ok().is_none_or(|value| value.is_empty());
        Self {
            executable: crate::machines::find_executable("claude"),
            swapped: crate::machines::find_executable("cswap").is_some(),
            no_browser: cfg!(target_os = "linux") && ["DISPLAY", "WAYLAND_DISPLAY", "BROWSER"].iter().all(|name| unset(name)),
        }
    }
}

/// `claude auth login --claudeai` on the Core host, unmodified, under a terminal of its
/// own and Core's environment (Core's Claude runs with it); its output is
/// read and dropped.
pub(crate) async fn local_claude(host: &ClaudeHost, tx: &mpsc::Sender<Value>, mut cancelled: watch::Receiver<bool>, seconds: u64) -> Result<()> {
    let refused = match (&host.executable, host.swapped, host.no_browser) {
        (None, ..) => Some("claudeMissing"),
        (_, true, _) => Some("cswap"),
        (_, _, true) => Some("noBrowser"),
        _ => None,
    };
    let (Some(executable), None) = (host.executable.clone(), refused) else {
        tx.send(json!({"event": "ended", "reason": refused})).await?;
        return Ok(());
    };
    #[cfg(unix)]
    {
        let mut child = terminal::spawn(&executable, &["auth", "login", "--claudeai"])?;
        tx.send(json!({"event": "started"})).await?;
        let pid = child.id();
        let stopped = tokio::select! {
            status = child.wait() => { let _ = status?; None }
            _ = asked(&mut cancelled) => Some("cancelled"),
            _ = tokio::time::sleep(Duration::from_secs(seconds)) => Some("timedOut"),
        };
        let status = match stopped {
            None => child.wait().await?,
            Some(_) => terminal::end(&mut child, pid).await?,
        };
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
        let _ = (executable, &mut cancelled, seconds);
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
/// its own, given the request on its first line and `cancel` on a later one;
/// its event lines are passed on, at most LINE_BYTES each.
pub(crate) async fn over_ssh(machine: &RemoteMachine, action: &'static str, tx: &mpsc::Sender<Value>,
    mut cancelled: watch::Receiver<bool>, seconds: u64) -> Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};
    let mut request = json!({"action": action, "seconds": seconds, "root": machine.root(), "contained": machine.contained});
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
    let mut line = serde_json::to_vec(&request)?;
    line.push(b'\n');
    stdin.write_all(&line).await?;
    stdin.flush().await?;
    let mut lines = tokio::io::BufReader::new(stdout).take(64 * LINE_BYTES as u64).lines();
    // The helper ends itself at its deadline; this is in case it does not.
    let backstop = tokio::time::sleep(Duration::from_secs(seconds + 60));
    tokio::pin!(backstop);
    let mut sent = false;
    loop {
        tokio::select! {
            next = lines.next_line() => match next? {
                Some(text) if text.len() <= LINE_BYTES => {
                    if let Ok(event) = serde_json::from_str::<Value>(&text) {
                        tx.send(event).await?;
                    }
                }
                Some(_) => {}
                None => break,
            },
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
    drop(stdin);
    let _ = tokio::time::timeout(Duration::from_secs(5), child.wait()).await;
    Ok(())
}

/// The CLI under a pseudo-terminal of its own, as the leader of a new
/// session: Claude Code's sign-in reads from a terminal. Its output is read
/// and dropped; nothing of it is kept.
#[cfg(unix)]
mod terminal {
    use anyhow::{Context, Result};
    use std::os::unix::process::ExitStatusExt;
    use std::time::Duration;

    pub(super) fn spawn(executable: &str, args: &[&str]) -> Result<tokio::process::Child> {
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
        std::thread::spawn(move || {
            use std::io::Read;
            let mut dropped = [0u8; 8192];
            while matches!(output.read(&mut dropped), Ok(n) if n > 0) {}
        });
        Ok(child)
    }

    /// SIGTERM to its session's group, SIGKILL after 3 s. Each goes to the
    /// CLI itself too, so it ends even where its group cannot be signalled.
    /// The terminal is drained meanwhile (spawn's reader).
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
