//! The Home widget transform runner (YN-296 phase 2, design r2 §4.4, PR 2-2).
//!
//! Core starts one per transform, with the limits of its launch recipe set
//! before exec (`widgets/runner.rs`), writes one request on stdin, closes it,
//! and reads one answer on stdout:
//!
//! ```text
//! → {"v":1,"code":"…","input":"<JSON text>","deadlineMs":500,"memoryBytes":67108864,
//!    "stackBytes":1048576,"maxOutputBytes":262144}
//! ← {"v":1,"ok":true,"output":"<JSON text>"}
//!  | {"v":1,"ok":false,"error":"deadline|memory|stack|script|output|bad_request","detail":"…"}
//! ```
//!
//! - The engine is QuickJS (rquickjs, with QuickJS's own allocator, so the
//!   memory limit holds) with its built-in objects and no I/O: QuickJS's
//!   `std` and `os` are modules of its command-line program, not of the
//!   library, and nothing here binds any. Before the code runs, the globals
//!   of timers, shared memory and the garbage collector are deleted
//!   (`REMOVED`).
//! - The code is evaluated as a script, and the `transform` it defines is
//!   called with the input as its argument. No global holds the code or the
//!   input, and the input is parsed before the code runs, by the engine's
//!   own `JSON.parse`.
//! - Pending jobs are never run: a `.then`, an `await` or an `import()`
//!   never goes on, and a Promise or thenable returned is not an output.
//! - A request out of the protocol's bounds is refused (`bad_request`)
//!   before anything is evaluated. Every answer is one line, and the
//!   runner exits 0 after it; a runner that exits without one crashed.
use rquickjs::{context::EvalOptions, Context, Ctx, Function, Object, Runtime, Value};
use serde::Deserialize;
use serde_json::json;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

const PROTOCOL: u64 = 1;
/// The longest request read: the code and the input, with room to spare
/// (the input is at most 4 MiB, `transformInputKiB`).
const MAX_REQUEST_BYTES: u64 = 16 << 20;
/// The protocol's bounds (design r2 §4.4). The engine treats a memory or
/// stack limit of 0 as none, and a stack limit over 16 MiB as none too, so
/// both have a floor and the stack a ceiling well inside the main thread's.
const MEMORY: (u64, u64) = (1 << 20, 1 << 30);
const DEADLINE_MS: (u64, u64) = (1, 60_000);
const OUTPUT: (u64, u64) = (1, 4 << 20);
const STACK: (u64, u64) = (64 << 10, 4 << 20);
/// The longest `detail` of an answer, in characters.
const DETAIL_CHARS: usize = 200;
/// Globals deleted before the code runs: a microtask queue, the clock of
/// `performance`, shared memory, and the garbage collector's callbacks.
const REMOVED: [&str; 6] =
    ["performance", "queueMicrotask", "SharedArrayBuffer", "Atomics", "FinalizationRegistry", "WeakRef"];
/// Read after the code ran: its `transform`, whether a function declaration
/// or a `let`/`const` at its top level defines it.
const FIND_TRANSFORM: &str = "typeof transform === 'function' ? transform : undefined";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    v: u64,
    code: String,
    input: String,
    deadline_ms: u64,
    memory_bytes: u64,
    stack_bytes: u64,
    max_output_bytes: u64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Kind {
    Deadline,
    Memory,
    Stack,
    Script,
    Output,
    BadRequest,
}

impl Kind {
    fn as_str(self) -> &'static str {
        match self {
            Kind::Deadline => "deadline",
            Kind::Memory => "memory",
            Kind::Stack => "stack",
            Kind::Script => "script",
            Kind::Output => "output",
            Kind::BadRequest => "bad_request",
        }
    }
}

type Failed = (Kind, String);

fn main() {
    let started = Instant::now();
    default_sigpipe();
    let answer = match read_request() {
        Ok(request) => run(&request, started),
        Err(detail) => Err((Kind::BadRequest, detail)),
    };
    let line = match answer {
        Ok(output) => json!({"v": PROTOCOL, "ok": true, "output": output}),
        Err((kind, detail)) => json!({"v": PROTOCOL, "ok": false, "error": kind.as_str(), "detail": short(&detail)}),
    };
    let mut out = std::io::stdout().lock();
    let written = writeln!(out, "{line}").and_then(|()| out.flush());
    std::process::exit(if written.is_ok() { 0 } else { 1 });
}

/// Rust's start-up ignores SIGPIPE; the runner keeps the default its
/// launch set (Core reads that it ignores no signal, design r2 §4.5).
fn default_sigpipe() {
    #[cfg(any(all(target_os = "linux", target_env = "gnu"), target_os = "macos"))]
    // SAFETY: only this thread exists; SIG_DFL installs no handler.
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_DFL);
    }
}

fn read_request() -> Result<Request, String> {
    let mut text = Vec::new();
    std::io::stdin()
        .lock()
        .take(MAX_REQUEST_BYTES + 1)
        .read_to_end(&mut text)
        .map_err(|error| format!("the request could not be read: {error}"))?;
    if text.len() as u64 > MAX_REQUEST_BYTES {
        return Err(format!("the request is over {MAX_REQUEST_BYTES} bytes"));
    }
    let request: Request =
        serde_json::from_slice(&text).map_err(|error| format!("not a request of this protocol: {error}"))?;
    if request.v != PROTOCOL {
        return Err(format!("protocol {} is not this runner's ({PROTOCOL})", request.v));
    }
    for (name, value, (low, high)) in [
        ("memoryBytes", request.memory_bytes, MEMORY),
        ("deadlineMs", request.deadline_ms, DEADLINE_MS),
        ("maxOutputBytes", request.max_output_bytes, OUTPUT),
        ("stackBytes", request.stack_bytes, STACK),
    ] {
        if !(low..=high).contains(&value) {
            return Err(format!("{name} {value} is outside {low}..={high}"));
        }
    }
    Ok(request)
}

fn run(request: &Request, started: Instant) -> Result<String, Failed> {
    let deadline = started + Duration::from_millis(request.deadline_ms);
    let runtime = Runtime::new().map_err(|error| (Kind::Memory, error.to_string()))?;
    runtime.set_memory_limit(request.memory_bytes as usize);
    runtime.set_max_stack_size(request.stack_bytes as usize);
    let interrupted = Arc::new(AtomicBool::new(false));
    let flag = interrupted.clone();
    runtime.set_interrupt_handler(Some(Box::new(move || {
        let stop = Instant::now() >= deadline;
        if stop {
            flag.store(true, Ordering::SeqCst);
        }
        stop
    })));
    let context = Context::full(&runtime).map_err(|error| (Kind::Memory, error.to_string()))?;
    // Never `runtime.execute_pending_job()`: no job a Promise queued runs.
    context.with(|ctx| {
        let failed = |error: rquickjs::Error| failure(&ctx, error, &interrupted);
        let globals = ctx.globals();
        for name in REMOVED {
            globals.remove(name).map_err(failed)?;
        }
        // The engine's own JSON, taken before the code can replace it.
        let json: Object = globals.get("JSON").map_err(failed)?;
        let parse: Function = json.get("parse").map_err(failed)?;
        let stringify: Function = json.get("stringify").map_err(failed)?;
        let input: Value = parse.call((request.input.as_str(),)).map_err(|error| match failed(error) {
            (Kind::Script, detail) => (Kind::BadRequest, format!("the input is not JSON: {detail}")),
            other => other,
        })?;
        // A script, not a module; sloppy as a browser's; its own backtrace;
        // no top-level await. EvalOptions is non-exhaustive: set field by field.
        let mut script = EvalOptions::default();
        script.global = true;
        script.strict = false;
        script.backtrace_barrier = true;
        script.promise = false;
        ctx.eval_with_options::<(), _>(request.code.as_bytes(), script).map_err(failed)?;
        let transform: Value = ctx.eval(FIND_TRANSFORM).map_err(failed)?;
        let Some(transform) = transform.as_function() else {
            return Err((Kind::Script, "the code defines no transform(input) function".into()));
        };
        let result: Value = transform.call((input,)).map_err(failed)?;
        if result.is_promise() {
            return Err((Kind::Output, "transform returned a Promise".into()));
        }
        if let Some(object) = result.as_object() {
            let then: Value = object.get("then").map_err(failed)?;
            if then.is_function() {
                return Err((Kind::Output, "transform returned a thenable".into()));
            }
        }
        let text: Value = stringify.call((result,)).map_err(|error| match failed(error) {
            (Kind::Script, detail) => (Kind::Output, format!("the output is not JSON: {detail}")),
            other => other,
        })?;
        let Some(text) = text.as_string() else {
            return Err((Kind::Output, "transform returned no JSON value".into()));
        };
        let text = text.to_string().map_err(failed)?;
        if text.len() as u64 > request.max_output_bytes {
            return Err((Kind::Output, format!("the output is {} bytes, over {}", text.len(), request.max_output_bytes)));
        }
        Ok(text)
    })
}

/// What stopped the code: the deadline once the engine was interrupted,
/// else the engine's own out-of-memory or stack errors, else the code's.
fn failure(ctx: &Ctx<'_>, error: rquickjs::Error, interrupted: &AtomicBool) -> Failed {
    if interrupted.load(Ordering::SeqCst) {
        return (Kind::Deadline, "the deadline passed".into());
    }
    let thrown = match error {
        rquickjs::Error::Exception => ctx.catch(),
        rquickjs::Error::Allocation => return (Kind::Memory, "out of memory".into()),
        other => return (Kind::Script, other.to_string()),
    };
    if interrupted.load(Ordering::SeqCst) {
        return (Kind::Deadline, "the deadline passed".into());
    }
    let (name, message) = described(&thrown);
    // Reading the error's name or message runs a getter the code may have
    // set on it, which the deadline can stop too (lead's review of #1228).
    if interrupted.load(Ordering::SeqCst) {
        return (Kind::Deadline, "the deadline passed".into());
    }
    match (name.as_str(), message.as_str()) {
        ("InternalError", "out of memory") => (Kind::Memory, message),
        ("RangeError", "Maximum call stack size exceeded") => (Kind::Stack, message),
        ("", _) => (Kind::Script, message),
        _ => (Kind::Script, format!("{name}: {message}")),
    }
}

/// An error's name and message, or a thrown value that is not an Error as
/// text; nothing the code defines is called on a primitive.
fn described(thrown: &Value<'_>) -> (String, String) {
    if let Some(exception) = thrown.as_exception() {
        let name: Option<String> = exception.get::<_, Option<String>>("name").ok().flatten();
        return (name.unwrap_or_default(), exception.message().unwrap_or_default());
    }
    if let Some(text) = thrown.as_string().and_then(|text| text.to_string().ok()) {
        return (String::new(), text);
    }
    if let Some(number) = thrown.as_number() {
        return (String::new(), number.to_string());
    }
    (String::new(), format!("a thrown {}", thrown.type_name()))
}

fn short(detail: &str) -> String {
    detail.chars().take(DETAIL_CHARS).collect()
}
