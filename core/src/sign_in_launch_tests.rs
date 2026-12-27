//! Sign-in launches (YN-283) against stand-ins only: a fake `claude`
//! (tests/fixtures/claude_login.sh) and a Codex app-server fixture
//! (tests/fixtures/codex_device_login.py), run by Core itself and by the
//! machine helper on this host in place of SSH. No real CLI, account or
//! network; synthetic machines, paths, links and codes.
use super::*;
use crate::remote::RemoteMachine;
use crate::sign_in_drivers::ClaudeScreen;
use axum::{
    body::{to_bytes, Body},
    http::Request,
};
use std::time::Duration;
use tower::ServiceExt;

const CLAUDE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/claude_login.sh");
const CODEX: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/codex_device_login.py");
const EMAIL: &str = "someone@example.invalid";
/// The link the Claude stand-in prints, and codes in the form Anthropic's
/// page shows them.
const LINK: &str = "https://claude.ai/oauth/authorize?z-SyntheticChallenge0123456789abcdefghijklmnopq";
const GOOD: &str = "SyntheticCode0123#SyntheticState4567";
const BAD: &str = "OtherCode0123#OtherState4567";

fn launch(harness: Harness) -> Launch {
    Launch {
        id: "l-1".into(), machine_id: "lab".into(), harness, phase: Phase::Starting,
        started_at: "s".into(), deadline: "d".into(), ended_at: None, device: None, authorize: None, return_page: None,
        reach: None, reached: false, takes_code: false, reason: None, message: None, exit_code: None, unverified_host: None, account: None, checked: None,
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
    for reason in ["claudeMissing", "cswap"] {
        assert_eq!(summary(&applied(Harness::Claude, &[json!({"event": "ended", "reason": reason})])), (Phase::Failed, Some(reason)));
    }
    // Where a code is taken (tests only), the link Claude Code prints for
    // it is taken in and checked.
    let coded = |events: &[Value]| {
        let mut launch = launch(Harness::Claude);
        launch.takes_code = true;
        for event in events {
            apply(&mut launch, event);
        }
        launch
    };
    let asked = json!({"event": "authorize", "url": LINK});
    let shown = coded(&[started.clone(), asked.clone()]);
    assert_eq!((summary(&shown), shown.authorize.clone()), ((Phase::Waiting, None), Some(Authorize { url: LINK.into() })));
    let again = coded(&[started.clone(), asked.clone(), json!({"event": "codeIncomplete"})]);
    assert_eq!(summary(&again), (Phase::Waiting, Some("claudeCodeIncomplete")), "asked again, it waits again");
    // After a code (sign_in_code leaves the launch verifying), or while it waits: a browser that came back.
    let failed = |verifying: bool, then: &[Value]| {
        let mut launch = coded(&[started.clone(), asked.clone()]);
        if verifying {
            launch.phase = Phase::Verifying;
        }
        for event in then {
            apply(&mut launch, event);
        }
        launch
    };
    let refused = failed(true, &[json!({"event": "loginFailed", "message": "Invalid authorization code …"}), json!({"event": "exited", "code": 1})]);
    assert_eq!((summary(&refused), refused.message.as_deref()), ((Phase::Failed, Some("claudeLoginFailed")), Some("Invalid authorization code …")));
    let expired = failed(true, &[json!({"event": "loginFailed", "message": "Authorization code … has expired"})]);
    assert_eq!(summary(&expired), (Phase::Expired, Some("claudeCodeExpired")));
    let silent = failed(true, &[json!({"event": "loginFailed", "message": ""})]);
    assert_eq!((summary(&silent), silent.message.as_deref()), ((Phase::Failed, Some("claudeLoginFailed")), None));
    let returned = failed(false, &[json!({"event": "loginFailed", "message": " Invalid state parameter"}), json!({"event": "exited", "code": 1})]);
    assert_eq!((summary(&returned), returned.message.as_deref()), ((Phase::Failed, Some("claudeReturnFailed")), Some("Invalid state parameter")));
    let foreign = json!("https://claude.example.test/oauth/authorize?z-SyntheticChallenge0123456789");
    let elsewhere = coded(&[started.clone(), json!({"event": "authorize", "url": foreign})]);
    assert_eq!((summary(&elsewhere), elsewhere.authorize.clone(), elsewhere.unverified_host.as_deref()),
        ((Phase::Failed, Some("claudeUnverifiedPage")), None, Some("claude.example.test")));
    let unread = coded(&[started.clone(), json!({"event": "authorize", "url": null})]);
    assert_eq!(summary(&unread), (Phase::Failed, Some("claudeUnreadable")));
    // As built for users (no code taken), that link is taken in nowhere:
    // Anthropic's, another host's or unreadable, it is not kept or checked
    // and ends nothing; the launch waits for the link that returns by itself.
    for url in [json!(LINK), foreign.clone(), json!(null), json!("not a link")] {
        let ignored = applied(Harness::Claude, &[started.clone(), json!({"event": "authorize", "url": url})]);
        assert_eq!((summary(&ignored), ignored.authorize.clone(), ignored.unverified_host.clone()), ((Phase::Waiting, None), None, None), "{url}");
        let back = applied(Harness::Claude, &[started.clone(), json!({"event": "returnPage", "url": returning(43123)}),
            json!({"event": "authorize", "url": url}), json!({"event": "exited", "code": 0}), json!({"event": "status", "claudeLoggedIn": true})]);
        assert_eq!((summary(&back), back.authorize.clone()), ((Phase::SignedIn, None), None), "{url}: after the return link");
    }
    assert_eq!(summary(&applied(Harness::Claude, &[started.clone(), json!({"event": "codeIncomplete"})])), (Phase::Waiting, None),
        "no link shown, no code asked for");
    // A contained machine's folders that can't be used: the helper's words
    // for which and why are kept; no other end keeps words given with it.
    let refused = applied(Harness::Claude, &[json!({"event": "ended", "reason": "foldersRefused",
        "message": "/home/u/.yuzuno/xdg 必须是当前用户独占的目录，且不能是符号链接\u{1b}[0m"})]);
    assert_eq!((summary(&refused), refused.message.as_deref()),
        ((Phase::Failed, Some("foldersRefused")), Some("/home/u/.yuzuno/xdg 必须是当前用户独占的目录，且不能是符号链接[0m")));
    let other = applied(Harness::Claude, &[json!({"event": "ended", "reason": "claudeMissing", "message": "words"})]);
    assert_eq!((summary(&other), other.message.as_deref()), ((Phase::Failed, Some("claudeMissing")), None));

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

/// Only Anthropic's own page is shown as a Claude sign-in link: the short
/// link 2.1.337 prints, or the whole one whose code goes to Anthropic's code
/// page; passed on as parsed. Any other is named by its host, if it has one;
/// none, or one too long, is unreadable.
#[test]
fn only_anthropics_own_sign_in_page_is_shown() {
    let whole = "https://claude.com/cai/oauth/authorize?code=true&client_id=synthetic-client&response_type=code\
        &redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Ainference\
        &code_challenge=SyntheticChallenge&code_challenge_method=S256&state=SyntheticState";
    for (given, shown) in [(LINK, LINK), ("HTTPS://Claude.AI/oauth/authorize?z-SyntheticChallenge0123456789abcdefghijklmnopq", LINK),
        ("https://claude.ai:443/oauth/authorize?z-SyntheticChallenge0123456789abcdefghijklmnopq", LINK), (whole, whole)] {
        assert_eq!(claude_page_of(&json!(given)), Ok(Authorize { url: shown.into() }), "{given}");
    }
    let elsewhere = |link: &str| whole.replace("platform.claude.com%2Foauth%2Fcode%2Fcallback", link);
    for (given, host) in [
        ("http://claude.ai/oauth/authorize?z-SyntheticChallenge0123456789".to_owned(), Some("claude.ai")),
        ("https://claude.ai.example.test/oauth/authorize?z-SyntheticChallenge0123456789".into(), Some("claude.ai.example.test")),
        ("https://claude.ai@example.test/oauth/authorize?z-SyntheticChallenge0123456789".into(), Some("example.test")),
        ("https://someone@claude.ai/oauth/authorize?z-SyntheticChallenge0123456789".into(), Some("claude.ai")),
        ("https://claude.ai:8443/oauth/authorize?z-SyntheticChallenge0123456789".into(), Some("claude.ai")),
        ("https://claude.ai/oauth/authorize?z-SyntheticChallenge0123456789#x".into(), Some("claude.ai")),
        ("https://claude.ai/oauth/authorize?z-short".into(), Some("claude.ai")),
        ("https://claude.ai/oauth/authorize?z-Synthetic%20Challenge0123456789".into(), Some("claude.ai")),
        ("https://claude.ai/logout?z-SyntheticChallenge0123456789".into(), Some("claude.ai")),
        ("https://claude.example.test/oauth/authorize?z-SyntheticChallenge0123456789".into(), Some("claude.example.test")),
        (elsewhere("localhost%3A54545%2Fcallback"), Some("claude.com")),
        (elsewhere("example.test%2Fcallback"), Some("claude.com")),
        (whole.replace("response_type=code", "response_type=token"), Some("claude.com")),
        (format!("{whole}&redirect_uri=https%3A%2F%2Fexample.test%2F"), Some("claude.com")),
        (whole.replace("claude.com/cai/", "example.test/cai/"), Some("example.test")),
        ("javascript:alert(1)".into(), None),
        ("claude.ai/oauth/authorize?z-SyntheticChallenge0123456789".into(), None),
    ] {
        assert_eq!(claude_page_of(&json!(given)), Err(NotShown::Unverified(host.map(str::to_owned))), "{given}");
    }
    for given in [json!(null), json!(42), json!(format!("{LINK}{}", "a".repeat(2048)))] {
        assert_eq!(claude_page_of(&given), Err(NotShown::Unreadable));
    }
}

/// Only a code in the form Anthropic's page shows it is typed at the CLI's
/// prompt: one line of printable ASCII with one `#` inside.
#[test]
fn only_a_whole_code_is_typed_at_the_prompt() {
    for code in [GOOD, "abcd#efgh", &format!("{}#{}", "a".repeat(500), "b".repeat(500))] {
        assert!(claude_code_ok(code), "{code}");
    }
    for code in ["", "abc#def", "SyntheticCode0123", "#SyntheticState4567", "SyntheticCode0123#", "Synthetic#Code#0123",
        "Synthetic Code#0123", "SyntheticCode#0123\r", "SyntheticCode#0123\u{3}", "SyntheticCode#0123\n\u{1b}[A", "Synthetic\u{e9}Code#0123",
        &format!("{}#{}", "a".repeat(600), "b".repeat(600))] {
        assert!(!claude_code_ok(code), "{code:?}");
    }
}

/// Claude Code 2.1.337's output, its link and the code as synthetic values.
fn printed(link: &str) -> Vec<u8> {
    format!("Opening browser to sign in\u{2026}\r\nIf the browser didn't open, visit:\r\n\u{1b}]8;;{link}\u{7}\u{1b}[94m{link}\u{1b}[39m\u{1b}]8;;\u{7}\r\nPaste code here if prompted > ").into_bytes()
}

/// Read as Claude Code prints it, in chunks of any size: its link once it
/// asks for a code, from its hyperlink or else its text; then how a code
/// went, the code itself never in what is passed on. Nothing else of its
/// output is.
#[test]
fn claude_codes_screen_gives_its_link_and_how_a_code_went() {
    let read_all = |screen: &mut ClaudeScreen, bytes: &[u8], step: usize| -> Vec<Value> {
        bytes.chunks(step).filter_map(|chunk| screen.read(chunk)).collect()
    };
    let refused = format!("{GOOD}\r\r\nSigning in\u{2026}\r\nCouldn't log in: Invalid authorization code {GOOD} (SyntheticState4567)\r\n");
    for step in [1, 7, 4096] {
        let mut screen = ClaudeScreen::default();
        assert_eq!(read_all(&mut screen, &printed(LINK), step), [json!({"event": "authorize", "url": LINK})], "{step}");
        screen.sent(GOOD);
        let again = format!("{GOOD}\r\r\nThat doesn't look like the full code. Copy all of it, including the # in the middle.\r\nPaste code here if prompted > ");
        assert_eq!(read_all(&mut screen, again.as_bytes(), step), [json!({"event": "codeIncomplete"})]);
        screen.sent(GOOD);
        let failed = read_all(&mut screen, refused.as_bytes(), step);
        assert_eq!(failed, [json!({"event": "loginFailed", "message": " Invalid authorization code \u{2026} (\u{2026})"})], "{step}");
        assert_eq!(screen.finish(), None);
    }
    // The link as text only, a refusal without a line end, a success.
    let mut screen = ClaudeScreen::default();
    let plain = format!("Opening browser to sign in\r\n\u{1b}[94m{LINK}\u{1b}[39m\r\nPaste code here if prompted > ");
    assert_eq!(screen.read(plain.as_bytes()), Some(json!({"event": "authorize", "url": LINK})));
    screen.sent(BAD);
    assert_eq!(screen.read(format!("{BAD}\r\nCouldn't log in: ").as_bytes()), None);
    assert_eq!(screen.finish(), Some(json!({"event": "loginFailed", "message": " "})));
    let mut screen = ClaudeScreen::default();
    screen.read(&printed(LINK));
    screen.sent(GOOD);
    assert_eq!(screen.read(format!("{GOOD}\r\nSigning in\u{2026}\r\nLogin successful.\r\n").as_bytes()), None);
    assert_eq!(screen.finish(), None);
    // A browser that came back to it, with no code typed here: how that went,
    // without any run as long as a code could be (Core never saw that code).
    let mut screen = ClaudeScreen::default();
    screen.read(&printed(LINK));
    assert_eq!(screen.read(b"Couldn't log in: Invalid state parameter\r\n"),
        Some(json!({"event": "loginFailed", "message": " Invalid state parameter"})));
    let mut screen = ClaudeScreen::default();
    screen.read(&printed(LINK));
    assert_eq!(screen.read(b"Couldn't log in: code SyntheticReturnCode0123456789 refused"), None);
    assert_eq!(screen.finish(), Some(json!({"event": "loginFailed", "message": " code \u{2026} refused"})));
    // No link at its prompt; nothing before it; the prompt only once.
    let mut screen = ClaudeScreen::default();
    assert_eq!(screen.read(b"Opening browser to sign in\r\n"), None);
    assert_eq!(screen.read(b"Paste code here if prompted > "), Some(json!({"event": "authorize", "url": null})));
    assert_eq!(screen.read(&printed(LINK)), None);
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
/// SIGTERM handler set). With `code`, that code is given once the CLI
/// shows its link.
#[cfg(unix)]
async fn drive<F, Fut>(cancel: Option<std::path::PathBuf>, code: Option<&str>, run: F) -> Vec<Value>
where
    F: FnOnce(mpsc::Sender<Value>, mpsc::Receiver<String>, watch::Receiver<bool>) -> Fut,
    Fut: std::future::Future<Output = Result<()>> + Send + 'static,
{
    let (tx, mut rx) = mpsc::channel(32);
    let (give, codes) = mpsc::channel(1);
    let (asked, cancelled) = watch::channel(false);
    let task = tokio::spawn(run(tx, codes, cancelled));
    let mut events = Vec::new();
    while let Some(event) = tokio::time::timeout(Duration::from_secs(20), rx.recv()).await.expect("the driver went quiet") {
        if let Some(ready) = cancel.as_deref().filter(|_| matches!(event["event"].as_str(), Some("started" | "device"))) {
            until_noted(ready).await;
            asked.send(true).unwrap();
        }
        if let Some(code) = code.filter(|_| event["event"] == "authorize") {
            give.send(code.to_owned()).await.unwrap();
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
/// its link is passed on once it asks for a code, and signed in (by a
/// browser there), it is asked its status (whose email is not passed on); a
/// failed sign-in says its exit; a cancel or Yuzuno's own time limit ends it
/// with SIGTERM. Missing or claude-swap start nothing; no browser there is
/// no reason not to start, as the code is given here.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn the_core_hosts_claude_sign_in_runs_under_a_terminal_and_ends_as_asked() {
    let host = |bin: &std::path::Path| ClaudeHost { executable: Some(bin.join("claude").to_string_lossy().into_owned()), swapped: false };
    let (_dir, bin) = stand_in(CLAUDE, "claude", "ok");
    let at = host(&bin);
    let events = drive(None, None, move |tx, codes, cancelled| async move { local_claude(&at, &tx, codes, cancelled, 20).await }).await;
    assert_eq!(kinds(&events), ["started", "authorize", "exited", "status"], "{events:?}");
    assert_eq!((events[1]["url"].clone(), events[2]["code"].clone(), events[3]["claudeLoggedIn"].clone(), events[3]["claudeAuthMethod"].clone()),
        (json!(LINK), json!(0), json!(true), json!("claude.ai")));
    assert!(!serde_json::to_string(&events).unwrap().contains(EMAIL));
    assert_eq!(noted(&bin, "terminal").trim(), "tty");

    let (_dir, bin) = stand_in(CLAUDE, "claude", "fail");
    let at = host(&bin);
    let events = drive(None, None, move |tx, codes, cancelled| async move { local_claude(&at, &tx, codes, cancelled, 20).await }).await;
    assert_eq!((kinds(&events), events[2]["code"].clone()), (vec!["started", "authorize", "exited"], json!(1)));

    let (_dir, bin) = stand_in(CLAUDE, "claude", "wait");
    let at = host(&bin);
    let waiting = bin.join("waiting");
    let events = drive(Some(waiting), None, move |tx, codes, cancelled| async move { local_claude(&at, &tx, codes, cancelled, 20).await }).await;
    assert_eq!(events.last().unwrap(), &json!({"event": "exited", "code": 143, "stopped": "cancelled"}));
    assert_eq!(noted(&bin, "stopped").trim(), "term");

    let (_dir, bin) = stand_in(CLAUDE, "claude", "wait");
    let at = host(&bin);
    let clock = std::time::Instant::now();
    let events = drive(None, None, move |tx, codes, cancelled| async move { local_claude(&at, &tx, codes, cancelled, 1).await }).await;
    assert_eq!(events.last().unwrap(), &json!({"event": "exited", "code": 143, "stopped": "timedOut"}));
    assert!(clock.elapsed() < Duration::from_secs(10));

    for (host, reason) in [(ClaudeHost { executable: None, swapped: false }, "claudeMissing"),
        (ClaudeHost { executable: Some("/nonexistent/claude".into()), swapped: true }, "cswap")] {
        let events = drive(None, None, move |tx, codes, cancelled| async move { local_claude(&host, &tx, codes, cancelled, 20).await }).await;
        assert_eq!(events, [json!({"event": "ended", "reason": reason})]);
    }
}

/// On the Core host, a code the user gave is typed at Claude Code's own
/// prompt, whole, and the CLI redeems it: accepted, it is signed in; refused,
/// its words are passed on without the code, which nothing passed on holds.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn the_core_hosts_claude_takes_the_users_code_at_its_own_prompt() {
    let host = |bin: &std::path::Path| ClaudeHost { executable: Some(bin.join("claude").to_string_lossy().into_owned()), swapped: false };
    let (_dir, bin) = stand_in(CLAUDE, "claude", "code");
    std::fs::write(bin.join("accept"), GOOD).unwrap();
    let at = host(&bin);
    let events = drive(None, Some(GOOD), move |tx, codes, cancelled| async move { local_claude(&at, &tx, codes, cancelled, 20).await }).await;
    assert_eq!(kinds(&events), ["started", "authorize", "exited", "status"], "{events:?}");
    assert_eq!((events[2]["code"].clone(), events[3]["claudeLoggedIn"].clone()), (json!(0), json!(true)));
    assert_eq!(noted(&bin, "code").trim(), GOOD, "typed whole, at its prompt");

    let (_dir, bin) = stand_in(CLAUDE, "claude", "code");
    std::fs::write(bin.join("accept"), GOOD).unwrap();
    let at = host(&bin);
    let events = drive(None, Some(BAD), move |tx, codes, cancelled| async move { local_claude(&at, &tx, codes, cancelled, 20).await }).await;
    assert_eq!(kinds(&events), ["started", "authorize", "loginFailed", "exited"], "{events:?}");
    assert_eq!((events[2]["message"].clone(), events[3]["code"].clone()), (json!(" Invalid authorization code \u{2026}"), json!(1)));
    let passed = serde_json::to_string(&events).unwrap();
    assert!(!passed.contains("OtherCode0123") && !passed.contains("OtherState4567"), "{passed}");
    assert!(!bin.join("signed-in").exists());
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
        drive(cancel.then(|| bin.join("calls")), None, move |tx, _, cancelled| async move { local_codex(&program, &tx, cancelled, seconds).await })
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

    let events = drive(None, None, |tx, _, cancelled| async move { local_codex("/nonexistent/codex", &tx, cancelled, 20).await }).await;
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

/// Waits until `machine`'s Claude launch shows `key` its link: it waits
/// from its CLI's start, and its link comes once the CLI asks for a code.
async fn asking(ws: &Workspace, machine: &str, key: &str) -> Launch {
    let clock = std::time::Instant::now();
    loop {
        let launch = ws.sign_in_launches(machine, Some(key)).into_iter().find(|launch| launch.harness == Harness::Claude);
        match launch {
            Some(launch) if launch.phase == Phase::Waiting && launch.authorize.is_some() => return launch,
            other => assert!(clock.elapsed() < Duration::from_secs(20), "{machine} never showed its link: {other:?}"),
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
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
/// machine's own session environment: signed in (by a browser there), then
/// its status; a cancel ends it with SIGTERM. A machine with no display and
/// no BROWSER starts it too: its link is shown here and its code given here.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_machines_claude_sign_in_runs_under_the_helpers_terminal() {
    let (_tmp, ws) = lab("/nonexistent/codex");
    ws.sign_in.take_codes();
    let (_a, bin) = stand_in(CLAUDE, "claude", "ok");
    machine(&ws, "sign-in-claude", &bin, true, false);
    let (_, key) = ws.sign_in_start("sign-in-claude", Harness::Claude).await.unwrap();
    let done = reach(&ws, "sign-in-claude", Harness::Claude, Some(&key), Phase::SignedIn).await;
    assert_eq!(done.account.as_ref().and_then(|a| a.method.as_deref()), Some("claude.ai"));
    assert_eq!(noted(&bin, "terminal").trim(), "tty");

    std::fs::write(bin.join("mode"), "wait").unwrap();
    let (running, key) = ws.sign_in_start("sign-in-claude", Harness::Claude).await.unwrap();
    let waiting = asking(&ws, "sign-in-claude", &key).await;
    until_noted(&bin.join("waiting")).await;
    assert_eq!(waiting.authorize.map(|page| page.url), Some(LINK.into()));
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
    assert_eq!((cancelled.exit_code, cancelled.authorize), (Some(143), None));
    assert_eq!(noted(&bin, "stopped").trim(), "term");

    let (_b, headless) = stand_in(CLAUDE, "claude", "code");
    std::fs::write(headless.join("accept"), GOOD).unwrap();
    machine(&ws, "sign-in-headless", &headless, false, false);
    let (started, key) = ws.sign_in_start("sign-in-headless", Harness::Claude).await.unwrap();
    asking(&ws, "sign-in-headless", &key).await;
    let given = ws.sign_in_code("sign-in-headless", &started.id, Some(&key), GOOD).unwrap();
    assert_eq!(given.phase, Phase::Verifying);
    reach(&ws, "sign-in-headless", Harness::Claude, Some(&key), Phase::SignedIn).await;
    assert_eq!(noted(&headless, "code").trim(), GOOD);

    // The helper's own deadline, given a short one here.
    let machine = ws.stored(|store| store.machine("sign-in-claude")).await.unwrap();
    let events = drive(None, None, move |tx, codes, cancelled| async move { over_ssh(&machine, "claude_login", &tx, codes, cancelled, 1).await }).await;
    assert_eq!(events.last().unwrap(), &json!({"event": "exited", "code": 143, "stopped": "timedOut"}));
}

/// YN-283 (Lead 15016): a machine that keeps its Agents contained is signed
/// in before its first Claude start, with nothing failing first: the
/// sign-in's start makes the folders its sessions use under the data root,
/// private to this user, and the CLI signs in with them, nothing of it in
/// the account's own ~/.claude.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_new_contained_machine_signs_in_at_once_and_its_start_makes_the_session_folders() {
    use std::os::unix::fs::PermissionsExt;
    let (_tmp, ws) = lab("/nonexistent/codex");
    let (_a, bin) = stand_in(CLAUDE, "claude", "ok");
    machine(&ws, "sign-in-new", &bin, true, true);
    let home = bin.parent().unwrap().join("home");
    let root = home.join(".yuzuno");
    assert!(!root.exists(), "a machine before its first Claude start");
    let (_, key) = ws.sign_in_start("sign-in-new", Harness::Claude).await.unwrap();
    let done = reach(&ws, "sign-in-new", Harness::Claude, Some(&key), Phase::SignedIn).await;
    assert_eq!(done.account.as_ref().and_then(|a| a.method.as_deref()), Some("claude.ai"));
    assert_eq!(noted(&bin, "config").trim(), root.join("claude-config").to_string_lossy());
    for name in ["", "claude-config", "tmp", "xdg", "xdg/cache", "xdg/config", "xdg/data", "xdg/state"] {
        let mode = std::fs::metadata(root.join(name)).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700, "{name}");
    }
    assert!(!home.join(".claude").exists() && !home.join(".claude.json").exists());
}

/// A contained machine whose folders can't be used, whether found so by
/// its check or changed since: its sign-in's start checks them again, ends
/// saying which folder and why, and starts no CLI. Made or not all made,
/// open to others, reached through a link, or to be made where this user
/// may not write.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_contained_machines_sign_in_ends_saying_which_folder_cant_be_used() {
    use std::os::unix::fs::PermissionsExt;
    let (_tmp, ws) = lab("/nonexistent/codex");
    fn private(path: &std::path::Path, mode: u32) {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
    }
    fn whole(root: &std::path::Path) {
        for folder in ["claude-config", "tmp", "xdg/cache", "xdg/config", "xdg/data", "xdg/state"] {
            std::fs::create_dir_all(root.join(folder)).unwrap();
        }
        for folder in ["", "claude-config", "tmp", "xdg", "xdg/cache", "xdg/config", "xdg/data", "xdg/state"] {
            private(&root.join(folder), 0o700);
        }
    }
    fn open_xdg(home: &std::path::Path) {
        whole(&home.join(".yuzuno"));
        private(&home.join(".yuzuno/xdg"), 0o755);
    }
    fn open_partial(home: &std::path::Path) {
        std::fs::create_dir(home.join(".yuzuno")).unwrap();
        private(&home.join(".yuzuno"), 0o750);
    }
    fn linked_config(home: &std::path::Path) {
        whole(&home.join(".yuzuno"));
        std::fs::remove_dir(home.join(".yuzuno/claude-config")).unwrap();
        std::os::unix::fs::symlink(home, home.join(".yuzuno/claude-config")).unwrap();
    }
    fn shut(home: &std::path::Path) {
        std::fs::create_dir(home.join(".yuzuno")).unwrap();
        private(&home.join(".yuzuno"), 0o500);
    }
    let cases: [(&str, fn(&std::path::Path), &str); 4] = [
        ("folders-open-xdg", open_xdg, "xdg 必须是当前用户独占"),
        ("folders-open-partial", open_partial, ".yuzuno 必须是当前用户独占"),
        ("folders-linked-config", linked_config, "符号链接"),
        ("folders-shut", shut, "写入权限"),
    ];
    for (id, spoil, why) in cases {
        let (_m, bin) = stand_in(CLAUDE, "claude", "ok");
        machine(&ws, id, &bin, false, true);
        let home = bin.parent().unwrap().join("home");
        spoil(&home);
        let (_, key) = ws.sign_in_start(id, Harness::Claude).await.unwrap();
        let ended = reach(&ws, id, Harness::Claude, Some(&key), Phase::Failed).await;
        assert_eq!(ended.reason.as_deref(), Some("foldersRefused"), "{id}: {ended:?}");
        assert!(ended.message.as_deref().unwrap_or_default().contains(why), "{id}: {ended:?}");
        assert!(!bin.join("config").exists() && !bin.join("browser").exists(), "{id}: no CLI started");
        if home.join(".yuzuno").exists() {
            private(&home.join(".yuzuno"), 0o700);
        }
    }
}

/// A Claude sign-in's code, over SSH: taken only from the browser that
/// started it, only while that machine's CLI asks for one and only whole;
/// typed at that machine's CLI and no other. Asked again, it waits for
/// another; refused or expired, it ends saying so, the code in no answer.
/// Another machine's launch, key or route takes none of it.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_claude_code_reaches_only_the_cli_of_the_launch_that_asked() {
    let (_tmp, ws) = lab("/nonexistent/codex");
    ws.sign_in.take_codes();
    let (_a, bin_a) = stand_in(CLAUDE, "claude", "code");
    let (_b, bin_b) = stand_in(CLAUDE, "claude", "code");
    for bin in [&bin_a, &bin_b] {
        std::fs::write(bin.join("accept"), GOOD).unwrap();
    }
    std::fs::write(bin_a.join("incomplete"), "").unwrap();
    machine(&ws, "code-a", &bin_a, false, false);
    machine(&ws, "code-b", &bin_b, false, false);
    let (a, key_a) = ws.sign_in_start("code-a", Harness::Claude).await.unwrap();
    let (b, key_b) = ws.sign_in_start("code-b", Harness::Claude).await.unwrap();
    for (machine, key) in [("code-a", &key_a), ("code-b", &key_b)] {
        asking(&ws, machine, key).await;
        assert!(ws.sign_in_launches(machine, None)[0].authorize.is_none(), "no key, no link");
    }
    assert!(ws.sign_in_launches("code-a", Some(&key_b))[0].authorize.is_none(), "another launch's key, no link");
    for (machine, launch, key, code, refused) in [
        ("code-a", &a.id, None, GOOD, CodeRefused::NotYours),
        ("code-a", &a.id, Some(key_b.as_str()), GOOD, CodeRefused::NotYours),
        ("code-b", &a.id, Some(key_a.as_str()), GOOD, CodeRefused::NoSuchLaunch),
        ("code-a", &b.id, Some(key_a.as_str()), GOOD, CodeRefused::NoSuchLaunch),
        ("code-a", &a.id, Some(key_a.as_str()), "SyntheticCode0123", CodeRefused::NotACode),
        ("code-a", &a.id, Some(key_a.as_str()), "Synthetic#Code\rcancel", CodeRefused::NotACode),
    ] {
        assert_eq!(ws.sign_in_code(machine, launch, key, code).map(|launch| launch.phase), Err(refused), "{machine} {code:?}");
    }
    assert!(noted(&bin_a, "code").is_empty() && noted(&bin_b, "code").is_empty(), "no refused code was typed");

    // Asked again for a whole code: the launch waits for another.
    ws.sign_in_code("code-a", &a.id, Some(&key_a), BAD).unwrap();
    assert_eq!(ws.sign_in_code("code-a", &a.id, Some(&key_a), GOOD), Err(CodeRefused::NotAsked), "one code at a time");
    let again = reach(&ws, "code-a", Harness::Claude, Some(&key_a), Phase::Waiting).await;
    assert_eq!(again.reason.as_deref(), Some("claudeCodeIncomplete"));
    assert!(noted(&bin_b, "code").is_empty(), "machine b's CLI was given nothing");
    ws.sign_in_code("code-a", &a.id, Some(&key_a), GOOD).unwrap();
    let done = reach(&ws, "code-a", Harness::Claude, Some(&key_a), Phase::SignedIn).await;
    assert_eq!((noted(&bin_a, "code").trim(), done.authorize), (GOOD, None));
    assert_eq!(ws.sign_in_code("code-a", &a.id, Some(&key_a), GOOD), Err(CodeRefused::NotAsked), "ended");
    assert_eq!(reach(&ws, "code-b", Harness::Claude, Some(&key_b), Phase::Waiting).await.phase, Phase::Waiting, "b still waits");

    // Refused: its words without the code.
    ws.sign_in_code("code-b", &b.id, Some(&key_b), BAD).unwrap();
    let refused = reach(&ws, "code-b", Harness::Claude, Some(&key_b), Phase::Failed).await;
    assert_eq!((refused.reason.as_deref(), refused.message.as_deref()), (Some("claudeLoginFailed"), Some("Invalid authorization code \u{2026}")));
    let answers = serde_json::to_string(&(ws.sign_in_launches("code-b", Some(&key_b)), ws.sign_in_launches("code-a", Some(&key_a)))).unwrap();
    for part in BAD.split('#').chain(GOOD.split('#')) {
        assert!(!answers.contains(part), "{answers}");
    }

    // Expired.
    std::fs::write(bin_b.join("expired"), BAD).unwrap();
    let (b, key_b) = ws.sign_in_start("code-b", Harness::Claude).await.unwrap();
    asking(&ws, "code-b", &key_b).await;
    ws.sign_in_code("code-b", &b.id, Some(&key_b), BAD).unwrap();
    let expired = reach(&ws, "code-b", Harness::Claude, Some(&key_b), Phase::Expired).await;
    assert_eq!(expired.reason.as_deref(), Some("claudeCodeExpired"));
}

/// The link Claude Code prints under its prompt for a code is taken in only
/// where a code is taken (tests). There, one not Anthropic's ends the
/// sign-in on the Core host and over SSH alike: Core shows no link, says
/// whose host it was, and stops that CLI at once.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_claude_link_not_anthropics_is_not_shown_and_its_cli_is_stopped() {
    let elsewhere = |bin: &std::path::Path| std::fs::write(bin.join("page"), FOREIGN).unwrap();
    let (_host, local_bin) = stand_in(CLAUDE, "claude", "wait");
    elsewhere(&local_bin);
    let at = ClaudeHost { executable: Some(local_bin.join("claude").to_string_lossy().into_owned()), swapped: false };
    let events = drive(None, None, move |tx, codes, cancelled| async move { local_claude(&at, &tx, codes, cancelled, 20).await }).await;
    let mut launch = launch(Harness::Claude);
    launch.takes_code = true;
    for event in &events {
        apply(&mut launch, event);
    }
    assert_eq!((summary(&launch), launch.unverified_host.as_deref()), ((Phase::Failed, Some("claudeUnverifiedPage")), Some("claude.example.test")));

    let (_tmp, ws) = lab("/nonexistent/codex");
    ws.sign_in.take_codes();
    let (_ssh, ssh_bin) = stand_in(CLAUDE, "claude", "wait");
    elsewhere(&ssh_bin);
    machine(&ws, "claude-elsewhere", &ssh_bin, false, false);
    let clock = std::time::Instant::now();
    let (_, key) = ws.sign_in_start("claude-elsewhere", Harness::Claude).await.unwrap();
    let refused = reach(&ws, "claude-elsewhere", Harness::Claude, Some(&key), Phase::Failed).await;
    assert_eq!((refused.reason.as_deref(), refused.unverified_host.as_deref(), refused.authorize.as_ref()),
        (Some("claudeUnverifiedPage"), Some("claude.example.test"), None));
    assert!(!serde_json::to_string(&refused).unwrap().contains("/oauth/authorize"));
    until_noted(&ssh_bin.join("stopped")).await;
    assert!(clock.elapsed() < Duration::from_secs(15), "stopped at once, not at its time limit");
}

/// A printed link no Anthropic page would be, as some other Claude Code
/// might print for its code; synthetic.
const FOREIGN: &str = "https://claude.example.test/oauth/authorize?z-SyntheticChallenge0123456789";

/// As built for users (no code taken), the link Claude Code prints under its
/// prompt for a code is taken in nowhere: not checked, kept or shown, and
/// whatever it is, it ends no sign-in. Whether it comes before or after the
/// link that returns by itself, the sign-in goes on with that link, on the
/// Core host and over SSH: to signed in, or cancelled, its CLI stopped. With
/// no link that returns, it still ends as having no way back, not as a page
/// refused.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_printed_code_link_ends_no_sign_in_that_takes_no_code() {
    // On the Core host: the printed link first, then the one that returns.
    let (_host, bin) = stand_in(CLAUDE, "claude", "back");
    std::fs::write(bin.join("page"), FOREIGN).unwrap();
    std::fs::write(bin.join("back"), returning(43123)).unwrap();
    std::fs::write(bin.join("order"), "late").unwrap();
    let at = ClaudeHost { executable: Some(bin.join("claude").to_string_lossy().into_owned()), swapped: false };
    let (tx, mut rx) = mpsc::channel(32);
    let (_give, codes) = mpsc::channel(1);
    let (_asked, cancelled) = watch::channel(false);
    let task = tokio::spawn(async move { local_claude(&at, &tx, codes, cancelled, 20).await });
    let mut users = launch(Harness::Claude);
    let mut events = Vec::new();
    while let Some(event) = tokio::time::timeout(Duration::from_secs(20), rx.recv()).await.expect("the driver went quiet") {
        apply(&mut users, &event);
        if event["event"] == "returnPage" {
            assert_eq!((users.phase, users.unverified_host.as_deref(), users.authorize.as_ref()), (Phase::Waiting, None, None));
            std::fs::write(bin.join("returned"), "").unwrap();
        }
        events.push(event);
    }
    task.await.unwrap().unwrap();
    let order: Vec<_> = kinds(&events).into_iter().filter(|kind| matches!(*kind, "authorize" | "returnPage")).collect();
    assert_eq!(order, ["authorize", "returnPage"], "{events:?}");
    assert_eq!((summary(&users), users.authorize.as_ref(), users.unverified_host.as_deref()), ((Phase::SignedIn, None), None, None));

    // Over SSH: before the return link, then signed in through the forward.
    let (_tmp, ws) = lab("/nonexistent/codex");
    for (id, order) in [("printed-first", "late"), ("printed-after", "early")] {
        let port = free_port();
        let (_m, bin) = returns_at(&ws, id, port);
        std::fs::write(bin.join("page"), FOREIGN).unwrap();
        std::fs::write(bin.join("order"), order).unwrap();
        let (started, key) = ws.sign_in_start(id, Harness::Claude).await.unwrap();
        let shown = shown_return(&ws, id, &key).await;
        assert_eq!(shown.url, reqwest::Url::parse(&returning(port)).unwrap().to_string(), "{id}");
        // Printed by now (it waits once it printed its prompt), and ignored.
        until_noted(&bin.join("waiting")).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        let waiting = ws.sign_in_launches(id, Some(&key)).into_iter().next().unwrap();
        assert_eq!((waiting.phase, waiting.unverified_host.as_deref(), waiting.authorize.as_ref(), waiting.return_page.is_some()),
            (Phase::Waiting, None, None, true), "{id}");
        assert!(!serde_json::to_string(&waiting).unwrap().contains("claude.example.test"), "{id}");
        if order == "late" {
            std::fs::write(bin.join("returned"), "").unwrap();
            let done = reach(&ws, id, Harness::Claude, Some(&key), Phase::SignedIn).await;
            assert_eq!((done.authorize, done.unverified_host), (None, None), "{id}");
        } else {
            ws.sign_in_cancel(id, &started.id).unwrap();
            reach(&ws, id, Harness::Claude, Some(&key), Phase::Cancelled).await;
            assert_eq!(noted(&bin, "stopped").trim(), "term", "{id}");
        }
        let_go(port, id).await;
    }

    // No link that returns: it ends as having none, its CLI stopped.
    let (_n, bin) = stand_in(CLAUDE, "claude", "wait");
    std::fs::write(bin.join("page"), FOREIGN).unwrap();
    machine(&ws, "printed-no-way-back", &bin, false, false);
    let (_, key) = ws.sign_in_start("printed-no-way-back", Harness::Claude).await.unwrap();
    let ended = reach(&ws, "printed-no-way-back", Harness::Claude, Some(&key), Phase::Failed).await;
    assert_eq!((ended.reason.as_deref(), ended.unverified_host, ended.authorize), (Some("claudeNoReturn"), None, None));
    until_noted(&bin.join("stopped")).await;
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
/// does; the device code and the sign-in link are in no answer but those for
/// the key that started it; a second start while one runs is a conflict
/// naming it. As built for users, no code is taken and the reads say so;
/// where a test takes codes, a Claude sign-in's is taken with its key only,
/// and is in no answer.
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
    let (status, refused) = call(&app, "POST", &format!("/api/machines/local/sign-in/{id}/code"), Some(json!({"code": GOOD})), &[page, (KEY_HEADER, &key)]).await;
    assert_eq!((status, refused["code"].clone()), (StatusCode::NOT_FOUND, json!("sign_in_no_code")), "as built for users, no code");
    assert_eq!(mine["takesCode"], false);

    // Where a test takes codes: Codex takes none, and a Claude sign-in's
    // only from the page, only with its key, only whole.
    ws.sign_in.take_codes();
    let (status, started) = call(&app, "POST", "/api/machines/local/sign-in", Some(start.clone()), &[page]).await;
    assert_eq!(status, StatusCode::OK);
    let (codex, codex_key) = (started["launch"]["id"].as_str().unwrap().to_owned(), started["key"].as_str().unwrap().to_owned());
    reach(&ws, "local", Harness::Codex, None, Phase::Waiting).await;
    let (status, refused) = call(&app, "POST", &format!("/api/machines/local/sign-in/{codex}/code"), Some(json!({"code": GOOD})), &[page, (KEY_HEADER, &codex_key)]).await;
    assert_eq!((status, refused["code"].clone()), (StatusCode::CONFLICT, json!("sign_in_not_asking")), "Codex takes no code");
    ws.sign_in_cancel("local", &codex).unwrap();
    reach(&ws, "local", Harness::Codex, None, Phase::Cancelled).await;
    let (_c, claude) = stand_in(CLAUDE, "claude", "code");
    std::fs::write(claude.join("accept"), GOOD).unwrap();
    machine(&ws, "route-claude", &claude, false, false);
    let (status, started) = call(&app, "POST", "/api/machines/route-claude/sign-in", Some(json!({"harness": "claude"})), &[page]).await;
    assert_eq!(status, StatusCode::OK, "{started}");
    let key = started["key"].as_str().unwrap().to_owned();
    let id = started["launch"]["id"].as_str().unwrap().to_owned();
    asking(&ws, "route-claude", &key).await;
    let (_, mine) = call(&app, "GET", "/api/machines/route-claude/sign-in", None, &[(KEY_HEADER, &key)]).await;
    assert_eq!((mine["launches"][0]["authorize"]["url"].clone(), mine["takesCode"].clone()), (json!(LINK), json!(true)));
    let (_, theirs) = call(&app, "GET", "/api/machines/route-claude/sign-in", None, &[]).await;
    assert_eq!(theirs["launches"][0].get("authorize"), None);
    let uri = format!("/api/machines/route-claude/sign-in/{id}/code");
    let given = json!({"code": format!("  {GOOD}\n")});
    for (headers, expected) in [
        (vec![(KEY_HEADER, key.as_str())], StatusCode::FORBIDDEN),
        (vec![page, (KEY_HEADER, key.as_str()), ("authorization", "Bearer agent-token")], StatusCode::FORBIDDEN),
        (vec![page], StatusCode::FORBIDDEN),
        (vec![page, (KEY_HEADER, &"0".repeat(64))], StatusCode::FORBIDDEN),
    ] {
        let (status, answer) = call(&app, "POST", &uri, Some(given.clone()), &headers).await;
        assert_eq!(status, expected, "{headers:?}: {answer}");
    }
    let (status, _) = call(&app, "POST", &uri, Some(json!({"code": GOOD, "token": "x"})), &[page, (KEY_HEADER, &key)]).await;
    assert!(status.is_client_error(), "a code only");
    let (status, refused) = call(&app, "POST", &uri, Some(json!({"code": "SyntheticCode0123"})), &[page, (KEY_HEADER, &key)]).await;
    assert_eq!((status, refused["code"].clone()), (StatusCode::BAD_REQUEST, json!("sign_in_not_a_code")));
    assert!(noted(&claude, "code").is_empty());
    let (status, answer) = call(&app, "POST", &uri, Some(given), &[page, (KEY_HEADER, &key)]).await;
    assert_eq!((status, answer["launch"]["phase"].clone()), (StatusCode::OK, json!("verifying")), "{answer}");
    assert!(!answer.to_string().contains("SyntheticCode0123"));
    let done = reach(&ws, "route-claude", Harness::Claude, Some(&key), Phase::SignedIn).await;
    assert_eq!((noted(&claude, "code").trim(), done.authorize), (GOOD, None));
    let (_, read) = call(&app, "GET", "/api/machines/route-claude/sign-in", None, &[(KEY_HEADER, &key)]).await;
    assert!(!read.to_string().contains("SyntheticCode0123") && !read.to_string().contains("SyntheticState4567"), "{read}");
}

/// The link Claude Code gives its BROWSER, as 2.1.337 builds it, returning
/// to it at `localhost:<port>`; synthetic values.
fn returning(port: u16) -> String {
    format!("https://claude.com/cai/oauth/authorize?code=true&client_id=synthetic-client&response_type=code\
        &redirect_uri=http%3A%2F%2Flocalhost%3A{port}%2Fcallback&scope=user%3Aprofile&code_challenge=SyntheticChallenge\
        &code_challenge_method=S256&state=SyntheticState")
}

/// A port nothing listens at on this host's loopback, now.
fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

/// Whether something listens at `port` here, on 127.0.0.1 or ::1.
fn listened(port: u16) -> bool {
    crate::sign_in_drivers::port_at(port) == crate::sign_in_drivers::Port::Held
}

/// Whether this host has the IPv6 loopback; a test of it says so and
/// skips that part on a host without.
fn ipv6_here() -> bool {
    let here = std::net::TcpListener::bind(("::1", 0)).is_ok();
    if !here {
        eprintln!("this host has no ::1: its IPv6 part is skipped");
    }
    here
}

/// Whether a port is held here, from a bind on each loopback address: in
/// use on either is held. An address this host doesn't have (an IPv4- or
/// IPv6-only host) says nothing either way, so it never makes a port held,
/// nor free on its own; another error, with nothing found listening, leaves
/// it unknown.
#[test]
fn a_port_is_held_where_either_loopback_address_is_in_use() {
    use crate::sign_in_drivers::{port_at, Bind, Port};
    use rustix::io::Errno;
    let failed = |errno: Errno| Bind::of(Err(std::io::Error::from_raw_os_error(errno.raw_os_error())));
    assert_eq!(failed(Errno::ADDRINUSE), Bind::InUse);
    for absent in [Errno::ADDRNOTAVAIL, Errno::AFNOSUPPORT, Errno::PFNOSUPPORT, Errno::PROTONOSUPPORT] {
        assert_eq!(failed(absent), Bind::Absent, "{absent:?}");
    }
    for other in [Errno::ACCESS, Errno::MFILE, Errno::NOBUFS, Errno::INVAL] {
        assert_eq!(failed(other), Bind::Failed, "{other:?}");
    }
    use Bind::{Absent, Failed, Free, InUse};
    for (ipv4, ipv6, port) in [
        (Free, Free, Port::Free),
        (InUse, Free, Port::Held), (Free, InUse, Port::Held),
        (InUse, Absent, Port::Held), (Absent, InUse, Port::Held),
        (InUse, Failed, Port::Held), (Failed, InUse, Port::Held),
        (Free, Absent, Port::Free), (Absent, Free, Port::Free),
        (Absent, Absent, Port::Unknown),
        (Failed, Free, Port::Unknown), (Free, Failed, Port::Unknown),
        (Failed, Absent, Port::Unknown), (Absent, Failed, Port::Unknown),
    ] {
        assert_eq!(Port::of(ipv4, ipv6), port, "{ipv4:?} {ipv6:?}");
    }
    // On this host: a listener on either address holds its port.
    let four = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = four.local_addr().unwrap().port();
    assert_eq!(port_at(port), Port::Held, "127.0.0.1");
    drop(four);
    assert_eq!(port_at(port), Port::Free, "let go");
    if ipv6_here() {
        let six = std::net::TcpListener::bind("[::1]:0").unwrap();
        let port = six.local_addr().unwrap().port();
        assert!(std::net::TcpListener::bind(("127.0.0.1", port)).is_ok() || port_at(port) == Port::Held);
        assert_eq!(port_at(port), Port::Held, "::1 only");
        drop(six);
        assert_eq!(port_at(port), Port::Free, "let go");
    }
}

/// Only Anthropic's own page, sending the browser back to the CLI at
/// `http://localhost:<port>/callback`, is taken as a link that returns by
/// itself, with that port; its code page, another host, scheme, address or
/// path, a low or missing port, or a second return address are not.
#[test]
fn only_anthropics_page_returning_to_the_cli_on_localhost_is_a_return_link() {
    use crate::sign_in_drivers::claude_return_of;
    let link = returning(43123);
    let (page, port) = claude_return_of(&json!(link)).unwrap();
    assert_eq!((page.url, port), (reqwest::Url::parse(&link).unwrap().to_string(), 43123));
    let other = link.replace("claude.com/cai/oauth", "claude.ai/oauth");
    assert_eq!(claude_return_of(&json!(other)).map(|(_, port)| port), Ok(43123));
    for (changed, why) in [
        (link.replace("http%3A%2F%2Flocalhost%3A43123%2Fcallback", "https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback"), "its code page"),
        (link.replace("localhost%3A43123", "127.0.0.1%3A43123"), "another address"),
        (link.replace("localhost%3A43123", "localhost%3A1000"), "a low port"),
        (link.replace("localhost%3A43123", "localhost"), "no port"),
        (link.replace("%2Fcallback", "%2Fother"), "another path"),
        (link.replace("http%3A%2F%2Flocalhost", "https%3A%2F%2Flocalhost"), "another scheme back"),
        (format!("{link}&redirect_uri=http%3A%2F%2Flocalhost%3A43124%2Fcallback"), "two addresses"),
        (link.replace("response_type=code", "response_type=token"), "not a code"),
        (link.replace("https://claude.com", "https://claude.com:8443"), "a port"),
        (link.replace("https://", "http://"), "not https"),
    ] {
        assert_eq!(claude_return_of(&json!(changed)).map(|(_, port)| port), Err(NotShown::Unverified(Some("claude.com".into()))), "{why}");
    }
    assert_eq!(claude_return_of(&json!(link.replace("claude.com", "example.com"))).map(|(_, port)| port),
        Err(NotShown::Unverified(Some("example.com".into()))));
    for unreadable in [json!(null), json!(7), json!(format!("{link}&pad={}", "x".repeat(2100)))] {
        assert_eq!(claude_return_of(&unreadable).map(|(_, port)| port), Err(NotShown::Unreadable));
    }
}

/// A launch shows the return link while it waits. With no such link, or
/// once its forward is gone, a launch that takes no code ends, saying why;
/// one that takes a code waits for it. A link not Anthropic's ends it,
/// naming its host. Codex takes none.
#[test]
fn a_return_link_is_shown_while_it_returns() {
    let started = json!({"event": "started"});
    let link = json!({"event": "returnPage", "url": returning(43123)});
    let shown = applied(Harness::Claude, &[started.clone(), link.clone()]);
    assert_eq!((summary(&shown), shown.return_page.clone().map(|page| page.url)),
        ((Phase::Waiting, None), Some(reqwest::Url::parse(&returning(43123)).unwrap().to_string())));
    for (event, reason) in [
        (json!({"event": "noReturn"}), "claudeNoReturn"),
        (json!({"event": "noReturn", "reason": "claudeReturnPortTaken"}), "claudeReturnPortTaken"),
        (json!({"event": "noReturn", "reason": "claudeReturnPortUnknown"}), "claudeReturnPortUnknown"),
        (json!({"event": "noReturn", "reason": "claudeReturnForwardFailed"}), "claudeReturnForwardFailed"),
        (json!({"event": "noReturn", "reason": "somethingElse"}), "claudeNoReturn"),
    ] {
        let closed = applied(Harness::Claude, &[started.clone(), link.clone(), event.clone()]);
        assert_eq!((summary(&closed), closed.return_page.clone()), ((Phase::Failed, Some(reason)), None), "{event}");
        let mut coded = launch(Harness::Claude);
        coded.takes_code = true;
        for event in [&started, &json!({"event": "authorize", "url": LINK}), &link, &event] {
            apply(&mut coded, event);
        }
        assert_eq!((summary(&coded), coded.return_page.clone(), coded.authorize.is_some()), ((Phase::Waiting, None), None, true), "{event}");
    }
    let verifying = applied(Harness::Claude, &[started.clone(), link.clone(), json!({"event": "exited", "code": 0}), json!({"event": "noReturn"})]);
    assert_eq!(summary(&verifying), (Phase::Verifying, None), "it came back already");
    let other = applied(Harness::Claude, &[started.clone(), json!({"event": "returnPage", "url": returning(43123).replace("claude.com", "example.com")})]);
    assert_eq!((summary(&other), other.unverified_host.as_deref(), other.return_page.clone()), ((Phase::Failed, Some("claudeUnverifiedPage")), Some("example.com"), None));
    let codex = applied(Harness::Codex, &[started, link]);
    assert_eq!(codex.return_page, None);
}

/// On the Core host, Claude Code's BROWSER only records its link: the link
/// goes on as `returnPage`, and once the browser comes back to the CLI it is
/// signed in with no code. The recorder's folder goes with the sign-in.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn the_core_hosts_claude_gives_the_link_that_returns_to_it() {
    let (_dir, bin) = stand_in(CLAUDE, "claude", "back");
    std::fs::write(bin.join("back"), returning(43123)).unwrap();
    let at = ClaudeHost { executable: Some(bin.join("claude").to_string_lossy().into_owned()), swapped: false };
    let (tx, mut rx) = mpsc::channel(32);
    let (_give, codes) = mpsc::channel(1);
    let (_asked, cancelled) = watch::channel(false);
    let task = tokio::spawn(async move { local_claude(&at, &tx, codes, cancelled, 20).await });
    let mut events = Vec::new();
    while let Some(event) = tokio::time::timeout(Duration::from_secs(20), rx.recv()).await.expect("the driver went quiet") {
        if event["event"] == "returnPage" {
            // The browser came back to the CLI.
            std::fs::write(bin.join("returned"), "").unwrap();
        }
        events.push(event);
    }
    task.await.unwrap().unwrap();
    let mut seen = kinds(&events);
    seen.sort_unstable();
    assert_eq!(seen, ["authorize", "exited", "returnPage", "started", "status"], "{events:?}");
    assert!(events.contains(&json!({"event": "returnPage", "url": returning(43123)})));
    assert!(events.contains(&json!({"event": "exited", "code": 0})));
    let browser = std::path::PathBuf::from(noted(&bin, "browser").trim());
    assert!(browser.parent().unwrap().file_name().unwrap().to_string_lossy().starts_with("yuzuno-claude-"), "{browser:?}");
    assert!(!browser.parent().unwrap().exists(), "the recorder's folder is removed");
}

/// The check address `machine`'s launch gives `key`, once it does: its
/// return link waits for a browser that reached this host.
async fn check_of(ws: &Workspace, machine: &str, key: &str) -> String {
    let clock = std::time::Instant::now();
    loop {
        let launch = ws.sign_in_launches(machine, Some(key)).into_iter().next().unwrap();
        if let Some(reach) = launch.reach {
            assert_eq!(launch.return_page, None, "{machine}: no link before the check");
            return reach.url;
        }
        assert!(clock.elapsed() < Duration::from_secs(20), "{machine}: no check: {launch:?}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// What a browser asks at `url`: its status, or none if nothing answers
/// there. No proxy: this host's loopback only.
async fn opened(url: &str) -> Option<u16> {
    let web = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(5)).build().unwrap();
    web.get(url).send().await.ok().map(|answer| answer.status().as_u16())
}

/// The return link `machine`'s launch shows `key` once that browser opened
/// its check here, as a browser on this host does.
async fn shown_return(ws: &Workspace, machine: &str, key: &str) -> Authorize {
    let check = check_of(ws, machine, key).await;
    assert_eq!(opened(&check).await, Some(204), "{machine}: reached here");
    let launch = ws.sign_in_launches(machine, Some(key)).into_iter().next().unwrap();
    assert_eq!(launch.reach, None, "{machine}: checked once");
    let page = launch.return_page.clone();
    page.unwrap_or_else(|| panic!("{machine}: no return link once reached: {launch:?}"))
}

/// Waits until nothing listens at `port` here, up to 10 s.
async fn let_go(port: u16, what: &str) {
    let clock = std::time::Instant::now();
    while listened(port) {
        assert!(clock.elapsed() < Duration::from_secs(10), "{what}: port {port} still held");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// The forward to machine `id`'s return address, as the stand-in for
/// `remote::sign_in_forward` makes it: `fail` (at once) or `brief` (2 s).
fn forwarding(id: &str, how: &str) {
    let mut hosts = crate::remote::SIGN_IN_HOSTS.lock().unwrap();
    let (_, env) = hosts.iter_mut().find(|(host, _)| host == id).unwrap();
    env.push(("FORWARD".into(), how.into()));
}

/// The forward to machine `id`'s return address listens here on `address`
/// only (the stand-in for `remote::sign_in_forward`).
fn forward_at(id: &str, address: &str) {
    let mut hosts = crate::remote::SIGN_IN_HOSTS.lock().unwrap();
    let (_, env) = hosts.iter_mut().find(|(host, _)| host == id).unwrap();
    env.push(("FORWARD_AT".into(), address.into()));
}

/// An SSH machine whose Claude Code gives its BROWSER the link that returns
/// to it at `port`, and waits for it.
#[cfg(unix)]
fn returns_at(ws: &Workspace, id: &str, port: u16) -> (tempfile::TempDir, std::path::PathBuf) {
    let (dir, bin) = stand_in(CLAUDE, "claude", "back");
    std::fs::write(bin.join("back"), returning(port)).unwrap();
    machine(ws, id, &bin, false, false);
    (dir, bin)
}

/// Over SSH, the return link is shown only once the machine's return
/// address is forwarded to the same port here, only to the browser that
/// started the sign-in; the forward ends with the sign-in, whether it was
/// signed in, refused when it came back or cancelled. With that port taken
/// here, a launch that takes no code ends saying so, its CLI stopped; one
/// that takes a code keeps the link with a code.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_machines_claude_returns_here_through_a_forward_while_it_signs_in() {
    let (_tmp, ws) = lab("/nonexistent/codex");
    let port = free_port();
    let (_a, bin) = returns_at(&ws, "return-a", port);
    let (_, key) = ws.sign_in_start("return-a", Harness::Claude).await.unwrap();
    let shown = shown_return(&ws, "return-a", &key).await;
    assert_eq!(shown.url, reqwest::Url::parse(&returning(port)).unwrap().to_string());
    assert!(listened(port), "forwarded before it is shown");
    assert_eq!(ws.sign_in_launches("return-a", None)[0].return_page, None, "no key, no link");
    assert_eq!(ws.sign_in_launches("return-a", Some(&key))[0].authorize, None, "no link that ends in a code");
    std::fs::write(bin.join("returned"), "").unwrap();
    let done = reach(&ws, "return-a", Harness::Claude, Some(&key), Phase::SignedIn).await;
    assert_eq!((done.return_page, done.authorize), (None, None));
    let_go(port, "signed in").await;

    let port = free_port();
    let (_r, bin) = returns_at(&ws, "return-refused", port);
    let (_, key) = ws.sign_in_start("return-refused", Harness::Claude).await.unwrap();
    shown_return(&ws, "return-refused", &key).await;
    std::fs::write(bin.join("returned"), "refused").unwrap();
    let refused = reach(&ws, "return-refused", Harness::Claude, Some(&key), Phase::Failed).await;
    assert_eq!((refused.reason.as_deref(), refused.message.as_deref(), refused.return_page), (Some("claudeReturnFailed"), Some("Invalid state parameter"), None));
    let_go(port, "refused").await;

    let port = free_port();
    let (_c, bin) = returns_at(&ws, "return-cancelled", port);
    let (started, key) = ws.sign_in_start("return-cancelled", Harness::Claude).await.unwrap();
    shown_return(&ws, "return-cancelled", &key).await;
    ws.sign_in_cancel("return-cancelled", &started.id).unwrap();
    reach(&ws, "return-cancelled", Harness::Claude, Some(&key), Phase::Cancelled).await;
    assert_eq!(noted(&bin, "stopped").trim(), "term");
    let_go(port, "cancelled").await;

    let taken = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = taken.local_addr().unwrap().port();
    let (_b, bin) = returns_at(&ws, "return-taken", port);
    let clock = std::time::Instant::now();
    let (_, key) = ws.sign_in_start("return-taken", Harness::Claude).await.unwrap();
    let ended = reach(&ws, "return-taken", Harness::Claude, Some(&key), Phase::Failed).await;
    assert_eq!((ended.reason.as_deref(), ended.return_page, ended.authorize), (Some("claudeReturnPortTaken"), None, None));
    until_noted(&bin.join("stopped")).await;
    assert!(clock.elapsed() < Duration::from_secs(15), "stopped at once, not at its time limit");

    if ipv6_here() {
        // The forward here on ::1 only (where localhost is ::1 first, say):
        // the link is shown once it listens there, and the sign-in ends
        // through it.
        let port = free_port();
        let (_s, bin) = returns_at(&ws, "return-six", port);
        forward_at("return-six", "::1");
        let (_, key) = ws.sign_in_start("return-six", Harness::Claude).await.unwrap();
        shown_return(&ws, "return-six", &key).await;
        assert!(std::net::TcpListener::bind(("::1", port)).is_err(), "forwarded on ::1");
        std::fs::write(bin.join("returned"), "").unwrap();
        reach(&ws, "return-six", Harness::Claude, Some(&key), Phase::SignedIn).await;
        let_go(port, "::1, signed in").await;
        // Taken here on ::1 only: taken.
        let six = std::net::TcpListener::bind("[::1]:0").unwrap();
        let port = six.local_addr().unwrap().port();
        let (_t, bin) = returns_at(&ws, "return-taken-six", port);
        let (_, key) = ws.sign_in_start("return-taken-six", Harness::Claude).await.unwrap();
        let ended = reach(&ws, "return-taken-six", Harness::Claude, Some(&key), Phase::Failed).await;
        assert_eq!(ended.reason.as_deref(), Some("claudeReturnPortTaken"));
        until_noted(&bin.join("stopped")).await;
        drop(six);
    }

    ws.sign_in.take_codes();
    let (_bc, bin) = returns_at(&ws, "return-taken-code", port);
    let (_, key) = ws.sign_in_start("return-taken-code", Harness::Claude).await.unwrap();
    let waiting = asking(&ws, "return-taken-code", &key).await;
    until_noted(&bin.join("waiting")).await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let waiting = ws.sign_in_launches("return-taken-code", Some(&key)).into_iter().next().unwrap_or(waiting);
    assert_eq!((waiting.phase, waiting.return_page, waiting.authorize.map(|page| page.url)), (Phase::Waiting, None, Some(LINK.into())));
    std::fs::write(bin.join("returned"), "").unwrap();
    reach(&ws, "return-taken-code", Harness::Claude, Some(&key), Phase::SignedIn).await;
}

/// Machine `id`'s helper output breaks once `file` exists
/// (`remote::GARBLED_HELPER`); with none, it no longer does.
fn garbling(id: &str, file: Option<&std::path::Path>) {
    let mut hosts = crate::remote::SIGN_IN_HOSTS.lock().unwrap();
    let (_, env) = hosts.iter_mut().find(|(host, _)| host == id).unwrap();
    env.retain(|(name, _)| name != "GARBLE");
    if let Some(file) = file {
        env.push(("GARBLE".into(), file.to_string_lossy().into_owned()));
    }
}

/// Over SSH, a Claude sign-in whose helper's output breaks once its return
/// address is forwarded here (a line that is not UTF-8, an ordinary I/O
/// failure reading it) ends at once as failed. Before it ends, the helper is
/// waited for, having stopped the machine's CLI, and the forward is ended,
/// letting go of its port. The same machine's Claude Code then signs in
/// again on the same Core, through a forward at the same port.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_machines_sign_in_whose_helper_output_breaks_ends_and_lets_go_of_its_forward() {
    let (_tmp, ws) = lab("/nonexistent/codex");
    let port = free_port();
    let (_g, bin) = returns_at(&ws, "garbled", port);
    let garble = bin.join("garble");
    garbling("garbled", Some(&garble));
    let (broken, key) = ws.sign_in_start("garbled", Harness::Claude).await.unwrap();
    shown_return(&ws, "garbled", &key).await;
    assert!(listened(port), "forwarded");
    until_noted(&bin.join("waiting")).await;
    std::fs::write(&garble, "").unwrap();
    let clock = std::time::Instant::now();
    let ended = reach(&ws, "garbled", Harness::Claude, Some(&key), Phase::Failed).await;
    assert!(clock.elapsed() < Duration::from_secs(10), "ended at once, not at its time limit");
    // An I/O error, by its kind (sign_in_run).
    assert_eq!((ended.id.as_str(), ended.reason.as_deref(), ended.return_page), (broken.id.as_str(), Some("startFailed"), None));
    assert!(!listened(port), "the forward let go of its port before the launch ended");
    assert_eq!(noted(&bin, "stopped").trim(), "term", "the machine's CLI was stopped");
    let helper: i32 = noted(&bin, "garble.pid").trim().parse().unwrap();
    let helper = rustix::process::Pid::from_raw(helper).unwrap();
    assert!(rustix::process::test_kill_process(helper).is_err(), "the helper was waited for");

    garbling("garbled", None);
    let (next, key) = ws.sign_in_start("garbled", Harness::Claude).await.expect("the next sign-in starts");
    assert_ne!(next.id, broken.id);
    shown_return(&ws, "garbled", &key).await;
    assert!(listened(port), "forwarded again");
    std::fs::write(bin.join("returned"), "").unwrap();
    reach(&ws, "garbled", Harness::Claude, Some(&key), Phase::SignedIn).await;
    let_go(port, "signed in").await;
}

/// An ordinary HTTP service on this host's loopback answering 200 to any
/// request, as some other program on a browser's computer might; its port.
async fn any_service() -> u16 {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let mut chunk = [0u8; 1024];
            let _ = stream.read(&mut chunk).await;
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
        }
    });
    port
}

/// The return link goes only to a browser that reached this host for this
/// sign-in: the one that started it, having opened that sign-in's own check
/// here while its way back was held. Never for an answer from another HTTP
/// service (a browser elsewhere, at its own localhost), another path,
/// method or nonce, an earlier sign-in's check, another browser's key, or a
/// way back no longer held; once reached or ended, the check answers no one.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_return_link_goes_only_to_a_browser_that_reached_this_host_for_this_sign_in() {
    let (_tmp, ws) = lab("/nonexistent/codex");
    // An earlier sign-in, its check kept by a page: closed once it ended.
    let (_e, _earlier_bin) = returns_at(&ws, "check-earlier", free_port());
    let (earlier, earlier_key) = ws.sign_in_start("check-earlier", Harness::Claude).await.unwrap();
    let earlier_check = check_of(&ws, "check-earlier", &earlier_key).await;
    ws.sign_in_cancel("check-earlier", &earlier.id).unwrap();
    let ended = reach(&ws, "check-earlier", Harness::Claude, Some(&earlier_key), Phase::Cancelled).await;
    assert_eq!((ended.reach, ended.return_page), (None, None));
    assert_eq!(opened(&earlier_check).await, None, "an ended sign-in's check answers no one");

    let port = free_port();
    let (_a, bin) = returns_at(&ws, "check-a", port);
    let (_, key) = ws.sign_in_start("check-a", Harness::Claude).await.unwrap();
    let check = check_of(&ws, "check-a", &key).await;
    let url = reqwest::Url::parse(&check).unwrap();
    let (at, nonce) = (url.port().unwrap(), url.path().strip_prefix("/yuzuno-reach/").unwrap().to_owned());
    assert_eq!((url.scheme(), url.host_str(), nonce.len()), ("http", Some("localhost"), 64), "{check}");
    assert_ne!(at, port, "Core's own address, never the CLI's");
    for other in [None, Some(earlier_key.as_str())] {
        let seen = ws.sign_in_launches("check-a", other).into_iter().next().unwrap();
        assert_eq!((seen.reach, seen.return_page), (None, None), "another browser is told neither");
    }

    // A browser elsewhere reaching some other HTTP service at its own
    // localhost: answered there, and nothing here.
    let service = any_service().await;
    assert_eq!(opened(&check.replace(&format!(":{at}/"), &format!(":{service}/"))).await, Some(200));
    let earlier_nonce = reqwest::Url::parse(&earlier_check).unwrap().path().to_owned();
    let web = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(5)).build().unwrap();
    for (wrong, why) in [
        (format!("http://localhost:{at}/yuzuno-reach/{}", "0".repeat(64)), "another nonce"),
        (format!("http://localhost:{at}{earlier_nonce}"), "an earlier sign-in's nonce"),
        (format!("http://localhost:{at}/yuzuno-reach"), "no nonce"),
        (format!("http://localhost:{at}/callback?code=SyntheticCode0123&state=SyntheticState"), "the CLI's path"),
    ] {
        assert_eq!(opened(&wrong).await, Some(404), "{why}");
    }
    assert_eq!(web.post(&check).send().await.unwrap().status().as_u16(), 404, "another method");
    let waiting = ws.sign_in_launches("check-a", Some(&key)).into_iter().next().unwrap();
    assert_eq!((waiting.phase, waiting.return_page, waiting.reach.map(|reach| reach.url)), (Phase::Waiting, None, Some(check.clone())),
        "none of it gives the link");

    // This browser, here, for this sign-in: the link, once; connections
    // it left idle (preconnected, say) don't hold it up.
    let idle: Vec<_> = (0..3).map(|_| std::net::TcpStream::connect(("127.0.0.1", at)).unwrap()).collect();
    let clock = std::time::Instant::now();
    assert_eq!(opened(&check).await, Some(204));
    assert!(clock.elapsed() < Duration::from_millis(1500), "answered at once: {:?}", clock.elapsed());
    drop(idle);
    let shown = ws.sign_in_launches("check-a", Some(&key)).into_iter().next().unwrap();
    assert_eq!((shown.reach, shown.return_page.map(|page| page.url)), (None, Some(reqwest::Url::parse(&returning(port)).unwrap().to_string())));
    assert_eq!(ws.sign_in_launches("check-a", None)[0].return_page, None, "still only to the browser that started it");
    assert_eq!(opened(&check).await, None, "a reached check closes");
    std::fs::write(bin.join("returned"), "").unwrap();
    reach(&ws, "check-a", Harness::Claude, Some(&key), Phase::SignedIn).await;
    let_go(port, "signed in").await;

    // A way back no longer held here (its CLI's listener, or the forward,
    // gone): the browser reached this host, but there is nothing to return to.
    let gone = free_port();
    let slot = ("check-held".to_owned(), Harness::Claude);
    let mut waits = launch(Harness::Claude);
    (waits.id, waits.machine_id, waits.phase) = ("l-held".into(), slot.0.clone(), Phase::Waiting);
    waits.return_page = Some(claude_return_of_test(gone));
    let (cancel, _) = watch::channel(false);
    let (code, _) = mpsc::channel(1);
    ws.sign_in.entries.lock().unwrap().insert(slot.clone(), Entry { launch: waits, holder: String::new(), cancel, code, check: None });
    assert!(!ws.sign_in_reached(&slot, "l-held"), "nothing holds its port");
    let held = std::net::TcpListener::bind(("127.0.0.1", gone)).unwrap();
    assert!(!ws.sign_in_reached(&slot, "another launch"), "another launch's check");
    assert!(ws.sign_in_reached(&slot, "l-held"), "held again");
    drop(held);
    // Held on the IPv6 loopback only, as a CLI listening at localhost may:
    // held all the same.
    if ipv6_here() {
        let six = std::net::TcpListener::bind("[::1]:0").unwrap();
        let at = six.local_addr().unwrap().port();
        let slot = ("check-held-six".to_owned(), Harness::Claude);
        let mut waits = launch(Harness::Claude);
        (waits.id, waits.machine_id, waits.phase) = ("l-six".into(), slot.0.clone(), Phase::Waiting);
        waits.return_page = Some(claude_return_of_test(at));
        let (cancel, _) = watch::channel(false);
        let (code, _) = mpsc::channel(1);
        ws.sign_in.entries.lock().unwrap().insert(slot.clone(), Entry { launch: waits, holder: String::new(), cancel, code, check: None });
        assert!(ws.sign_in_reached(&slot, "l-six"), "held on ::1");
        drop(six);
    }

    // Reached for one link only: the same link again keeps it, another
    // (its CLI started over at another port, say) is reached anew.
    let mut was = launch(Harness::Claude);
    (was.phase, was.return_page, was.reached) = (Phase::Waiting, Some(claude_return_of_test(gone)), true);
    apply(&mut was, &json!({"event": "returnPage", "url": returning(gone)}));
    assert!(was.reached, "the same link");
    apply(&mut was, &json!({"event": "returnPage", "url": returning(free_port())}));
    assert!(!was.reached, "another link");
}

fn claude_return_of_test(port: u16) -> Authorize {
    crate::sign_in_drivers::claude_return_of(&json!(returning(port))).unwrap().0
}

/// Waits until the other end acknowledged all that was written on `stream`,
/// up to 5 s: on this host's loopback, it is then queued at that end, its
/// connection taken in.
#[cfg(any(all(target_os = "linux", target_env = "gnu"), target_os = "macos"))]
fn acknowledged(stream: &std::net::TcpStream) {
    use std::os::fd::AsRawFd;
    let clock = std::time::Instant::now();
    loop {
        let mut left: libc::c_int = 0;
        #[cfg(target_os = "linux")]
        let read = unsafe { libc::ioctl(stream.as_raw_fd(), libc::TIOCOUTQ, &mut left) };
        #[cfg(target_os = "macos")]
        let read = {
            let mut size = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
            unsafe { libc::getsockopt(stream.as_raw_fd(), libc::SOL_SOCKET, libc::SO_NWRITE, (&mut left as *mut libc::c_int).cast(), &mut size) }
        };
        assert_eq!(read, 0, "{}", std::io::Error::last_os_error());
        if left == 0 {
            return;
        }
        assert!(clock.elapsed() < Duration::from_secs(5), "{left} bytes never acknowledged");
        std::thread::yield_now();
    }
}

/// What came back on `stream` until the other end closed it, or none if it
/// was still open after 5 s.
#[cfg(any(all(target_os = "linux", target_env = "gnu"), target_os = "macos"))]
async fn answered(stream: std::net::TcpStream) -> Option<String> {
    use tokio::io::AsyncReadExt;
    stream.set_nonblocking(true).unwrap();
    let mut stream = tokio::net::TcpStream::from_std(stream).unwrap();
    let mut seen = Vec::new();
    let closed = tokio::time::timeout(Duration::from_secs(5), stream.read_to_end(&mut seen)).await.is_ok();
    closed.then(|| String::from_utf8_lossy(&seen).into_owned())
}

/// A launch's check is reached once, and closes before it says so (R-128):
/// of two requests for it that came together, before it answered either,
/// one is told 204 and the other not; once a browser is told, nothing
/// listens there any more, and a connection left idle there is closed with
/// it, unanswered. A check whose launch ended closes too, a connection it
/// held with it. The checks run on a runtime of this test's own, one thread
/// that runs only while the test drives it, and each request is in the
/// check's queue before it runs: both wait at the check before it answers
/// either, on every run, as a busy host may have them.
#[cfg(any(all(target_os = "linux", target_env = "gnu"), target_os = "macos"))]
#[test]
fn a_check_tells_one_browser_once_and_closes_before_it_tells() {
    use std::io::Write;
    let checks = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let _on = checks.enter();
    let (_tmp, ws) = lab("/nonexistent/codex");
    // Its way back held here, as by its CLI.
    let held = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let back = held.local_addr().unwrap().port();
    let waiting = |machine: &str| {
        let slot = (machine.to_owned(), Harness::Claude);
        let mut waits = launch(Harness::Claude);
        (waits.machine_id, waits.phase, waits.return_page) = (machine.to_owned(), Phase::Waiting, Some(claude_return_of_test(back)));
        let (cancel, _) = watch::channel(false);
        let (code, _) = mpsc::channel(1);
        ws.sign_in.entries.lock().unwrap().insert(slot.clone(), Entry { launch: waits.clone(), holder: String::new(), cancel, code, check: None });
        ws.sign_in_check(&waits);
        let check = ws.sign_in.entries.lock().unwrap()[&slot].launch.reach.clone().expect("its check is open").url;
        (slot, waits, reqwest::Url::parse(&check).unwrap())
    };
    let connect = |at: u16| std::net::TcpStream::connect(("127.0.0.1", at));
    let ask = |at: u16, path: &str| {
        let mut stream = connect(at).unwrap();
        write!(stream, "GET {path} HTTP/1.1\r\nHost: localhost:{at}\r\n\r\n").unwrap();
        acknowledged(&stream);
        stream
    };

    let (slot, _, check) = waiting("check-once");
    let at = check.port().unwrap();
    let idle = connect(at).unwrap();
    let asked = [ask(at, check.path()), ask(at, check.path())];
    // Only now does the check run, with both requests waiting for it.
    let (told, idle) = checks.block_on(async move {
        let mut told = Vec::new();
        for stream in asked {
            told.push(answered(stream).await.expect("each request is answered"));
        }
        (told, answered(idle).await)
    });
    let yes = told.iter().filter(|answer| answer.starts_with("HTTP/1.1 204 ")).count();
    assert_eq!(yes, 1, "a reached check closes: told once, {told:?}");
    assert!(connect(at).is_err(), "a reached check closes before it tells");
    assert_eq!(idle.as_deref(), Some(""), "a connection left idle closes with it, unanswered");
    {
        let entries = ws.sign_in.entries.lock().unwrap();
        let entry = &entries[&slot];
        assert!(entry.launch.reached && entry.launch.reach.is_none() && entry.check.is_none(), "{:?}", entry.launch);
    }

    // A check whose launch ended: closed, and the connection it held (taken
    // before a wrong request that came after it was answered) with it.
    let (slot, ended, check) = waiting("check-ends");
    let at = check.port().unwrap();
    let idle = connect(at).unwrap();
    let wrong = ask(at, &format!("/yuzuno-reach/{}", "0".repeat(64)));
    let refused = checks.block_on(answered(wrong)).expect("answered");
    assert!(refused.starts_with("HTTP/1.1 404 "), "{refused}");
    ws.sign_in.entries.lock().unwrap().get_mut(&slot).unwrap().launch.phase = Phase::Cancelled;
    ws.sign_in_check(&ended);
    assert_eq!(checks.block_on(answered(idle)).as_deref(), Some(""), "an ended launch's check lets its connections go");
    assert!(connect(at).is_err(), "an ended launch's check closes");
    drop(held);
}

/// A Claude sign-in with no way back, as built for users (no code taken):
/// its CLI gave its BROWSER no link within NO_RETURN_AFTER of asking for a
/// code, on the Core host or over SSH, or the forward to the machine failed
/// or ended. Each ends saying why, and its CLI is stopped at once, not at
/// its time limit; a forward that held a port lets it go.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_claude_sign_in_with_no_way_back_ends_saying_why() {
    use crate::sign_in_drivers::NO_RETURN_AFTER;
    let (_host, bin) = stand_in(CLAUDE, "claude", "wait");
    let at = ClaudeHost { executable: Some(bin.join("claude").to_string_lossy().into_owned()), swapped: false };
    let events = drive(None, None, move |tx, codes, cancelled| async move { local_claude(&at, &tx, codes, cancelled, 5).await }).await;
    assert_eq!(kinds(&events)[..3], ["started", "authorize", "noReturn"], "{events:?}");
    assert_eq!(summary(&applied(Harness::Claude, &events)), (Phase::Failed, Some("claudeNoReturn")));

    let (_tmp, ws) = lab("/nonexistent/codex");
    let (_n, bin) = stand_in(CLAUDE, "claude", "wait");
    machine(&ws, "no-way-back", &bin, false, false);
    let clock = std::time::Instant::now();
    let (_, key) = ws.sign_in_start("no-way-back", Harness::Claude).await.unwrap();
    let ended = reach(&ws, "no-way-back", Harness::Claude, Some(&key), Phase::Failed).await;
    assert_eq!((ended.reason.as_deref(), ended.authorize), (Some("claudeNoReturn"), None));
    until_noted(&bin.join("stopped")).await;
    assert!(clock.elapsed() >= NO_RETURN_AFTER && clock.elapsed() < Duration::from_secs(15), "{:?}", clock.elapsed());

    let port = free_port();
    let (_f, bin) = returns_at(&ws, "forward-fails", port);
    forwarding("forward-fails", "fail");
    let (_, key) = ws.sign_in_start("forward-fails", Harness::Claude).await.unwrap();
    let ended = reach(&ws, "forward-fails", Harness::Claude, Some(&key), Phase::Failed).await;
    assert_eq!((ended.reason.as_deref(), ended.return_page), (Some("claudeReturnForwardFailed"), None));
    until_noted(&bin.join("stopped")).await;

    let port = free_port();
    let (_b, bin) = returns_at(&ws, "forward-ends", port);
    forwarding("forward-ends", "brief");
    let (_, key) = ws.sign_in_start("forward-ends", Harness::Claude).await.unwrap();
    let check = check_of(&ws, "forward-ends", &key).await;
    let ended = reach(&ws, "forward-ends", Harness::Claude, Some(&key), Phase::Failed).await;
    assert_eq!((ended.reason.as_deref(), ended.return_page, ended.reach), (Some("claudeReturnForwardFailed"), None, None));
    until_noted(&bin.join("stopped")).await;
    let_go(port, "forward ended").await;
    assert_eq!(opened(&check).await, None, "its check closed with its way back");
}

/// On the Core host, the port Claude Code returns to is let go once its
/// sign-in is stopped, cancelled or at Yuzuno's time limit: the CLI's whole
/// process group is ended. Its BROWSER's folder goes with it.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn the_core_hosts_claude_lets_go_of_its_return_port_once_stopped() {
    let six = ipv6_here();
    for (seconds, address) in [(20, "127.0.0.1"), (2, "127.0.0.1"), (20, "::1")] {
        if address == "::1" && !six {
            continue;
        }
        let port = free_port();
        let (_dir, bin) = stand_in(CLAUDE, "claude", "back");
        std::fs::write(bin.join("back"), returning(port)).unwrap();
        std::fs::write(bin.join("listen"), port.to_string()).unwrap();
        std::fs::write(bin.join("listen-at"), address).unwrap();
        let at = ClaudeHost { executable: Some(bin.join("claude").to_string_lossy().into_owned()), swapped: false };
        let cancel = (seconds == 20).then(|| bin.join("waiting"));
        let events = drive(cancel, None, move |tx, codes, cancelled| async move { local_claude(&at, &tx, codes, cancelled, seconds).await }).await;
        let why = if seconds == 20 { "cancelled" } else { "timedOut" };
        assert_eq!(events.last().unwrap(), &json!({"event": "exited", "code": 143, "stopped": why}), "{events:?}");
        assert!(bin.join("listening").exists(), "{why}: its listener held the port");
        let_go(port, &format!("{why} on {address}")).await;
        let browser = std::path::PathBuf::from(noted(&bin, "browser").trim());
        assert!(!browser.parent().unwrap().exists(), "{why}: the recorder's folder is removed");
    }
}
