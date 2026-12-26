//! The runner's parts that need no runner process (design r2 §4.4–4.8):
//! its limits, its codes and classes, which runner it trusts, how a start's
//! errors and a runner's exit and answer read, and the stand-in later PRs
//! test widgets with. `core/tests/widget_runner.rs` runs the real binary
//! (S1–S10).
use super::*;
use std::os::unix::process::ExitStatusExt;

#[test]
fn transforms_are_open_on_linux_x86_64_alone() {
    assert_eq!(TRANSFORM_PLATFORMS, &[("linux", "x86_64")], "design r2 §4.10: each platform opens in a PR of its own (2-5: Linux x86_64)");
    assert_eq!(platform_open(), cfg!(all(target_os = "linux", target_arch = "x86_64")));
}

#[test]
fn os_limits_follow_the_engine_limits() {
    let defaults = Limits::default();
    assert_eq!(
        (defaults.deadline, defaults.memory_bytes, defaults.stack_bytes, defaults.max_output_bytes),
        (Duration::from_millis(500), 64 << 20, 1 << 20, 256 << 10)
    );
    assert_eq!(defaults.os(), OsLimits { address_space: 512 << 20, cpu_seconds: (2, 3), wall_seconds: 3 });
    let larger = Limits { deadline: Duration::from_millis(2000), memory_bytes: 256 << 20, ..defaults };
    assert_eq!(larger.os(), OsLimits { address_space: 2 << 30, cpu_seconds: (3, 4), wall_seconds: 4 });
    // ⌈deadline⌉: 1.5 s is 2 s; 1 ms is 1 s.
    let odd = Limits { deadline: Duration::from_millis(1500), ..defaults };
    assert_eq!(odd.os().cpu_seconds, (3, 4));
    let tiny = Limits { deadline: Duration::from_millis(1), memory_bytes: 16 << 20, ..defaults };
    assert_eq!(tiny.os(), OsLimits { address_space: 512 << 20, cpu_seconds: (2, 3), wall_seconds: 3 });
    assert_eq!(answer_cap(&defaults), 2 * (256 << 10) + 4096);
}

#[test]
fn each_failure_has_its_code_and_class() {
    let table = [
        (Failure::Missing(String::new()), "runner_missing", Class::Pause),
        (Failure::Untrusted(String::new()), "runner_untrusted", Class::Pause),
        (Failure::Launch(String::new()), "runner_launch", Class::Pause),
        (Failure::Busy(String::new()), "runner_busy", Class::Temporary),
        (Failure::Crashed(String::new()), "runner_crashed", Class::Permanent),
        (Failure::Deadline(Stop::Wall), "transform_deadline", Class::Permanent),
        (Failure::Memory, "transform_memory", Class::Permanent),
        (Failure::Stack, "transform_stack", Class::Permanent),
        (Failure::Script(String::new()), "transform_script", Class::Permanent),
        (Failure::Output(String::new()), "transform_output", Class::Permanent),
    ];
    for (failure, code, class) in table {
        assert_eq!((failure.code(), failure.class()), (code, class), "{failure:?}");
        assert_eq!(failure.to_string(), code);
    }
    assert_eq!(Failure::Script("TypeError: x".into()).detail(), Some("TypeError: x"));
    assert_eq!(Failure::Memory.detail(), None);
}

#[test]
fn only_an_absolute_path_with_a_digest_is_a_runner() {
    let sha = "AB".repeat(32);
    let runner = configured(Some("/opt/yuzuno/bin/yuzuno-widget-run".into()), Some(sha.clone())).unwrap();
    assert_eq!(runner.sha256, sha.to_ascii_lowercase());
    for (path, sha256) in [
        (None, Some(sha.clone())),
        (Some(""), Some(sha.clone())),
        (Some("bin/yuzuno-widget-run"), Some(sha.clone())),
        (Some("/opt/run"), None),
        (Some("/opt/run"), Some(String::new())),
        (Some("/opt/run"), Some("ab".repeat(31))),
        (Some("/opt/run"), Some("zz".repeat(32))),
    ] {
        assert_eq!(configured(path.map(OsString::from), sha256.clone()), None, "{path:?} {sha256:?}");
    }
}

#[test]
fn a_release_names_its_own_runner_or_none() {
    let root = tempfile::tempdir().unwrap();
    let mut bundle = crate::updates::package::fixture(&root.path().join("a"), "a");
    assert_eq!(release_runner(&bundle), (PathBuf::new(), String::new()));
    let sha256 = "c".repeat(64);
    bundle.manifest.files.insert(
        RUNNER.into(),
        crate::updates::package::Asset { sha256: sha256.clone(), bytes: 1, executable: true },
    );
    assert_eq!(release_runner(&bundle), (bundle.path.join(RUNNER), sha256));
}

#[tokio::test]
async fn no_runner_starts_nothing() {
    let runner = ProcessRunner::new(None);
    let request = Request { code: "function transform(i) { return i }".into(), input: "{}".into(), limits: Limits::default() };
    assert!(matches!(runner.run(&request).await, Err(Failure::Missing(_))));
    assert!(matches!(Runner::check(&runner).await, Err(Failure::Missing(_))));
    let gone = ProcessRunner::new(Some(Configured { path: "/nonexistent/yuzuno-widget-run".into(), sha256: "0".repeat(64) }));
    assert!(matches!(gone.run(&request).await, Err(Failure::Missing(_))));
    assert_eq!((runner.launched(), gone.launched(), runner.running(), gone.running()), (0, 0, 0, 0));
}

#[test]
fn the_request_is_one_line_of_the_protocol() {
    let request = Request {
        code: "function transform(i) { return i }".into(),
        input: r#"{"a":1}"#.into(),
        limits: Limits { deadline: Duration::from_millis(750), ..Limits::default() },
    };
    let wire = request.wire();
    assert_eq!(wire.iter().filter(|&&b| b == b'\n').count(), 1);
    assert_eq!(wire.last(), Some(&b'\n'));
    let sent: serde_json::Value = serde_json::from_slice(&wire).unwrap();
    assert_eq!(
        sent,
        json!({"v": 1, "code": request.code, "input": request.input, "deadlineMs": 750,
               "memoryBytes": 64 << 20, "stackBytes": 1 << 20, "maxOutputBytes": 256 << 10})
    );
}

#[test]
fn answers_of_the_protocol_and_others() {
    assert_eq!(answered(br#"{"v":1,"ok":true,"output":"{\"a\":1}"}"#), Ok(r#"{"a":1}"#.into()));
    assert_eq!(answered(b"{\"v\":1,\"ok\":true,\"output\":\"1\"}\n"), Ok("1".into()));
    for (error, failure) in [
        ("deadline", Failure::Deadline(Stop::Engine)),
        ("memory", Failure::Memory),
        ("stack", Failure::Stack),
        ("script", Failure::Script("TypeError: no".into())),
        ("output", Failure::Output("TypeError: no".into())),
    ] {
        let answer = json!({"v": 1, "ok": false, "error": error, "detail": "TypeError: no"}).to_string();
        assert_eq!(answered(answer.as_bytes()), Err(failure), "{error}");
    }
    let long = json!({"v": 1, "ok": false, "error": "script", "detail": "é".repeat(300)}).to_string();
    assert_eq!(answered(long.as_bytes()), Err(Failure::Script("é".repeat(200))));
    let refused = json!({"v": 1, "ok": false, "error": "bad_request", "detail": "deadlineMs 0"}).to_string();
    assert_eq!(answered(refused.as_bytes()), Err(Failure::Crashed("it refused the request: deadlineMs 0".into())));
    for answer in [
        &b""[..],
        b"not json",
        br#"{"v":2,"ok":true,"output":"1"}"#,
        br#"{"v":1,"ok":true}"#,
        br#"{"v":1,"ok":true,"output":"1","error":"script"}"#,
        br#"{"v":1,"ok":false,"error":"exploded"}"#,
        br#"{"v":1,"ok":false,"output":"1","error":"script"}"#,
        br#"{"v":1,"ok":true,"output":"1","extra":1}"#,
        br#"{"v":1,"ok":true,"output":"1"}{"v":1,"ok":true,"output":"2"}"#,
    ] {
        assert!(matches!(answered(answer), Err(Failure::Crashed(_))), "{}", String::from_utf8_lossy(answer));
    }
}

#[test]
fn an_exit_reads_as_its_signal_or_code() {
    let signal = |n: i32| ExitStatus::from_raw(n);
    let code = |n: i32| ExitStatus::from_raw(n << 8);
    let answer = br#"{"v":1,"ok":true,"output":"1"}"#;
    assert_eq!(ended(answer, code(0)), Ok("1".into()));
    for stop in [libc_signal::KILL, libc_signal::XCPU, libc_signal::ALARM] {
        assert_eq!(ended(answer, signal(stop)), Err(Failure::Deadline(Stop::Signal(stop))));
    }
    assert!(matches!(ended(answer, signal(libc_signal::SEGV)), Err(Failure::Crashed(_))));
    assert!(matches!(ended(answer, code(1)), Err(Failure::Crashed(_))));
    assert!(matches!(ended(b"", code(0)), Err(Failure::Crashed(_))));
}

/// Signal numbers, as rustix names them.
mod libc_signal {
    use rustix::process::Signal;
    pub const KILL: i32 = Signal::KILL.as_raw();
    pub const XCPU: i32 = Signal::XCPU.as_raw();
    pub const ALARM: i32 = Signal::ALARM.as_raw();
    pub const SEGV: i32 = Signal::SEGV.as_raw();
}

#[test]
fn a_start_reads_as_missing_busy_or_launch() {
    use rustix::io::Errno;
    let os = |errno: Errno| io::Error::from_raw_os_error(errno.raw_os_error());
    assert!(matches!(spawn_failure(&os(Errno::NOENT)), Failure::Missing(_)));
    for busy in [Errno::AGAIN, Errno::NOMEM, Errno::TXTBSY, Errno::MFILE, Errno::NFILE] {
        assert!(matches!(spawn_failure(&os(busy)), Failure::Busy(_)), "{busy:?}");
    }
    for launch in [Errno::ACCESS, Errno::NOEXEC, Errno::PERM, Errno::ISDIR] {
        assert!(matches!(spawn_failure(&os(launch)), Failure::Launch(_)), "{launch:?}");
    }
    assert!(matches!(spawn_failure(&io::Error::other("no")), Failure::Launch(_)));
}

#[cfg(any(all(target_os = "linux", target_env = "gnu"), target_os = "macos"))]
#[test]
fn a_failed_step_of_the_recipe_names_itself() {
    use rustix::io::Errno;
    // As `recipe::failed` tags them: a step's number and its errno.
    let tagged = |step: i32, errno: Errno| io::Error::from_raw_os_error(0x2000_0000 | (step << 16) | errno.raw_os_error());
    let Failure::Launch(detail) = spawn_failure(&tagged(6, Errno::PERM)) else { panic!("not a launch failure") };
    assert!(detail.starts_with("limiting the address space failed: "), "{detail}");
    // An EAGAIN of a step is still a step that failed, not a busy start.
    assert!(matches!(spawn_failure(&tagged(4, Errno::AGAIN)), Failure::Launch(_)));
    let Failure::Launch(detail) = spawn_failure(&tagged(12, Errno::BADF)) else { panic!("not a launch failure") };
    assert!(detail.starts_with("closing descriptors at exec failed"), "{detail}");
    assert_eq!(recipe::untag(0x2000_0000 | (13 << 16)), None);
    assert_eq!(recipe::untag(0x2000_0000), None);
    assert_eq!(recipe::untag(Errno::PERM.raw_os_error()), None);
}

fn open<'a>() -> Gate<'a> {
    Box::pin(async { true })
}

#[tokio::test]
async fn the_stand_in_counts_what_it_is_asked_to_run() {
    let fake = FakeRunner::answering([Ok("1".into()), Err(Failure::Memory)]);
    let request = Request { code: String::new(), input: "{}".into(), limits: Limits::default() };
    assert_eq!(Runner::run(&fake, &request, open()).await, Ok(Some("1".into())));
    assert_eq!(Runner::run(&fake, &request, open()).await, Err(Failure::Memory));
    *fake.ready.lock().unwrap() = Err(Failure::Untrusted("changed".into()));
    assert_eq!(Runner::run(&fake, &request, open()).await, Err(Failure::Untrusted("changed".into())));
    assert_eq!(fake.launched(), 2);
    assert_eq!(fake.requests.lock().unwrap()[0], request);
    *fake.ready.lock().unwrap() = Ok(());
    assert_eq!(Runner::run(&fake, &request, Box::pin(async { false })).await, Ok(None));
    assert_eq!(fake.launched(), 2, "a gate that stops it starts nothing");
}

/// The gate is asked once the run has its turn, and a run it stops starts
/// no runner and checks none (design r2 §3.5, PR 2-4): a widget paused while
/// its run waited for a turn starts nothing.
#[tokio::test]
async fn a_run_asks_its_gate_once_it_has_its_turn() {
    let runner = Arc::new(ProcessRunner::new(Some(Configured { path: "/nonexistent/yuzuno-widget-run".into(), sha256: "0".repeat(64) })));
    let request = Request { code: "function transform(i) { return i }".into(), input: "{}".into(), limits: Limits::default() };
    let held = runner.turns.clone().acquire_many_owned(MAX_CONCURRENT as u32).await.unwrap();
    let asked = Arc::new(AtomicU64::new(0));
    let (runs, counted) = (runner.clone(), asked.clone());
    let waiting = tokio::spawn(async move {
        let gate: Gate<'_> = Box::pin(async move {
            counted.fetch_add(1, Ordering::SeqCst);
            false
        });
        Runner::run(&*runs, &request, gate).await
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(asked.load(Ordering::SeqCst), 0, "not asked while it waits for a turn");
    drop(held);
    assert_eq!(waiting.await.unwrap(), Ok(None));
    assert_eq!((asked.load(Ordering::SeqCst), runner.launched(), runner.running()), (1, 0, 0));
    // A gate that lets it go on checks the runner, which is not there.
    let request = Request { code: "function transform(i) { return i }".into(), input: "{}".into(), limits: Limits::default() };
    assert!(matches!(Runner::run(&*runner, &request, open()).await, Err(Failure::Missing(_))));
    assert_eq!(runner.launched(), 0);
}
