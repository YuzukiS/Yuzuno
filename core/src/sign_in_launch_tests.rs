//! Sign-in launches (YN-283) against stand-ins only: a fake `claude`
//! (tests/fixtures/claude_login.sh) and a Codex app-server fixture
//! (tests/fixtures/codex_device_login.py), run by Core itself and by the
//! machine helper on this host in place of SSH. No real CLI, account or
//! network; synthetic machines, paths and values.
use super::*;
use crate::remote::RemoteMachine;
use axum::{
    body::{to_bytes, Body},
    http::Request,
};
use std::time::Duration;
use tower::ServiceExt;

const CLAUDE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/claude_login.sh");
const CODEX: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/codex_device_login.py");
const EMAIL: &str = "someone@example.invalid";

fn launch(harness: Harness) -> Launch {
    Launch {
        id: "l-1".into(), machine_id: "lab".into(), harness, phase: Phase::Starting,
        started_at: "s".into(), deadline: "d".into(), ended_at: None, device: None, reason: None,
        message: None, exit_code: None, unverified_host: None, account: None, checked: None,
    }
}

fn applied(harness: Harness, events: &[Value]) -> Launch {
    let mut launch = launch(harness);
    for event in events {
        apply(&mut launch, event);
    }
    launch
}

fn summary(launch: &Launch) -> (Phase, Option<&str>) {
    (launch.phase, launch.reason.as_deref())
}

/// What the CLI's events come to for the user: a Claude sign-in by its exit
/// and then its own status, a Codex one by its device code, completion and
/// account. An API key is said as such, never as a subscription; no email
/// or organization is kept; an ended launch takes nothing later.
#[test]
fn a_launchs_events_read_as_what_the_user_is_told() {
    let started = json!({"event": "started"});
    let signed_in = applied(Harness::Claude, &[started.clone(), json!({"event": "exited", "code": 0}),
        json!({"event": "status", "claudeLoggedIn": true, "claudeAuthMethod": "claude.ai",
            "claudeApiProvider": "firstParty", "email": EMAIL})]);
    assert_eq!(summary(&signed_in), (Phase::SignedIn, None));
    assert_eq!(signed_in.account, Some(Account { signed_in: true, method: Some("claude.ai".into()),
        provider: Some("firstParty".into()), plan: None }));
    assert!(!serde_json::to_string(&signed_in).unwrap().contains(EMAIL));
    let key = applied(Harness::Claude, &[started.clone(), json!({"event": "exited", "code": 0}),
        json!({"event": "status", "claudeLoggedIn": true, "claudeAuthMethod": "api_key"})]);
    assert_eq!(key.account.as_ref().and_then(|a| a.method.as_deref()), Some("api_key"));
    let out = applied(Harness::Claude, &[started.clone(), json!({"event": "exited", "code": 0}),
        json!({"event": "status", "claudeLoggedIn": false})]);
    assert_eq!(summary(&out), (Phase::Failed, Some("stillSignedOut")));
    let failed = applied(Harness::Claude, &[started.clone(), json!({"event": "exited", "code": 1})]);
    assert_eq!((summary(&failed), failed.exit_code), ((Phase::Failed, Some("exit")), Some(1)));
    for (stopped, phase) in [("cancelled", Phase::Cancelled), ("timedOut", Phase::TimedOut)] {
        let ended = applied(Harness::Claude, &[started.clone(), json!({"event": "exited", "code": 143, "stopped": stopped})]);
        assert_eq!((ended.phase, ended.exit_code), (phase, Some(143)), "{stopped}");
    }
    for reason in ["claudeMissing", "noBrowser", "cswap"] {
        assert_eq!(summary(&applied(Harness::Claude, &[json!({"event": "ended", "reason": reason})])), (Phase::Failed, Some(reason)));
    }

    let device = json!({"event": "device", "verificationUrl": "https://auth.openai.com/codex/device", "userCode": "ABCD-1234"});
    let waiting = applied(Harness::Codex, &[device.clone()]);
    assert_eq!((waiting.phase, waiting.device.clone()), (Phase::Waiting, Some(Device {
        verification_url: OFFICIAL_DEVICE_PAGE.into(), user_code: "ABCD-1234".into() })));
    let plus = applied(Harness::Codex, &[device.clone(), json!({"event": "completed", "success": true}),
        json!({"event": "account", "accountType": "chatgpt", "planType": "plus", "email": EMAIL})]);
    assert_eq!((plus.phase, plus.account.clone()), (Phase::SignedIn, Some(Account { signed_in: true,
        method: Some("chatgpt".into()), provider: None, plan: Some("plus".into()) })));
    assert!(!serde_json::to_string(&plus).unwrap().contains(EMAIL));
    let api = applied(Harness::Codex, &[device.clone(), json!({"event": "completed", "success": true}),
        json!({"event": "account", "accountType": "apiKey", "planType": "plus"})]);
    assert_eq!(api.account.as_ref().map(|a| (a.method.as_deref(), a.plan.as_deref())), Some((Some("apiKey"), None)),
        "an API key has no plan to report");
    let off = applied(Harness::Codex, &[json!({"event": "startFailed",
        "message": "device code login is not enabled for this Codex server. Use the browser login or verify the server URL."})]);
    assert_eq!(summary(&off), (Phase::Disabled, Some("disabled")));
    assert!(off.message.as_deref().unwrap().starts_with("device code login is not enabled"));
    let chatgpt_off = applied(Harness::Codex, &[json!({"event": "startFailed", "message": "ChatGPT login is disabled. Use API key login instead."})]);
    assert_eq!(summary(&chatgpt_off), (Phase::Disabled, Some("disabled")));
    for (error, expected) in [("Device authorization expired; start sign-in again", (Phase::Expired, Some("expired"))),
        ("This device code has expired.", (Phase::Expired, Some("expired"))),
        ("Device authorization was denied; start sign-in again", (Phase::Failed, Some("denied"))),
        ("device auth timed out after 15 minutes", (Phase::TimedOut, Some("codexTimedOut"))),
        ("network unreachable", (Phase::Failed, Some("codexFailed")))] {
        let ended = applied(Harness::Codex, &[device.clone(), json!({"event": "completed", "success": false, "error": error})]);
        assert_eq!(summary(&ended), expected, "{error}");
    }
    let long = "x".repeat(2000) + "\u{1b}[31m";
    let bounded = applied(Harness::Codex, &[json!({"event": "startFailed", "message": long})]);
    assert!(bounded.message.as_deref().unwrap().chars().count() <= 300 && !bounded.message.unwrap().contains('\u{1b}'));
    let elsewhere = applied(Harness::Codex, &[json!({"event": "device", "verificationUrl": "https://auth.example.test/codex/device", "userCode": "ABCD-1234"})]);
    assert_eq!((summary(&elsewhere), elsewhere.device.clone(), elsewhere.unverified_host.as_deref()),
        ((Phase::Failed, Some("codexUnverifiedPage")), None, Some("auth.example.test")));
    let no_code = applied(Harness::Codex, &[json!({"event": "device", "verificationUrl": OFFICIAL_DEVICE_PAGE})]);
    assert_eq!((summary(&no_code), no_code.device.clone()), ((Phase::Failed, Some("codexUnreadable")), None));
    let cancelled = applied(Harness::Codex, &[device.clone(), json!({"event": "ended", "reason": "cancelled", "cancel": "canceled"}),
        json!({"event": "account", "accountType": "chatgpt"})]);
    assert_eq!(summary(&cancelled), (Phase::Cancelled, Some("cancelled")), "an ended launch takes nothing later");
}

/// Only OpenAI's own device page is shown, and then as
/// `OFFICIAL_DEVICE_PAGE` itself, never the text given; with a short code.
/// Any other page is named by its host, if it has one; no page or an odd
/// code is unreadable.
#[test]
fn only_openais_own_device_page_is_shown() {
    let code = json!("ABCD-1234");
    let official = Device { verification_url: OFFICIAL_DEVICE_PAGE.into(), user_code: "ABCD-1234".into() };
    for given in ["https://auth.openai.com/codex/device", "HTTPS://Auth.OpenAI.com/codex/device", "https://auth.openai.com:443/codex/device"] {
        assert_eq!(device_of(&json!(given), &code), Ok(official.clone()), "{given}");
    }
    for (given, host) in [
        ("http://auth.openai.com/codex/device", Some("auth.openai.com")),
        ("https://auth.openai.com.example.test/codex/device", Some("auth.openai.com.example.test")),
        ("https://auth.openai.com@example.test/codex/device", Some("example.test")),
        ("https://someone@auth.openai.com/codex/device", Some("auth.openai.com")),
        ("https://auth.openai.com:8443/codex/device", Some("auth.openai.com")),
        ("https://auth.openai.com/codex/device/", Some("auth.openai.com")),
        ("https://auth.openai.com/codex/device?next=https://example.test", Some("auth.openai.com")),
        ("https://auth.openai.com/codex/device#example", Some("auth.openai.com")),
        ("https://auth.openai.com/codex/x/../../device", Some("auth.openai.com")),
        ("https://auth.example.test/codex/device", Some("auth.example.test")),
        ("https://192.0.2.7/codex/device", Some("192.0.2.7")),
        ("javascript:alert(1)", None),
        ("auth.openai.com/codex/device", None),
    ] {
        assert_eq!(device_of(&json!(given), &code), Err(NotShown::Unverified(host.map(str::to_owned))), "{given}");
    }
    for (url, code) in [(json!(null), json!("ABCD-1234")), (json!(42), json!("ABCD-1234")), (json!(OFFICIAL_DEVICE_PAGE), json!(null)),
        (json!(OFFICIAL_DEVICE_PAGE), json!("AB")), (json!(OFFICIAL_DEVICE_PAGE), json!("ABCD 1234")), (json!(OFFICIAL_DEVICE_PAGE), json!("<b>x</b>"))] {
        assert_eq!(device_of(&url, &code), Err(NotShown::Unreadable), "{url} {code}");
    }
}

/// A temporary folder with one CLI stand-in linked in as `name`, and its mode.
#[cfg(unix)]
fn stand_in(fixture: &str, name: &str, mode: &str) -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("bin");
    std::fs::create_dir_all(dir.path().join("home")).unwrap();
    std::fs::create_dir(&bin).unwrap();
    std::os::unix::fs::symlink(fixture, bin.join(name)).unwrap();
    std::fs::write(bin.join("mode"), mode).unwrap();
    (dir, bin)
}

#[cfg(unix)]
fn noted(bin: &std::path::Path, file: &str) -> String {
    std::fs::read_to_string(bin.join(file)).unwrap_or_default()
}

/// Waits until a CLI stand-in has written the file it notes, up to 10 s.
#[cfg(unix)]
async fn until_noted(file: &std::path::Path) {
    let clock = std::time::Instant::now();
    while !file.exists() {
        assert!(clock.elapsed() < Duration::from_secs(10), "{} was not written", file.display());
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// Runs a local driver to its end. With `cancel`, it is cancelled once it
/// started and the stand-in has written that file (it then waits, its
/// SIGTERM handler set).
#[cfg(unix)]
async fn drive<F, Fut>(cancel: Option<std::path::PathBuf>, run: F) -> Vec<Value>
where
    F: FnOnce(mpsc::Sender<Value>, watch::Receiver<bool>) -> Fut,
    Fut: std::future::Future<Output = Result<()>> + Send + 'static,
{
    let (tx, mut rx) = mpsc::channel(32);
    let (asked, cancelled) = watch::channel(false);
    let task = tokio::spawn(run(tx, cancelled));
    let mut events = Vec::new();
    while let Some(event) = tokio::time::timeout(Duration::from_secs(20), rx.recv()).await.expect("the driver went quiet") {
        if let Some(ready) = cancel.as_deref().filter(|_| matches!(event["event"].as_str(), Some("started" | "device"))) {
            until_noted(ready).await;
            asked.send(true).unwrap();
        }
        events.push(event);
    }
    task.await.unwrap().unwrap();
    events
}

fn kinds(events: &[Value]) -> Vec<&str> {
    events.iter().map(|event| event["event"].as_str().unwrap_or_default()).collect()
}

/// On the Core host, Claude Code's sign-in runs under a terminal of its own:
/// signed in, it is asked its status (whose email is not passed on); a
/// failed sign-in says its exit; a cancel or Yuzuno's own time limit ends it
/// with SIGTERM. Missing, claude-swap and no browser start nothing.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn the_core_hosts_claude_sign_in_runs_under_a_terminal_and_ends_as_asked() {
    let host = |bin: &std::path::Path| ClaudeHost { executable: Some(bin.join("claude").to_string_lossy().into_owned()), swapped: false, no_browser: false };
    let (_dir, bin) = stand_in(CLAUDE, "claude", "ok");
    let at = host(&bin);
    let events = drive(None, move |tx, cancelled| async move { local_claude(&at, &tx, cancelled, 20).await }).await;
    assert_eq!(kinds(&events), ["started", "exited", "status"], "{events:?}");
    assert_eq!((events[1]["code"].clone(), events[2]["claudeLoggedIn"].clone(), events[2]["claudeAuthMethod"].clone()),
        (json!(0), json!(true), json!("claude.ai")));
    assert!(!serde_json::to_string(&events).unwrap().contains(EMAIL));
    assert_eq!(noted(&bin, "terminal").trim(), "tty");

    let (_dir, bin) = stand_in(CLAUDE, "claude", "fail");
    let at = host(&bin);
    let events = drive(None, move |tx, cancelled| async move { local_claude(&at, &tx, cancelled, 20).await }).await;
    assert_eq!((kinds(&events), events[1]["code"].clone()), (vec!["started", "exited"], json!(1)));

    let (_dir, bin) = stand_in(CLAUDE, "claude", "wait");
    let at = host(&bin);
    let waiting = bin.join("waiting");
    let events = drive(Some(waiting), move |tx, cancelled| async move { local_claude(&at, &tx, cancelled, 20).await }).await;
    assert_eq!(events[1], json!({"event": "exited", "code": 143, "stopped": "cancelled"}));
    assert_eq!(noted(&bin, "stopped").trim(), "term");

    let (_dir, bin) = stand_in(CLAUDE, "claude", "wait");
    let at = host(&bin);
    let clock = std::time::Instant::now();
    let events = drive(None, move |tx, cancelled| async move { local_claude(&at, &tx, cancelled, 1).await }).await;
    assert_eq!(events[1], json!({"event": "exited", "code": 143, "stopped": "timedOut"}));
    assert!(clock.elapsed() < Duration::from_secs(10));

    for (host, reason) in [(ClaudeHost { executable: None, swapped: false, no_browser: false }, "claudeMissing"),
        (ClaudeHost { executable: Some("/nonexistent/claude".into()), swapped: true, no_browser: false }, "cswap"),
        (ClaudeHost { executable: Some("/nonexistent/claude".into()), swapped: false, no_browser: true }, "noBrowser")] {
        let events = drive(None, move |tx, cancelled| async move { local_claude(&host, &tx, cancelled, 20).await }).await;
        assert_eq!(events, [json!({"event": "ended", "reason": reason})]);
    }
}

/// On the Core host, Codex is asked for a ChatGPT device sign-in only, and
/// its own requests are refused; completed, its account is read (an API
/// key as such). Turned off, expired, denied, cancelled and timed out each
/// end as they are, a cancel and a time limit cancelling Codex's sign-in.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn the_core_hosts_codex_device_sign_in_asks_for_nothing_else_and_ends_as_asked() {
    let run = |bin: &std::path::Path, cancel: bool, seconds: u64| {
        let program = bin.join("codex").to_string_lossy().into_owned();
        drive(cancel.then(|| bin.join("calls")), move |tx, cancelled| async move { local_codex(&program, &tx, cancelled, seconds).await })
    };
    let (_dir, bin) = stand_in(CODEX, "codex", "success");
    let events = run(&bin, false, 20).await;
    assert_eq!(kinds(&events), ["device", "completed", "account"], "{events:?}");
    assert_eq!((events[0]["userCode"].clone(), events[2]["accountType"].clone(), events[2]["planType"].clone()),
        (json!("ABCD-1234"), json!("chatgpt"), json!("plus")));
    assert!(!serde_json::to_string(&events).unwrap().contains(EMAIL));
    let calls = noted(&bin, "calls");
    assert!(calls.contains("account/login/start chatgptDeviceCode\n") && calls.contains("answer \"sign-in only\"\n"), "{calls}");
    assert!(!calls.contains("apiKey") && !calls.contains("chatgptAuthTokens"), "{calls}");

    let (_dir, bin) = stand_in(CODEX, "codex", "apikey");
    let events = run(&bin, false, 20).await;
    assert_eq!(events[2]["accountType"], "apiKey");

    let (_dir, bin) = stand_in(CODEX, "codex", "disabled");
    let events = run(&bin, false, 20).await;
    assert_eq!(kinds(&events), ["startFailed"]);
    assert!(events[0]["message"].as_str().unwrap().contains("not enabled"));

    for (mode, error) in [("expired", "expired"), ("denied", "denied")] {
        let (_dir, bin) = stand_in(CODEX, "codex", mode);
        let events = run(&bin, false, 20).await;
        assert_eq!((kinds(&events), events[1]["success"].clone()), (vec!["device", "completed"], json!(false)));
        assert!(events[1]["error"].as_str().unwrap().contains(error));
    }

    let (_dir, bin) = stand_in(CODEX, "codex", "wait");
    let events = run(&bin, true, 20).await;
    assert_eq!(events[1], json!({"event": "ended", "reason": "cancelled", "cancel": "canceled"}));
    assert!(noted(&bin, "calls").contains("account/login/cancel login-1\n"));

    let (_dir, bin) = stand_in(CODEX, "codex", "wait");
    let events = run(&bin, false, 1).await;
    assert_eq!(events[1], json!({"event": "ended", "reason": "timedOut", "cancel": "canceled"}));
    assert!(noted(&bin, "calls").contains("account/login/cancel login-1\n"));

    let events = drive(None, |tx, cancelled| async move { local_codex("/nonexistent/codex", &tx, cancelled, 20).await }).await;
    assert_eq!(events, [json!({"event": "ended", "reason": "codexMissing"})]);
}

fn lab(codex: &str) -> (tempfile::TempDir, Arc<Workspace>) {
    let tmp = tempfile::tempdir().unwrap();
    let cwd = tmp.path().join("work");
    std::fs::create_dir(&cwd).unwrap();
    let ws = Workspace::new(tmp.path().join("data"), cwd.to_string_lossy().into_owned(), codex.into()).unwrap();
    (tmp, ws)
}

/// An SSH machine whose sign-in helper runs here (remote::SIGN_IN_HOSTS),
/// with `bin` first on its PATH and its own home; its checks answer as
/// unreachable at once.
#[cfg(unix)]
fn machine(ws: &Workspace, id: &str, bin: &std::path::Path, display: bool, contained: bool) {
    ws.store.add_machine(&RemoteMachine { id: id.into(), name: format!("Lab {id}"), target: "tester@192.0.2.10".into(),
        codex: bin.join("codex").to_string_lossy().into_owned(), contained, ..Default::default() }).unwrap();
    let home = bin.parent().unwrap().join("home");
    let mut env = vec![("HOME".to_owned(), home.to_string_lossy().into_owned()),
        ("PATH".to_owned(), format!("{}:/usr/bin:/bin", bin.display()))];
    if display {
        env.push(("DISPLAY".to_owned(), ":99".to_owned()));
    }
    crate::remote::SIGN_IN_HOSTS.lock().unwrap().push((id.to_owned(), env));
    crate::remote::STAND_INS.lock().unwrap().push((id.to_owned(), crate::remote::StandIn {
        answer: Arc::new(|_| Err(anyhow::anyhow!("a test machine that answers no check"))), program: String::new() }));
}

/// Waits for `machine`'s launch of `harness` to reach `phase`.
async fn reach(ws: &Workspace, machine: &str, harness: Harness, key: Option<&str>, phase: Phase) -> Launch {
    let clock = std::time::Instant::now();
    loop {
        let launch = ws.sign_in_launches(machine, key).into_iter().find(|launch| launch.harness == harness);
        match launch {
            Some(launch) if launch.phase == phase && (!phase.ended() || launch.ended_at.is_some()) => return launch,
            other => assert!(clock.elapsed() < Duration::from_secs(20), "{machine} never reached {phase:?}: {other:?}"),
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Over SSH, the machine's helper runs each sign-in with that machine's own
/// CLI and home: two machines' launches don't see or end each other, only
/// the key that started one shows its device code, a second start is
/// refused while one runs, a cancel reaches that machine's Codex, and a
/// sign-in that completes checks the machine again. Contained machines run
/// no Codex, so none is signed in there.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn machines_sign_ins_run_on_their_own_cli_and_stay_apart() {
    let (_tmp, ws) = lab("/nonexistent/codex");
    let (_a, bin_a) = stand_in(CODEX, "codex", "wait");
    let (_b, bin_b) = stand_in(CODEX, "codex", "wait");
    machine(&ws, "sign-in-a", &bin_a, true, false);
    machine(&ws, "sign-in-b", &bin_b, true, false);
    let (first, key_a) = ws.sign_in_start("sign-in-a", Harness::Codex).await.unwrap();
    let (_, key_b) = ws.sign_in_start("sign-in-b", Harness::Codex).await.unwrap();
    assert_ne!(key_a, key_b);
    let waiting = reach(&ws, "sign-in-a", Harness::Codex, Some(&key_a), Phase::Waiting).await;
    assert_eq!(waiting.device.map(|d| (d.verification_url, d.user_code)), Some((OFFICIAL_DEVICE_PAGE.into(), "ABCD-1234".into())));
    reach(&ws, "sign-in-b", Harness::Codex, Some(&key_b), Phase::Waiting).await;
    assert!(ws.sign_in_launches("sign-in-a", None)[0].device.is_none(), "no key, no code");
    assert!(ws.sign_in_launches("sign-in-b", Some(&key_a))[0].device.is_none(), "another launch's key, no code");
    let again = ws.sign_in_start("sign-in-a", Harness::Codex).await.unwrap_err();
    assert_eq!(again.downcast_ref::<Running>().map(|running| running.0.id.clone()), Some(first.id.clone()));

    ws.sign_in_cancel("sign-in-a", &first.id).unwrap();
    let cancelled = reach(&ws, "sign-in-a", Harness::Codex, Some(&key_a), Phase::Cancelled).await;
    assert!(cancelled.device.is_none(), "an ended launch shows no code");
    assert!(noted(&bin_a, "calls").contains("account/login/cancel login-1\n"));
    assert!(!noted(&bin_b, "calls").contains("account/login/cancel"), "the other machine's sign-in goes on");
    assert_eq!(reach(&ws, "sign-in-b", Harness::Codex, Some(&key_b), Phase::Waiting).await.phase, Phase::Waiting);
    let other = ws.sign_in_launches("sign-in-b", None)[0].id.clone();
    assert!(ws.sign_in_cancel("sign-in-a", &other).is_err(), "a launch is cancelled on its own machine only");
    ws.sign_in_cancel("sign-in-b", &other).unwrap();
    reach(&ws, "sign-in-b", Harness::Codex, None, Phase::Cancelled).await;

    std::fs::write(bin_a.join("mode"), "success").unwrap();
    let (_, key) = ws.sign_in_start("sign-in-a", Harness::Codex).await.unwrap();
    let done = reach(&ws, "sign-in-a", Harness::Codex, Some(&key), Phase::SignedIn).await;
    assert_eq!(done.account.as_ref().map(|a| (a.method.as_deref(), a.plan.as_deref())), Some((Some("chatgpt"), Some("plus"))));
    let checked = async { loop {
        match ws.sign_in_launches("sign-in-a", None)[0].checked { Some(checked) => break checked, None => tokio::time::sleep(Duration::from_millis(50)).await }
    } };
    assert!(tokio::time::timeout(Duration::from_secs(20), checked).await.unwrap(), "the machine was checked again");
    assert!(!serde_json::to_string(&ws.sign_in_launches("sign-in-a", Some(&key))).unwrap().contains(EMAIL));

    let (_c, bin_c) = stand_in(CODEX, "codex", "success");
    machine(&ws, "sign-in-boxed", &bin_c, true, true);
    let refused = ws.sign_in_start("sign-in-boxed", Harness::Codex).await.unwrap_err();
    assert!(refused.to_string().contains("contained"), "{refused}");
    assert!(noted(&bin_c, "calls").is_empty());
    assert!(ws.sign_in_start("sign-in-unknown", Harness::Codex).await.is_err());
}

/// A Codex that gives a page other than OpenAI's, on the Core host and over
/// SSH alike: Core shows neither that page nor its code, says whose host it
/// was, and the sign-in is cancelled in Codex at once, not left to run.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_device_page_not_openais_is_not_shown_and_its_sign_in_is_cancelled() {
    let elsewhere = |bin: &std::path::Path| std::fs::write(bin.join("page"), "https://auth.example.test/codex/device").unwrap();
    let (_host, local_bin) = stand_in(CODEX, "codex", "wait");
    elsewhere(&local_bin);
    let (_tmp, ws) = lab(&local_bin.join("codex").to_string_lossy());
    let (_ssh, ssh_bin) = stand_in(CODEX, "codex", "wait");
    elsewhere(&ssh_bin);
    machine(&ws, "sign-in-elsewhere", &ssh_bin, true, false);
    for (machine, bin) in [("local", &local_bin), ("sign-in-elsewhere", &ssh_bin)] {
        let clock = std::time::Instant::now();
        let (_, key) = ws.sign_in_start(machine, Harness::Codex).await.unwrap();
        let refused = reach(&ws, machine, Harness::Codex, Some(&key), Phase::Failed).await;
        assert_eq!((refused.reason.as_deref(), refused.unverified_host.as_deref(), refused.device.as_ref()),
            (Some("codexUnverifiedPage"), Some("auth.example.test"), None), "{machine}");
        let shown = serde_json::to_string(&ws.sign_in_launches(machine, Some(&key))).unwrap();
        assert!(!shown.contains("ABCD-1234") && !shown.contains("/codex/device"), "{machine}: {shown}");
        assert!(noted(bin, "calls").contains("account/login/cancel login-1\n"), "{machine}: {}", noted(bin, "calls"));
        assert!(clock.elapsed() < Duration::from_secs(15), "{machine}: cancelled at once, not at its time limit");
    }
}

/// Over SSH, Claude Code's sign-in runs under the helper's terminal, in the
/// machine's own session environment: signed in, then its status; a cancel
/// ends it with SIGTERM; a Linux session with no display and no BROWSER
/// starts nothing, as no browser could open there.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_machines_claude_sign_in_runs_under_the_helpers_terminal() {
    let (_tmp, ws) = lab("/nonexistent/codex");
    let (_a, bin) = stand_in(CLAUDE, "claude", "ok");
    machine(&ws, "sign-in-claude", &bin, true, false);
    let (_, key) = ws.sign_in_start("sign-in-claude", Harness::Claude).await.unwrap();
    let done = reach(&ws, "sign-in-claude", Harness::Claude, Some(&key), Phase::SignedIn).await;
    assert_eq!(done.account.as_ref().and_then(|a| a.method.as_deref()), Some("claude.ai"));
    assert_eq!(noted(&bin, "terminal").trim(), "tty");

    std::fs::write(bin.join("mode"), "wait").unwrap();
    let (running, key) = ws.sign_in_start("sign-in-claude", Harness::Claude).await.unwrap();
    reach(&ws, "sign-in-claude", Harness::Claude, Some(&key), Phase::Waiting).await;
    until_noted(&bin.join("waiting")).await;
    ws.sign_in_cancel("sign-in-claude", &running.id).unwrap();
    // Not reach(): a sign-in that doesn't end says whether its CLI was sent SIGTERM.
    let clock = std::time::Instant::now();
    let cancelled = loop {
        let launch = ws.sign_in_launches("sign-in-claude", Some(&key)).into_iter().find(|launch| launch.harness == Harness::Claude);
        match launch {
            Some(launch) if launch.phase == Phase::Cancelled && launch.ended_at.is_some() => break launch,
            other => assert!(clock.elapsed() < Duration::from_secs(20),
                "never cancelled: {other:?}; the stand-in noted stopped={:?}", noted(&bin, "stopped")),
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert_eq!(cancelled.exit_code, Some(143));
    assert_eq!(noted(&bin, "stopped").trim(), "term");

    let (_b, headless) = stand_in(CLAUDE, "claude", "ok");
    machine(&ws, "sign-in-headless", &headless, false, false);
    let (_, key) = ws.sign_in_start("sign-in-headless", Harness::Claude).await.unwrap();
    if cfg!(target_os = "linux") {
        let refused = reach(&ws, "sign-in-headless", Harness::Claude, Some(&key), Phase::Failed).await;
        assert_eq!(refused.reason.as_deref(), Some("noBrowser"));
        assert!(noted(&headless, "terminal").is_empty(), "the CLI was not started");
    } else {
        reach(&ws, "sign-in-headless", Harness::Claude, Some(&key), Phase::SignedIn).await;
    }

    // The helper's own deadline, given a short one here.
    let machine = ws.stored(|store| store.machine("sign-in-claude")).await.unwrap();
    let events = drive(None, move |tx, cancelled| async move { over_ssh(&machine, "claude_login", &tx, cancelled, 1).await }).await;
    assert_eq!(events[1], json!({"event": "exited", "code": 143, "stopped": "timedOut"}));
}

async fn call(app: &axum::Router, method: &str, uri: &str, body: Option<Value>, extra: &[(&str, &str)]) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri).header("host", "127.0.0.1:4317").header("content-type", "application/json");
    for (name, value) in extra {
        builder = builder.header(*name, *value);
    }
    let response = app.clone().oneshot(builder.body(body.map_or_else(Body::empty, |b| Body::from(b.to_string()))).unwrap()).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

/// Through Core's routes: the user's page starts, reads and cancels a
/// sign-in; no Agent credential and no request without the page's header
/// does; the device code is in no answer but those for the key that
/// started it; a second start while one runs is a conflict naming it.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn only_the_users_page_starts_reads_and_cancels_a_sign_in() {
    let (_dir, bin) = stand_in(CODEX, "codex", "wait");
    let (_tmp, ws) = lab(&bin.join("codex").to_string_lossy());
    let app = crate::server::router(ws.clone(), ws.data_dir.join("assets"));
    let page = ("x-yuzuno-client", "desktop");
    let start = json!({"harness": "codex"});
    let (status, _) = call(&app, "POST", "/api/machines/local/sign-in", Some(start.clone()), &[page, ("authorization", "Bearer agent-token")]).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = call(&app, "GET", "/api/machines/local/sign-in", None, &[("authorization", "Bearer agent-token")]).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = call(&app, "POST", "/api/machines/local/sign-in", Some(start.clone()), &[]).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a write needs the page's header");
    let (status, _) = call(&app, "POST", "/api/machines/local/sign-in", Some(json!({"harness": "codex", "apiKey": "sk-x"})), &[page]).await;
    assert!(status.is_client_error(), "nothing but the CLI is taken");
    assert!(noted(&bin, "calls").is_empty());

    let (status, started) = call(&app, "POST", "/api/machines/local/sign-in", Some(start.clone()), &[page]).await;
    assert_eq!(status, StatusCode::OK, "{started}");
    let key = started["key"].as_str().unwrap().to_owned();
    let id = started["launch"]["id"].as_str().unwrap().to_owned();
    reach(&ws, "local", Harness::Codex, Some(&key), Phase::Waiting).await;
    let (_, mine) = call(&app, "GET", "/api/machines/local/sign-in", None, &[(KEY_HEADER, &key)]).await;
    assert_eq!(mine["launches"][0]["device"]["userCode"], "ABCD-1234");
    let (_, theirs) = call(&app, "GET", "/api/machines/local/sign-in", None, &[]).await;
    assert_eq!((theirs["launches"][0]["phase"].clone(), theirs["launches"][0].get("device")), (json!("waiting"), None));
    let (status, again) = call(&app, "POST", "/api/machines/local/sign-in", Some(start.clone()), &[page]).await;
    assert_eq!((status, again["code"].clone(), again["launch"]["id"].clone()), (StatusCode::CONFLICT, json!("sign_in_running"), json!(id)));
    assert!(again["launch"].get("device").is_none());
    let (status, _) = call(&app, "DELETE", &format!("/api/machines/local/sign-in/{id}"), None, &[page, ("authorization", "Bearer agent-token")]).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = call(&app, "DELETE", &format!("/api/machines/local/sign-in/{id}"), None, &[page]).await;
    assert_eq!(status, StatusCode::OK);
    reach(&ws, "local", Harness::Codex, None, Phase::Cancelled).await;
    assert!(noted(&bin, "calls").contains("account/login/cancel login-1\n"));
}
