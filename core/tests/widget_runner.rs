//! The Home widget transform runner: the real binary, started by Core's own
//! launch recipe (`widgets/runner.rs`), YN-296 phase 2, design r2 §8 S1–S10.
//!
//! These are development tests. They run on CI's hosted runners and in
//! local managed Jobs, whose own limits (a Job's seccomp filter, its cgroup)
//! are not the product's, and they are not the product acceptance a
//! platform needs before transforms open on it (design r2 §4.10): that is
//! a release started the way users start Core. Every code and input here is
//! made up for these tests.
//!
//! Each test prints what it observed (`--nocapture` shows it).
//!
//! On macOS no runner starts: XNU refuses the recipe's RLIMIT_AS with
//! EINVAL, and a limit that cannot be set means no exec (design r2 §4.5).
//! There `macos_refuses_the_address_space_limit_before_exec` checks exactly
//! that, the checks that need no runner to start (S8, the unit tests) run as
//! everywhere, and each test that needs one to start is ignored, saying why.
//! Should macOS ever start it, that test fails, and the ignored ones are to
//! run there again. A refusal passing is not a runner working on macOS.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
    time::{Duration, Instant},
};
use yuzuno_workspace::widget_runner::{
    answer_cap, Configured, Failure, Limits, OsLimits, ProcessRunner, Request, Stop, MAX_CONCURRENT,
};

const RUNNER: &str = env!("CARGO_BIN_EXE_yuzuno-widget-run");
const ENDLESS: &str = "function transform() { for (;;) {} }";
/// Keeps adding 1 MiB arrays until the engine refuses.
const BOMB: &str = "function transform() { const kept = []; for (;;) kept.push(new Array(1 << 16).fill(1)); }";
/// The same, catching what the engine throws: QuickJS-NG makes its own
/// InternalErrors (out of memory, interrupted) uncatchable, so the catch
/// never runs.
const CAUGHT_BOMB: &str =
    "function transform() { const kept = []; try { for (;;) kept.push(new Array(1 << 16).fill(1)); } catch (e) { return 'caught'; } }";
const ROLE: &str = "YUZUNO_TEST_RUNNER_ROLE";
const ROLE_OUT: &str = "YUZUNO_TEST_RUNNER_OUT";
/// No test waits longer than this for anything.
const PATIENCE: Duration = Duration::from_secs(30);

fn sha256_of(path: &Path) -> String {
    format!("{:x}", Sha256::digest(std::fs::read(path).unwrap()))
}

fn trusted() -> Configured {
    static SHA: OnceLock<String> = OnceLock::new();
    Configured { path: RUNNER.into(), sha256: SHA.get_or_init(|| sha256_of(Path::new(RUNNER))).clone() }
}

fn runner() -> ProcessRunner {
    ProcessRunner::new(Some(trusted()))
}

fn request(code: &str) -> Request {
    Request { code: code.into(), input: "{}".into(), limits: Limits::default() }
}

fn with_deadline(code: &str, deadline: Duration) -> Request {
    Request { limits: Limits { deadline, ..Limits::default() }, ..request(code) }
}

/// An engine allowed 1 GiB and 60 s, above the default OS limits (S5).
fn wide(code: &str) -> Request {
    Request { limits: Limits { memory_bytes: 1 << 30, deadline: Duration::from_secs(60), ..Limits::default() }, ..request(code) }
}

fn record(test: &str, seen: Value) {
    println!("{}", json!({"test": test, "os": std::env::consts::OS, "arch": std::env::consts::ARCH, "seen": seen}));
}

#[tokio::test]
#[cfg_attr(target_os = "macos", ignore = "macOS refuses the recipe's RLIMIT_AS, so no runner starts there; macos_refuses_the_address_space_limit_before_exec runs instead")]
async fn a_transform_returns_its_output() {
    let runner = runner();
    let code = r#"
        const unit = '°C';
        function transform(input) {
          const temps = input.hourly.map(h => h.t);
          return {metrics: [{label: input.city, value: Math.max(...temps), unit}],
                  line: {label: '温度', points: input.hourly.map(h => [h.at, h.t])},
                  point: temps[temps.length - 1]};
        }"#;
    let input = json!({"city": "Synthetic Town", "hourly": [{"at": "09", "t": 3.5}, {"at": "10", "t": 4.25}]});
    let output = runner.run(&Request { code: code.into(), input: input.to_string(), limits: Limits::default() }).await;
    let output: Value = serde_json::from_str(&output.unwrap()).unwrap();
    assert_eq!(
        output,
        json!({"metrics": [{"label": "Synthetic Town", "value": 4.25, "unit": "°C"}],
               "line": {"label": "温度", "points": [["09", 3.5], ["10", 4.25]]}, "point": 4.25})
    );
    // `let`, `const` and arrow functions define a transform too.
    assert_eq!(runner.run(&request("const transform = (input) => ({n: 1});")).await, Ok(r#"{"n":1}"#.into()));
    assert_eq!(runner.launched(), 2);
}

#[tokio::test]
#[cfg_attr(target_os = "macos", ignore = "macOS refuses the recipe's RLIMIT_AS, so no runner starts there; macos_refuses_the_address_space_limit_before_exec runs instead")]
async fn the_code_and_the_request_fail_as_the_protocol_says() {
    let runner = runner();
    let failure = |result: Result<String, Failure>| result.unwrap_err();
    assert_eq!(
        failure(runner.run(&request("function nothing() {}")).await),
        Failure::Script("the code defines no transform(input) function".into())
    );
    assert!(matches!(failure(runner.run(&request("function transform() { null.x; }")).await), Failure::Script(detail) if detail.starts_with("TypeError: ")));
    assert_eq!(failure(runner.run(&request("function transform() { throw 'plain'; }")).await), Failure::Script("plain".into()));
    assert!(matches!(failure(runner.run(&request("function transform( {")).await), Failure::Script(detail) if detail.starts_with("SyntaxError")));
    assert!(matches!(failure(runner.run(&request("function transform() {}")).await), Failure::Output(_)));
    assert!(matches!(failure(runner.run(&request("function transform() { return () => 1; }")).await), Failure::Output(_)));
    let cycle = "function transform() { const a = {}; a.a = a; return a; }";
    assert!(matches!(failure(runner.run(&request(cycle)).await), Failure::Output(detail) if detail.starts_with("the output is not JSON")));
    // Core never sends these; the runner refuses each before evaluating.
    let mut not_json = request("function transform(i) { return i; }");
    not_json.input = "{not json".into();
    assert!(matches!(failure(runner.run(&not_json).await), Failure::Crashed(detail) if detail.contains("the input is not JSON")));
    for limits in [
        Limits { memory_bytes: (1 << 30) + 1, ..Limits::default() },
        Limits { memory_bytes: 0, ..Limits::default() },
        Limits { deadline: Duration::from_millis(60_001), ..Limits::default() },
        Limits { deadline: Duration::ZERO, ..Limits::default() },
        Limits { max_output_bytes: (4 << 20) + 1, ..Limits::default() },
        Limits { stack_bytes: 32 << 20, ..Limits::default() },
        Limits { stack_bytes: 0, ..Limits::default() },
    ] {
        let refused = runner.run(&Request { limits, ..request("function transform() { return 1; }") }).await;
        assert!(matches!(&refused, Err(Failure::Crashed(detail)) if detail.starts_with("it refused the request")), "{limits:?}: {refused:?}");
    }
}

/// S1: an endless loop ends at its deadline, apart from Core.
#[tokio::test]
#[cfg_attr(target_os = "macos", ignore = "macOS refuses the recipe's RLIMIT_AS, so no runner starts there; macos_refuses_the_address_space_limit_before_exec runs instead")]
async fn s1_an_endless_loop_ends_at_its_deadline() {
    let runner = runner();
    let before = rss_kib(std::process::id());
    let running = runner.start(&request(ENDLESS), Limits::default().os()).await.unwrap();
    let started = running.started();
    let result = running.finish().await;
    let took = started.elapsed();
    let after = rss_kib(std::process::id());
    record("s1", json!({"result": format!("{result:?}"), "tookMs": took.as_millis() as u64, "coreRssKiB": [before, after]}));
    assert_eq!(result, Err(Failure::Deadline(Stop::Engine)));
    assert!(took < Duration::from_millis(600), "took {took:?}");
    assert!(after.saturating_sub(before) < 8 << 10, "Core's RSS went from {before} to {after} KiB");
}

/// S1 (lead's review of #1228): an error thrown with a getter of its own on
/// its name or message, which never ends, stops at the deadline as well,
/// and reads as the deadline, not as the code's error.
#[tokio::test]
#[cfg_attr(target_os = "macos", ignore = "macOS refuses the recipe's RLIMIT_AS, so no runner starts there; macos_refuses_the_address_space_limit_before_exec runs instead")]
async fn s1_a_getter_of_the_error_thrown_ends_at_the_deadline_as_the_deadline() {
    let runner = runner();
    for field in ["name", "message"] {
        let code = format!("function transform() {{ const e = new Error('x'); \
            Object.defineProperty(e, '{field}', {{ get() {{ for (;;) {{}} }} }}); throw e; }}");
        let started = Instant::now();
        let result = runner.run(&request(&code)).await;
        let took = started.elapsed();
        record("s1-getter", json!({"field": field, "result": format!("{result:?}"), "tookMs": took.as_millis() as u64}));
        assert_eq!(result, Err(Failure::Deadline(Stop::Engine)), "{field}");
        assert!(took < Duration::from_millis(1000), "{field} took {took:?}");
    }
}

/// S2: a memory bomb stops at the engine's limit, under 80 MiB, and the
/// code cannot catch the engine's out of memory.
#[tokio::test]
#[cfg_attr(target_os = "macos", ignore = "macOS refuses the recipe's RLIMIT_AS, so no runner starts there; macos_refuses_the_address_space_limit_before_exec runs instead")]
async fn s2_a_memory_bomb_stops_at_the_engine_limit() {
    let runner = runner();
    assert_eq!(runner.run(&request(BOMB)).await, Err(Failure::Memory));
    assert_eq!(runner.run(&request(CAUGHT_BOMB)).await, Err(Failure::Memory));
    // The peak, exactly: an intermediate Core runs the bomb as its only child
    // and reads that child's maximum RSS once it reaped it.
    let seen = as_intermediate_core("peak-bomb", None, |_| {}).await;
    record("s2", seen.clone());
    assert_eq!(seen["result"], "Err(Memory)", "{seen}");
    let peak = seen["peakKiB"].as_u64().unwrap();
    if cfg!(target_os = "linux") {
        assert!(peak < 80 << 10, "the runner's peak RSS was {peak} KiB");
    }
}

/// S3: deep recursion stops at the engine's stack limit.
#[tokio::test]
#[cfg_attr(target_os = "macos", ignore = "macOS refuses the recipe's RLIMIT_AS, so no runner starts there; macos_refuses_the_address_space_limit_before_exec runs instead")]
async fn s3_deep_recursion_stops_at_the_stack_limit() {
    let code = "function down(n) { return down(n + 1) + 1; } function transform() { return down(0); }";
    assert_eq!(runner().run(&request(code)).await, Err(Failure::Stack));
}

/// S4: an output over its limit is refused, and Core reads no more of an
/// answer than its cap.
#[tokio::test]
#[cfg_attr(target_os = "macos", ignore = "macOS refuses the recipe's RLIMIT_AS, so no runner starts there; macos_refuses_the_address_space_limit_before_exec runs instead")]
async fn s4_an_output_flood_is_refused() {
    let runner = runner();
    let flood = "function transform() { return 'x'.repeat(300 << 10); }";
    let result = runner.run(&request(flood)).await;
    assert!(matches!(&result, Err(Failure::Output(detail)) if detail.contains("over 262144")), "{result:?}");
    // A program that writes without end, trusted as a runner would be: Core
    // stops reading at the cap and kills it. A copy of yes(1) itself, not a
    // script: dash, Ubuntu's /bin/sh, moves a script's descriptor to 10 or
    // above, which the runner's 8 open files refuse, and so exits 2.
    let dir = tempfile::tempdir().unwrap();
    let yes = dir.path().join("flood");
    std::fs::copy("/usr/bin/yes", &yes).unwrap();
    executable(&yes, 0o755);
    let flooding = ProcessRunner::new(Some(Configured { path: yes.clone(), sha256: sha256_of(&yes) }));
    let started = Instant::now();
    let result = flooding.run(&request(ENDLESS)).await;
    let cap = answer_cap(&Limits::default());
    record("s4", json!({"result": format!("{result:?}"), "capBytes": cap, "tookMs": started.elapsed().as_millis() as u64}));
    assert_eq!(result, Err(Failure::Output(format!("the runner's answer passed {cap} bytes"))));
    assert_eq!(cap, 2 * (256 << 10) + 4096);
    assert!(started.elapsed() < Duration::from_secs(3));
}

/// S5: with the engine's limits above the OS limits, the OS limits stop it.
#[tokio::test]
#[cfg_attr(target_os = "macos", ignore = "macOS refuses the recipe's RLIMIT_AS, so no runner starts there; macos_refuses_the_address_space_limit_before_exec runs instead")]
async fn s5_the_os_limits_stop_what_the_engine_does_not() {
    let runner = runner();
    let os = Limits::default().os();
    // Memory: the engine may use 1 GiB, the address space is 512 MiB. The
    // peak is read exactly, as in S2.
    let bomb = runner.start(&wide(BOMB), os).await.unwrap().finish().await;
    let seen = as_intermediate_core("peak-wide", None, |_| {}).await;
    let peak = seen["peakKiB"].as_u64().unwrap();
    // CPU: the engine's deadline is 60 s; RLIMIT_CPU is 2 s (SIGXCPU), with a
    // wall of 10 s so that the CPU limit is what ends it.
    let started = Instant::now();
    let cpu = runner.start(&wide(ENDLESS), OsLimits { wall_seconds: 10, ..os }).await.unwrap().finish().await;
    let took = started.elapsed();
    record("s5", json!({"addressSpace": os.address_space, "bomb": format!("{bomb:?}"), "intermediate": seen,
                        "cpu": format!("{cpu:?}"), "cpuTookMs": took.as_millis() as u64}));
    if cfg!(target_os = "linux") {
        // Under 512 MiB, past the 64 MiB the engine's default would allow.
        assert!(peak < 512 << 10 && peak > 128 << 10, "peak {peak} KiB");
        assert!(matches!(bomb, Err(Failure::Memory | Failure::Crashed(_))), "{bomb:?}");
        assert_eq!(cpu, Err(Failure::Deadline(Stop::Signal(signal::XCPU))));
        assert!(took < Duration::from_secs(9), "took {took:?}");
    } else {
        // Recorded only (design r2 §8 S5): whether RLIMIT_AS holds here.
        assert!(bomb.is_err() && cpu.is_err());
    }
}

/// S6: no I/O among the globals, and no pending job ever runs.
#[tokio::test]
#[cfg_attr(target_os = "macos", ignore = "macOS refuses the recipe's RLIMIT_AS, so no runner starts there; macos_refuses_the_address_space_limit_before_exec runs instead")]
async fn s6_no_io_and_no_async() {
    let runner = runner();
    let names = runner
        .run(&request("function transform() { return Object.getOwnPropertyNames(globalThis).filter(n => n !== 'transform'); }"))
        .await
        .unwrap();
    let mut names: Vec<String> = serde_json::from_str(&names).unwrap();
    names.sort();
    let mut expected: Vec<String> = GLOBALS.iter().map(|name| name.to_string()).collect();
    expected.sort();
    record("s6", json!({"globals": names}));
    assert_eq!(names, expected);
    let pending = r#"
        var ran = [];
        Promise.resolve().then(() => ran.push('then'));
        (async () => { await null; ran.push('await'); })();
        var imported = import('synthetic-module');
        imported.then(() => ran.push('import'), () => ran.push('import refused'));
        function transform() {
          return {ran, imported: imported instanceof Promise, microtask: typeof queueMicrotask, gc: typeof WeakRef};
        }"#;
    let output = runner.run(&request(pending)).await.unwrap();
    assert_eq!(serde_json::from_str::<Value>(&output).unwrap(), json!({"ran": [], "imported": true, "microtask": "undefined", "gc": "undefined"}));
    for (code, detail) in [
        ("function transform() { return Promise.resolve(1); }", "transform returned a Promise"),
        ("async function transform() { return 1; }", "transform returned a Promise"),
        ("function transform() { return {then(resolve) { resolve(1); }}; }", "transform returned a thenable"),
    ] {
        assert_eq!(runner.run(&request(code)).await, Err(Failure::Output(detail.into())), "{code}");
    }
}

/// The globals of the engine, as the phase 0 probe listed them (design r2
/// §4.1), less the six the runner deletes and the prototype's own two.
const GLOBALS: [&str; 64] = [
    "AggregateError", "Array", "ArrayBuffer", "AsyncDisposableStack", "BigInt", "BigInt64Array", "BigUint64Array",
    "Boolean", "DOMException", "DataView", "Date", "DisposableStack", "Error", "EvalError", "Float16Array",
    "Float32Array", "Float64Array", "Function", "Infinity", "Int16Array", "Int32Array", "Int8Array", "InternalError",
    "Iterator", "JSON", "Map", "Math", "NaN", "Number", "Object", "Promise", "Proxy", "RangeError", "ReferenceError",
    "Reflect", "RegExp", "Set", "String", "SuppressedError", "Symbol", "SyntaxError", "TypeError", "URIError",
    "Uint16Array", "Uint32Array", "Uint8Array", "Uint8ClampedArray", "WeakMap", "WeakSet", "atob", "btoa",
    "decodeURI", "decodeURIComponent", "encodeURI", "encodeURIComponent", "escape", "eval", "globalThis", "isFinite",
    "isNaN", "parseFloat", "parseInt", "undefined", "unescape",
];

/// S7: what the runner gets from the recipe, and what it does not inherit.
#[tokio::test]
#[cfg_attr(target_os = "macos", ignore = "macOS refuses the recipe's RLIMIT_AS, so no runner starts there; macos_refuses_the_address_space_limit_before_exec runs instead")]
async fn s7_the_launch_recipe() {
    let runner = runner();
    let request = with_deadline(ENDLESS, Duration::from_millis(2000));
    let os = request.limits.os();
    let running = runner.start(&request, os).await.unwrap();
    let pid = running.pid();
    let finishing = tokio::spawn(running.finish());
    wait_for_exec(pid).await;
    // Past the loader, which may hold a library open, and past the runner's
    // own start, which sets SIGPIPE back to its default: running its code.
    tokio::time::sleep(Duration::from_millis(300)).await;
    let seen = recipe::observe(pid, &os);
    record("s7", seen.clone());
    finishing.abort();
    recipe::check(&seen, &os);
}

/// S8: a changed or missing runner is never started; one that cannot be
/// executed fails to launch; inherited hard limits only make it stricter.
#[tokio::test]
async fn s8_checks_and_launch_failures() {
    let dir = tempfile::tempdir().unwrap();
    let original = trusted();
    let request = request("function transform() { return 1; }");
    // One byte changed.
    let changed = dir.path().join("changed");
    let mut bytes = std::fs::read(RUNNER).unwrap();
    let middle = bytes.len() / 2;
    bytes[middle] ^= 0x01;
    std::fs::write(&changed, &bytes).unwrap();
    executable(&changed, 0o755);
    let untrusted = ProcessRunner::new(Some(Configured { path: changed, sha256: original.sha256.clone() }));
    assert!(matches!(untrusted.run(&request).await, Err(Failure::Untrusted(_))));
    // Missing.
    let missing = ProcessRunner::new(Some(Configured { path: dir.path().join("none"), sha256: original.sha256.clone() }));
    assert!(matches!(missing.run(&request).await, Err(Failure::Missing(_))));
    // Trusted bytes without the right to execute them.
    let plain = dir.path().join("plain");
    std::fs::copy(RUNNER, &plain).unwrap();
    executable(&plain, 0o644);
    let unrunnable = ProcessRunner::new(Some(Configured { path: plain.clone(), sha256: sha256_of(&plain) }));
    let launch = unrunnable.run(&request).await;
    record("s8", json!({"notExecutable": format!("{launch:?}")}));
    if cfg!(target_os = "macos") {
        // The recipe is refused before exec, so the right to execute is
        // never asked there.
        assert_eq!(launch, address_space_refused());
    } else {
        assert_eq!(launch, Err(Failure::Launch(std::io::Error::from_raw_os_error(libc::EACCES).to_string())));
    }
    assert_eq!((untrusted.launched(), missing.launched(), unrunnable.launched()), (0, 0, 0));
    lower_hard_limits().await;
}

/// S8, inherited limits: a Core whose hard limits are lower than the
/// recipe's targets starts the runner with the lower ones (min), never the
/// targets. Linux only: macOS has no /proc to read another's limits.
async fn lower_hard_limits() {
    if !cfg!(target_os = "linux") {
        record("s8-inherited", json!({"recorded": "not checked: no /proc on this platform"}));
        return;
    }
    // CPU hard 2 s (the recipe's 3 s), address space hard 3 GiB (the
    // recipe's 4 GiB for an engine of 512 MiB).
    let seen = as_intermediate_core("inherited", Some((2, 3 << 30)), |_| {}).await;
    record("s8-inherited", seen.clone());
    assert_eq!(seen["cpu"], json!([2, 2]), "{seen}");
    assert_eq!(seen["addressSpace"], json!([3u64 << 30, 3u64 << 30]), "{seen}");
}

/// S9: a run dropped ends its runner within 100 ms, reaped, its group gone.
#[tokio::test]
#[cfg_attr(target_os = "macos", ignore = "macOS refuses the recipe's RLIMIT_AS, so no runner starts there; macos_refuses_the_address_space_limit_before_exec runs instead")]
async fn s9_a_dropped_run_ends_its_runner() {
    let runner = Arc::new(runner());
    // Dropped before its request was written.
    let running = runner.start(&request(ENDLESS), Limits::default().os()).await.unwrap();
    let first = running.pid();
    wait_for_exec(first).await;
    let dropped = Instant::now();
    drop(running);
    let first_gone = until_reaped(first).await;
    // Dropped while its code runs: the task that finishes it is aborted.
    let running = runner.start(&with_deadline(ENDLESS, Duration::from_millis(2000)), Limits::default().os()).await.unwrap();
    let second = running.pid();
    let finishing = tokio::spawn(running.finish());
    wait_for_exec(second).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let aborted = Instant::now();
    finishing.abort();
    let second_gone = until_reaped(second).await;
    record("s9", json!({"droppedGoneMs": first_gone.map(|at| at.duration_since(dropped).as_millis() as u64),
                        "abortedGoneMs": second_gone.map(|at| at.duration_since(aborted).as_millis() as u64)}));
    for (gone, from) in [(first_gone, dropped), (second_gone, aborted)] {
        let gone = gone.expect("the runner was never reaped");
        assert!(gone.duration_since(from) < Duration::from_millis(100), "{:?}", gone.duration_since(from));
    }
    for pid in [first, second] {
        assert!(group_gone(pid), "the process group {pid} is still there");
    }
    assert_eq!(runner.running(), 0);
}

/// At most two runners at once; a third waits for a turn, and one dropped
/// while waiting starts nothing.
#[tokio::test]
#[cfg_attr(target_os = "macos", ignore = "macOS refuses the recipe's RLIMIT_AS, so no runner starts there; macos_refuses_the_address_space_limit_before_exec runs instead")]
async fn at_most_two_run_at_once() {
    let runner = Arc::new(runner());
    let request = with_deadline(ENDLESS, Duration::from_millis(5000));
    let os = request.limits.os();
    let mut running = Vec::new();
    for _ in 0..MAX_CONCURRENT {
        running.push(runner.start(&request, os).await.unwrap());
    }
    let third = {
        let (runner, request) = (runner.clone(), request.clone());
        tokio::spawn(async move { runner.start(&request, os).await.map(|running| running.pid()) })
    };
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!third.is_finished());
    assert_eq!((runner.running(), runner.launched()), (MAX_CONCURRENT, MAX_CONCURRENT as u64));
    // A fourth, dropped while it waits: never started.
    let fourth = {
        let (runner, request) = (runner.clone(), request.clone());
        tokio::spawn(async move { runner.start(&request, os).await.map(|_| ()) })
    };
    tokio::time::sleep(Duration::from_millis(50)).await;
    fourth.abort();
    drop(running.remove(0));
    let third = tokio::time::timeout(PATIENCE, third).await.unwrap().unwrap().unwrap();
    record("concurrency", json!({"limit": MAX_CONCURRENT, "launched": runner.launched()}));
    assert_eq!(runner.launched(), MAX_CONCURRENT as u64 + 1);
    assert!(until_reaped(third).await.is_some());
    drop(running);
    for _ in 0..100 {
        if runner.running() == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!((runner.running(), runner.launched()), (0, MAX_CONCURRENT as u64 + 1));
}

/// S10: a runner whose Core is gone ends by its own alarm, within the wall
/// time and half a second.
#[tokio::test]
#[cfg_attr(target_os = "macos", ignore = "macOS refuses the recipe's RLIMIT_AS, so no runner starts there; macos_refuses_the_address_space_limit_before_exec runs instead")]
async fn s10_an_orphaned_runner_ends_by_its_alarm() {
    let mut core = None;
    // The intermediate Core is killed as soon as it named its runner.
    let seen = as_intermediate_core("orphan", None, |pid| core = Some(pid)).await;
    let pid = seen["pid"].as_u64().unwrap() as u32;
    let wall = Duration::from_secs(seen["wallSeconds"].as_u64().unwrap());
    // The intermediate read the clock before it started the runner, so the
    // runner's age is at most what is measured from then.
    let before_start = Duration::from_millis(seen["beforeStartUnixMs"].as_u64().unwrap());
    let alive_after_core = ended(pid).is_none();
    let ended_at = until_ended(pid, wall + Duration::from_secs(3)).await.map(|_| unix_now());
    let age = ended_at.map(|ended| ended.saturating_sub(before_start));
    record("s10", json!({"core": core, "runner": pid, "wallSeconds": wall.as_secs(), "aliveAfterCore": alive_after_core,
                        "endedAfterStartMs": age.map(|age| age.as_millis() as u64)}));
    assert!(alive_after_core, "the runner ended with its Core, not by its alarm");
    let age = age.expect("the orphaned runner did not end");
    assert!(age <= wall + Duration::from_millis(500), "it ended {age:?} after it started");
}

/// What every start comes to on macOS: the recipe's address space limit
/// refused with EINVAL, and so no exec.
fn address_space_refused() -> Result<String, Failure> {
    Err(Failure::Launch(format!("limiting the address space failed: {}", std::io::Error::from_raw_os_error(libc::EINVAL))))
}

/// macOS: XNU refuses the recipe's RLIMIT_AS (EINVAL), so neither the
/// runner nor a stand-in that would leave a mark is ever executed, and no
/// process is counted. Runs by default: if macOS ever starts the runner,
/// this fails, and the tests ignored on macOS are to run there again.
#[cfg(target_os = "macos")]
#[tokio::test]
async fn macos_refuses_the_address_space_limit_before_exec() {
    let runner = runner();
    let result = runner.run(&request("function transform(input) { return input; }")).await;
    let dir = tempfile::tempdir().unwrap();
    let mark = dir.path().join("executed");
    let script = dir.path().join("marker");
    std::fs::write(&script, format!("#!/bin/sh\n: > '{}'\n", mark.display())).unwrap();
    executable(&script, 0o755);
    let marker = ProcessRunner::new(Some(Configured { path: script.clone(), sha256: sha256_of(&script) }));
    let marked = marker.run(&request(ENDLESS)).await;
    record("macos-address-space", json!({"runner": format!("{result:?}"), "marker": format!("{marked:?}"),
                                         "launched": [runner.launched(), marker.launched()], "executed": mark.exists()}));
    assert_eq!(result, address_space_refused());
    assert_eq!(marked, address_space_refused());
    assert_eq!((runner.launched(), marker.launched()), (0, 0));
    assert_eq!((runner.running(), marker.running()), (0, 0));
    assert!(!mark.exists(), "the stand-in was executed");
}

/// The role a copy of this test binary plays as an intermediate Core
/// (S8, S10), when `YUZUNO_TEST_RUNNER_ROLE` names one.
#[test]
#[ignore = "run by s8 and s10 as an intermediate Core"]
fn intermediate() {
    let Ok(role) = std::env::var(ROLE) else { return };
    let out = PathBuf::from(std::env::var(ROLE_OUT).unwrap());
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    runtime.block_on(async move {
        let runner = runner();
        match role.as_str() {
            "inherited" => {
                let request = Request { limits: Limits { memory_bytes: 512 << 20, ..Limits::default() }, ..request(ENDLESS) };
                let os = request.limits.os();
                assert_eq!((os.address_space, os.cpu_seconds), (4 << 30, (2, 3)));
                let running = runner.start(&request, os).await.unwrap();
                let pid = running.pid();
                wait_for_exec(pid).await;
                let seen = recipe::limits_of(pid);
                std::fs::write(&out, seen.to_string()).unwrap();
            }
            "orphan" => {
                // An engine deadline of 60 s and CPU of 30 s: only the wall
                // alarm (2 s) can end it once this Core is gone.
                let request = with_deadline(ENDLESS, Duration::from_secs(60));
                let os = OsLimits { cpu_seconds: (30, 31), wall_seconds: 2, ..Limits::default().os() };
                let before_start = unix_now();
                let running = runner.start(&request, os).await.unwrap();
                let pid = running.pid();
                let _finishing = tokio::spawn(running.finish());
                wait_for_exec(pid).await;
                // Running its code, not waiting for its request.
                tokio::time::sleep(Duration::from_millis(200)).await;
                std::fs::write(&out, json!({"pid": pid, "wallSeconds": os.wall_seconds, "beforeStartUnixMs": before_start.as_millis() as u64}).to_string()).unwrap();
                tokio::time::sleep(PATIENCE).await;
            }
            "peak-bomb" | "peak-wide" => {
                // The bomb is this Core's only child: once reaped, the
                // children's maximum RSS is the runner's own peak.
                let result = if role == "peak-bomb" {
                    runner.run(&request(BOMB)).await
                } else {
                    runner.start(&wide(BOMB), Limits::default().os()).await.unwrap().finish().await
                };
                let seen = json!({"result": format!("{result:?}"), "peakKiB": children_peak_kib(),
                                  "peakIs": "ru_maxrss of getrusage(RUSAGE_CHILDREN)"});
                std::fs::write(&out, seen.to_string()).unwrap();
            }
            other => panic!("no role {other}"),
        }
    });
}

/// Runs this test binary's `intermediate` as a Core of its own, with these
/// hard limits (CPU seconds, address space), and returns what it wrote.
/// `named` is called with its process ID once it wrote, and then it is
/// killed.
async fn as_intermediate_core(role: &str, hard: Option<(u64, u64)>, named: impl FnOnce(u32)) -> Value {
    let dir = tempfile::tempdir().unwrap();
    let out = dir.path().join("seen.json");
    let mut command = tokio::process::Command::new(std::env::current_exe().unwrap());
    command
        .args(["--exact", "intermediate", "--ignored", "--test-threads=1", "--nocapture"])
        .env(ROLE, role)
        .env(ROLE_OUT, &out)
        .kill_on_drop(true);
    if let Some((cpu, address_space)) = hard {
        recipe::lower_hard(&mut command, cpu, address_space);
    }
    let mut core = command.spawn().unwrap();
    let deadline = Instant::now() + PATIENCE;
    let seen = loop {
        if let Ok(text) = std::fs::read_to_string(&out) {
            if let Ok(seen) = serde_json::from_str::<Value>(&text) {
                break seen;
            }
        }
        if let Ok(Some(status)) = core.try_wait() {
            panic!("the intermediate Core ended {status} before it wrote");
        }
        assert!(Instant::now() < deadline, "the intermediate Core wrote nothing");
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    named(core.id().unwrap());
    let _ = core.start_kill();
    let _ = core.wait().await;
    seen
}

fn unix_now() -> Duration {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap()
}

fn executable(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
}

/// The largest maximum RSS of this process's reaped children, in KiB.
fn children_peak_kib() -> u64 {
    // SAFETY: getrusage writes only the struct it is given.
    let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
    assert_eq!(unsafe { libc::getrusage(libc::RUSAGE_CHILDREN, &mut usage) }, 0);
    let max = usage.ru_maxrss as u64;
    // Kilobytes on Linux, bytes on macOS.
    if cfg!(target_os = "macos") { max / 1024 } else { max }
}

#[cfg(target_os = "linux")]
fn status_kib(pid: u32, field: &str) -> Option<u64> {
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    let line = status.lines().find(|line| line.starts_with(field))?;
    line.split_whitespace().nth(1)?.parse().ok()
}

#[cfg(target_os = "linux")]
fn rss_kib(pid: u32) -> u64 {
    status_kib(pid, "VmRSS:").unwrap()
}

#[cfg(not(target_os = "linux"))]
fn ps(pid: u32, field: &str) -> Option<String> {
    let out = std::process::Command::new("/bin/ps").args(["-o", &format!("{field}="), "-p", &pid.to_string()]).output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    (!text.is_empty()).then_some(text)
}

#[cfg(not(target_os = "linux"))]
fn rss_kib(pid: u32) -> u64 {
    ps(pid, "rss").and_then(|rss| rss.parse().ok()).unwrap()
}

/// Waits until the runner `pid` has replaced the fork it started as. The
/// runtime's spawn returns only once exec succeeded; on Linux this checks
/// it again by /proc/<pid>/exe.
#[cfg(not(target_os = "linux"))]
async fn wait_for_exec(_: u32) {}

#[cfg(target_os = "linux")]
async fn wait_for_exec(pid: u32) {
    let runner = std::fs::canonicalize(RUNNER).unwrap();
    let deadline = Instant::now() + PATIENCE;
    loop {
        if exec_of(pid).is_some_and(|exe| exe == runner) {
            return;
        }
        assert!(Instant::now() < deadline, "{pid} never became the runner");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

#[cfg(target_os = "linux")]
fn exec_of(pid: u32) -> Option<PathBuf> {
    std::fs::read_link(format!("/proc/{pid}/exe")).ok()
}

/// The state of a process: None once it is gone, 'Z' while a zombie.
#[cfg(target_os = "linux")]
fn state(pid: u32) -> Option<char> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    stat.rsplit_once(')')?.1.trim_start().chars().next()
}

#[cfg(not(target_os = "linux"))]
fn state(pid: u32) -> Option<char> {
    ps(pid, "stat")?.chars().next()
}

/// When an orphan ended (gone, or a zombie its new parent has yet to reap).
fn ended(pid: u32) -> Option<Instant> {
    matches!(state(pid), None | Some('Z')).then(Instant::now)
}

async fn until_ended(pid: u32, within: Duration) -> Option<Instant> {
    let deadline = Instant::now() + within;
    while Instant::now() < deadline {
        if let Some(at) = ended(pid) {
            return Some(at);
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    None
}

/// When this process's own child `pid` was reaped: not even a zombie left.
async fn until_reaped(pid: u32) -> Option<Instant> {
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if state(pid).is_none() {
            return Some(Instant::now());
        }
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    None
}

fn group_gone(pid: u32) -> bool {
    let group = rustix::process::Pid::from_raw(pid as i32).unwrap();
    rustix::process::test_kill_process_group(group) == Err(rustix::io::Errno::SRCH)
}

mod signal {
    pub const XCPU: i32 = rustix::process::Signal::XCPU.as_raw();
}

/// What S7 reads of a runner, and what it holds it to.
#[cfg(target_os = "linux")]
mod recipe {
    use super::*;

    /// (the name in /proc/<pid>/limits, the recipe's soft and hard target).
    fn targets(os: &OsLimits) -> [(&'static str, u64, u64); 6] {
        [
            ("Max address space", os.address_space, os.address_space),
            ("Max cpu time", os.cpu_seconds.0, os.cpu_seconds.1),
            ("Max open files", 8, 8),
            ("Max file size", 0, 0),
            ("Max core file size", 0, 0),
            ("Max processes", 0, 0),
        ]
    }

    fn limits(pid: &str) -> Vec<(String, u64, u64)> {
        let text = std::fs::read_to_string(format!("/proc/{pid}/limits")).unwrap();
        let value = |text: &str| if text == "unlimited" { u64::MAX } else { text.parse().unwrap() };
        text.lines()
            .skip(1)
            .filter_map(|line| {
                let columns: Vec<&str> = line.split("  ").map(str::trim).filter(|c| !c.is_empty()).collect();
                (columns.len() >= 3).then(|| (columns[0].to_owned(), value(columns[1]), value(columns[2])))
            })
            .collect()
    }

    fn limit(rows: &[(String, u64, u64)], name: &str) -> (u64, u64) {
        rows.iter().find(|row| row.0 == name).map(|row| (row.1, row.2)).unwrap()
    }

    fn status(pid: u32) -> std::collections::BTreeMap<String, String> {
        std::fs::read_to_string(format!("/proc/{pid}/status"))
            .unwrap()
            .lines()
            .filter_map(|line| line.split_once(':').map(|(k, v)| (k.to_owned(), v.trim().to_owned())))
            .collect()
    }

    /// Fields of /proc/<pid>/stat after the command: index 0 is field 3.
    fn stat(pid: u32) -> Vec<String> {
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap();
        stat.rsplit_once(')').unwrap().1.split_whitespace().map(str::to_owned).collect()
    }

    pub fn limits_of(pid: u32) -> Value {
        let rows = limits(&pid.to_string());
        let (cpu, address_space) = (limit(&rows, "Max cpu time"), limit(&rows, "Max address space"));
        json!({"cpu": [cpu.0, cpu.1], "addressSpace": [address_space.0, address_space.1]})
    }

    pub fn observe(pid: u32, os: &OsLimits) -> Value {
        let rows = limits(&pid.to_string());
        let own = limits("self");
        let mut fds: Vec<String> = std::fs::read_dir(format!("/proc/{pid}/fd"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        fds.sort_by_key(|fd| fd.parse::<u64>().unwrap_or(u64::MAX));
        let status = status(pid);
        let stat = stat(pid);
        let own_nice: i64 = super::recipe::stat(std::process::id())[16].parse().unwrap();
        json!({
            "limits": targets(os).iter().map(|&(name, soft, hard)| {
                let inherited = limit(&own, name).1;
                let want_hard = hard.min(inherited);
                json!({"name": name, "got": limit(&rows, name), "want": [soft.min(want_hard), want_hard], "coreHard": inherited})
            }).collect::<Vec<_>>(),
            "fds": fds,
            "environBytes": std::fs::read(format!("/proc/{pid}/environ")).unwrap().len(),
            "cwd": std::fs::read_link(format!("/proc/{pid}/cwd")).unwrap(),
            "pid": pid,
            "pgid": stat[2].parse::<u32>().unwrap(),
            "sid": stat[3].parse::<u32>().unwrap(),
            "ttyNr": stat[4].parse::<i64>().unwrap(),
            "nice": stat[16].parse::<i64>().unwrap(),
            "coreNice": own_nice,
            "sigIgn": status["SigIgn"],
            "sigBlk": status["SigBlk"],
            "noNewPrivs": status["NoNewPrivs"],
            "threads": status["Threads"],
            "oomScoreAdj": std::fs::read_to_string(format!("/proc/{pid}/oom_score_adj")).unwrap().trim(),
            // Recorded, never a pass condition: the environment's, not the recipe's.
            "seccomp": status.get("Seccomp"),
            "cgroup": std::fs::read_to_string(format!("/proc/{pid}/cgroup")).unwrap().trim(),
        })
    }

    pub fn check(seen: &Value, _os: &OsLimits) {
        for row in seen["limits"].as_array().unwrap() {
            assert_eq!(row["got"], row["want"], "{row}");
        }
        assert_eq!(seen["fds"], json!(["0", "1", "2"]));
        assert_eq!(seen["environBytes"], 0);
        assert_eq!(seen["cwd"], "/");
        assert_eq!(seen["pgid"], seen["pid"]);
        assert_eq!(seen["nice"], json!(seen["coreNice"].as_i64().unwrap().max(10)));
        assert_eq!((&seen["sigIgn"], &seen["sigBlk"]), (&json!("0000000000000000"), &json!("0000000000000000")));
        assert_eq!(seen["noNewPrivs"], "1");
        assert_eq!(seen["threads"], "1");
        assert_eq!(seen["oomScoreAdj"], "1000");
    }

    /// The intermediate Core of S8 starts with these hard (and soft) limits.
    pub fn lower_hard(command: &mut tokio::process::Command, cpu: u64, address_space: u64) {
        // SAFETY: setrlimit only, between fork and exec of a test's child.
        unsafe {
            command.pre_exec(move || {
                for (resource, value) in [(libc::RLIMIT_CPU, cpu), (libc::RLIMIT_AS, address_space)] {
                    let limit = libc::rlimit { rlim_cur: value, rlim_max: value };
                    if libc::setrlimit(resource, &limit) != 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                }
                Ok(())
            });
        }
    }
}

/// macOS: what `ps` and `lsof` show; the limits, environment and signals
/// are not read here (no /proc), and recorded as not checked.
#[cfg(not(target_os = "linux"))]
mod recipe {
    use super::*;

    pub fn limits_of(_: u32) -> Value {
        json!({"recorded": "not checked: no /proc on this platform"})
    }

    pub fn observe(pid: u32, _: &OsLimits) -> Value {
        let fds = std::process::Command::new("/usr/sbin/lsof")
            .args(["-a", "-p", &pid.to_string(), "-F", "f"])
            .output()
            .ok()
            .map(|out| {
                let mut fds: Vec<String> = String::from_utf8_lossy(&out.stdout)
                    .lines()
                    .filter_map(|line| line.strip_prefix('f'))
                    .filter(|fd| fd.parse::<u64>().is_ok())
                    .map(str::to_owned)
                    .collect();
                fds.sort_by_key(|fd| fd.parse::<u64>().unwrap());
                fds
            });
        json!({
            "pid": pid,
            "pgid": ps(pid, "pgid").and_then(|pgid| pgid.parse::<u32>().ok()),
            "nice": ps(pid, "nice").and_then(|nice| nice.parse::<i64>().ok()),
            "coreNice": ps(std::process::id(), "nice").and_then(|nice| nice.parse::<i64>().ok()),
            "fds": fds,
            "notChecked": ["limits", "environment", "signals", "no new privileges (Linux)", "OOM score (Linux)"],
        })
    }

    pub fn check(seen: &Value, _: &OsLimits) {
        assert_eq!(seen["pgid"], seen["pid"]);
        assert_eq!(seen["nice"], json!(seen["coreNice"].as_i64().unwrap().max(10)));
        if !seen["fds"].is_null() {
            assert_eq!(seen["fds"], json!(["0", "1", "2"]));
        }
    }

    pub fn lower_hard(_: &mut tokio::process::Command, _: u64, _: u64) {}
}
