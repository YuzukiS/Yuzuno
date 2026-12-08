//! A Claude bridge's I/O: its reader, writer and stderr drain as three tasks
//! under one supervisor (`run`). Besides ending as before (`Bridge::close`,
//! the bridge's own exit), the supervisor can stop them for a Core update
//! (YN-266): reading stops on a line boundary (`pause_reading`), what is
//! queued is written and the pipes, the bytes read but not yet taken as a
//! line, the request numbering and the diagnostics are handed over
//! (`park`), with the bridge process left running. A bridge kept that way
//! is started again from what was handed over (`run` with `Owner::Adopted`),
//! in this Core after an update that did not proceed, or in the next one.
use crate::{
    backlog::EventSender,
    claude::Rejected,
    rpc::{Lines, OutcomeUnknown},
    updates::state::ProcessIdentity,
};
use anyhow::{anyhow, Context, Result};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::Arc,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    net::unix::pipe,
    sync::{mpsc, oneshot, watch, Mutex},
    task::JoinHandle,
    time::{timeout, Duration},
};

pub(crate) type Reply = oneshot::Sender<Result<Value>>;
pub(crate) type Pending = Arc<Mutex<HashMap<u64, Reply>>>;

/// How long a bridge has to end on its own once its input closes: the SDK
/// closes its CLI and awaits its exit (claude.rs, before YN-266).
const GRACE: Duration = Duration::from_secs(8);
/// How often an adopted bridge, which is not this Core's child, is looked at
/// while it ends.
const EXIT_POLL: Duration = Duration::from_millis(50);

/// A bridge's three pipes and the bytes of its output read but not yet
/// taken as a line.
pub(crate) struct Io {
    pub(crate) stdin: pipe::Sender,
    pub(crate) stdout: pipe::Receiver,
    pub(crate) stderr: pipe::Receiver,
    pub(crate) residual: Vec<u8>,
}

impl Io {
    /// The pipes as plain descriptors (stdin, stdout, stderr), to hand over
    /// in a Core update, with the bytes read but not yet taken.
    pub(crate) fn into_fds(self) -> Result<([std::os::fd::OwnedFd; 3], Vec<u8>)> {
        Ok((
            [self.stdin.into_blocking_fd()?, self.stdout.into_blocking_fd()?, self.stderr.into_blocking_fd()?],
            self.residual,
        ))
    }

    /// `into_fds` again: a bridge's pipes as this Core reads and writes them.
    pub(crate) fn from_fds([stdin, stdout, stderr]: [std::os::fd::OwnedFd; 3], residual: Vec<u8>) -> Result<Self> {
        Ok(Self {
            stdin: pipe::Sender::from_owned_fd(stdin).context("Claude bridge stdin is not a pipe this Core can write")?,
            stdout: pipe::Receiver::from_owned_fd(stdout).context("Claude bridge stdout is not a pipe this Core can read")?,
            stderr: pipe::Receiver::from_owned_fd(stderr).context("Claude bridge stderr is not a pipe this Core can read")?,
            residual,
        })
    }

    /// A child's pipes, as `Command::spawn` made them.
    pub(crate) fn of_child(child: &mut tokio::process::Child) -> Result<Self> {
        let stdin = child.stdin.take().context("Claude bridge stdin 不可用")?;
        let stdout = child.stdout.take().context("Claude bridge stdout 不可用")?;
        let stderr = child.stderr.take().context("Claude bridge stderr 不可用")?;
        Ok(Self {
            stdin: pipe::Sender::from_owned_fd(stdin.into_owned_fd()?)?,
            stdout: pipe::Receiver::from_owned_fd(stdout.into_owned_fd()?)?,
            stderr: pipe::Receiver::from_owned_fd(stderr.into_owned_fd()?)?,
            residual: vec![],
        })
    }
}

/// Who answers for the bridge process.
pub(crate) enum Owner {
    /// This Core started it: it is waited for, and killed when dropped.
    Child(tokio::process::Child),
    /// An earlier Core started it and handed it over in an update: it is
    /// not this Core's child, so it is known by its identity, signalled
    /// only while that identity is still its own, and reaped by the system.
    Adopted(ProcessIdentity),
}

impl Owner {
    pub(crate) fn pid(&self) -> Option<u32> {
        match self {
            Self::Child(child) => child.id(),
            Self::Adopted(process) => Some(process.pid),
        }
    }

    /// Whether it exited within `limit`.
    async fn exits_within(&mut self, limit: Duration) -> bool {
        match self {
            Self::Child(child) => matches!(timeout(limit, child.wait()).await, Ok(Ok(_))),
            Self::Adopted(process) => timeout(limit, async {
                while process.alive() {
                    tokio::time::sleep(EXIT_POLL).await;
                }
            })
            .await
            .is_ok(),
        }
    }

    async fn kill(&mut self) {
        match self {
            Self::Child(child) => {
                let _ = child.kill().await;
                let _ = child.wait().await;
            }
            Self::Adopted(process) => {
                kill_adopted(process);
                let _ = self.exits_within(GRACE).await;
            }
        }
    }
}

/// SIGKILL to an adopted bridge, only while it is still that process: a
/// pidfd is taken first, so the identity checked after is the signalled
/// process's even if the PID were reused in between.
fn kill_adopted(process: &ProcessIdentity) {
    #[cfg(target_os = "linux")]
    {
        use rustix::process::{pidfd_open, pidfd_send_signal, Pid, PidfdFlags, Signal};
        let Some(pid) = Pid::from_raw(process.pid as i32) else { return };
        let Ok(pidfd) = pidfd_open(pid, PidfdFlags::empty()) else { return };
        if process.alive() {
            let _ = pidfd_send_signal(&pidfd, Signal::KILL);
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = process;
}

/// What a parked bridge hands over (YN-266).
pub(crate) struct Parked {
    pub(crate) io: Io,
    pub(crate) owner: Owner,
    /// The next request number its Core would have used.
    pub(crate) next: u64,
    /// The end of its stderr, as `Bridge::diagnostics` keeps it.
    pub(crate) diagnostics: String,
    pub(crate) events: EventSender,
}

pub(crate) enum Control {
    /// Stop reading at the next line boundary; what was read and not yet
    /// taken stays for `Park` or `ResumeReading`.
    PauseReading(oneshot::Sender<Result<()>>),
    ResumeReading(oneshot::Sender<Result<()>>),
    /// After PauseReading: write what is queued, stop draining stderr and
    /// hand everything over. The supervisor ends without ending the bridge.
    Park(oneshot::Sender<Result<Parked>>),
}

/// What the supervisor shares with `Bridge`.
pub(crate) struct Handles {
    pub(crate) tx: mpsc::Sender<Value>,
    pub(crate) pending: Pending,
    pub(crate) shutdown: watch::Sender<bool>,
    pub(crate) stopped: watch::Receiver<Option<bool>>,
    pub(crate) diagnostics: Arc<std::sync::Mutex<String>>,
    pub(crate) stderr_closed: watch::Receiver<bool>,
    pub(crate) control: mpsc::Sender<Control>,
    pub(crate) pid: Option<u32>,
}

enum ReadEnd {
    Closed(Result<()>),
    Paused(pipe::Receiver, Lines),
}

enum WriteEnd {
    Closed(Result<()>),
    Parked(pipe::Sender),
}

/// Starts the bridge's I/O. `kept` is the stderr tail it already had (from
/// a `Parked`, else empty).
pub(crate) fn run(events: EventSender, io: Io, owner: Owner, kept: String) -> Handles {
    let Io { stdin, stdout, stderr, residual } = io;
    let pid = owner.pid();
    let diagnostics = Arc::new(std::sync::Mutex::new(kept));
    let (stderr_closed_tx, stderr_closed) = watch::channel(false);
    let (tx, rx) = mpsc::channel::<Value>(128);
    let (shutdown, mut shutdown_rx) = watch::channel(false);
    let (stopped_tx, stopped) = watch::channel(None);
    let (control, mut control_rx) = mpsc::channel(4);
    let pending: Pending = Arc::default();
    let handles = Handles {
        tx,
        pending: pending.clone(),
        shutdown,
        stopped,
        diagnostics: diagnostics.clone(),
        stderr_closed,
        control,
        pid,
    };
    let (park_stderr, stderr_parked) = oneshot::channel();
    let mut stderr_task = tokio::spawn(drain_diagnostics(stderr, diagnostics.clone(), stderr_parked, stderr_closed_tx));
    let (park_writer, writer_parked) = oneshot::channel();
    let mut writer = Some(tokio::spawn(write(stdin, rx, writer_parked)));
    let (mut pause_reader, mut reader) = start_reader(stdout, Lines::new(residual), pending.clone(), events.clone());
    tokio::spawn(async move {
        let mut owner = owner;
        let mut park_writer = Some(park_writer);
        let mut park_stderr = Some(park_stderr);
        let mut paused: Option<(pipe::Receiver, Lines)> = None;
        let outcome: Result<()> = loop {
            tokio::select! {
                end = async { reader.as_mut().expect("guarded").await }, if reader.is_some() => {
                    reader = None;
                    match end {
                        Ok(ReadEnd::Closed(result)) => break result,
                        Ok(ReadEnd::Paused(..)) => break Err(anyhow!("Claude bridge reader stopped unasked")),
                        Err(error) => break Err(anyhow!("Claude bridge reader failed: {error}")),
                    }
                }
                end = async { writer.as_mut().expect("guarded").await }, if writer.is_some() => {
                    writer = None;
                    break match end {
                        Ok(WriteEnd::Closed(result)) => result,
                        Ok(WriteEnd::Parked(_)) => Err(anyhow!("Claude bridge writer stopped unasked")),
                        Err(error) => Err(anyhow!("Claude bridge writer failed: {error}")),
                    };
                }
                _ = shutdown_rx.changed() => break Ok(()),
                Some(command) = control_rx.recv() => match command {
                    Control::PauseReading(reply) => {
                        let (Some(handle), Some(pause)) = (reader.take(), pause_reader.take()) else {
                            let _ = reply.send(Err(anyhow!("Claude bridge is not reading")));
                            continue;
                        };
                        let _ = pause.send(());
                        match handle.await {
                            Ok(ReadEnd::Paused(stdout, lines)) => {
                                paused = Some((stdout, lines));
                                let _ = reply.send(Ok(()));
                            }
                            Ok(ReadEnd::Closed(result)) => {
                                let _ = reply.send(Err(anyhow!("Claude bridge ended before its reading stopped")));
                                break result;
                            }
                            Err(error) => {
                                let _ = reply.send(Err(anyhow!("Claude bridge reader failed")));
                                break Err(anyhow!("Claude bridge reader failed: {error}"));
                            }
                        }
                    }
                    Control::ResumeReading(reply) => {
                        let Some((stdout, lines)) = paused.take() else {
                            let _ = reply.send(Err(anyhow!("Claude bridge reading is not paused")));
                            continue;
                        };
                        let (pause, handle) = start_reader(stdout, lines, pending.clone(), events.clone());
                        (pause_reader, reader) = (pause, handle);
                        let _ = reply.send(Ok(()));
                    }
                    Control::Park(reply) => {
                        let Some((stdout, lines)) = paused.take() else {
                            let _ = reply.send(Err(anyhow!("Claude bridge reading is not paused")));
                            continue;
                        };
                        if let Some(park) = park_writer.take() {
                            let _ = park.send(());
                        }
                        let Some(handle) = writer.take() else {
                            let _ = reply.send(Err(anyhow!("Claude bridge is not writing")));
                            break Err(anyhow!("Claude bridge writer ended"));
                        };
                        let stdin = match handle.await {
                            Ok(WriteEnd::Parked(stdin)) => stdin,
                            Ok(WriteEnd::Closed(result)) => {
                                let _ = reply.send(Err(anyhow!("Claude bridge input closed before it was kept")));
                                break result;
                            }
                            Err(error) => {
                                let _ = reply.send(Err(anyhow!("Claude bridge writer failed")));
                                break Err(anyhow!("Claude bridge writer failed: {error}"));
                            }
                        };
                        if let Some(park) = park_stderr.take() {
                            let _ = park.send(());
                        }
                        let stderr = match (&mut stderr_task).await {
                            Ok(Some(stderr)) => stderr,
                            // stderr ended: the bridge is exiting. Its input is
                            // still ours to close, as for any other end.
                            _ => {
                                drop(stdin);
                                let _ = reply.send(Err(anyhow!("Claude bridge diagnostics ended before it was kept")));
                                break Err(anyhow!("Claude bridge diagnostics ended"));
                            }
                        };
                        let diagnostics = diagnostics.lock().unwrap().clone();
                        let parked = Parked {
                            io: Io { stdin, stdout, stderr, residual: lines.into_residual() },
                            owner,
                            // Bridge::park fills it in: the numbering is its own.
                            next: 0,
                            diagnostics,
                            events,
                        };
                        let _ = reply.send(Ok(parked));
                        // Ends without closing anything: the bridge is kept.
                        return;
                    }
                },
            }
        };
        // Closing stdin lets the bridge close its SDK query and owned CLI:
        // the writer owns it, so it is closed once that task is gone.
        if let Some(writer) = writer {
            writer.abort();
            let _ = writer.await;
        }
        if let Some(reader) = reader {
            reader.abort();
            let _ = reader.await;
        }
        drop(paused);
        // The SDK closes its own CLI and awaits its exit. Allow that
        // cleanup to finish before claiming the runtime has stopped.
        let graceful = owner.exits_within(GRACE).await;
        if !graceful {
            owner.kill().await;
        }
        let reason = outcome
            .err()
            .map(|e| e.to_string())
            .unwrap_or_else(|| "Claude SDK 连接已结束".into());
        for (_, sender) in pending.lock().await.drain() {
            let _ = sender.send(Err(OutcomeUnknown(reason.clone()).into()));
        }
        let _ = events
            .send(json!({"type":"disconnected","error":reason}))
            .await;
        let _ = stopped_tx.send(Some(graceful));
    });
    handles
}

fn start_reader(stdout: pipe::Receiver, lines: Lines, pending: Pending, events: EventSender) -> (Option<oneshot::Sender<()>>, Option<JoinHandle<ReadEnd>>) {
    let (pause, paused) = oneshot::channel();
    (Some(pause), Some(tokio::spawn(read(stdout, lines, pending, events, paused))))
}

/// Reads the bridge's messages: answers go to the requests waiting for
/// them, everything else to `events`. Stops between two lines when asked.
async fn read(mut stdout: pipe::Receiver, mut lines: Lines, pending: Pending, events: EventSender, mut pause: oneshot::Receiver<()>) -> ReadEnd {
    // A dropped sender asks nothing; the supervisor ends this task itself.
    let mut pausable = true;
    loop {
        let line = tokio::select! {
            biased;
            asked = &mut pause, if pausable => match asked {
                Ok(()) => return ReadEnd::Paused(stdout, lines),
                Err(_) => {
                    pausable = false;
                    continue;
                }
            },
            line = lines.next(&mut stdout) => line,
        };
        let line = match line {
            Ok(Some(line)) => line,
            Ok(None) => return ReadEnd::Closed(Ok(())),
            Err(error) => return ReadEnd::Closed(Err(anyhow::Error::new(error).context("Claude bridge 协议消息无法解析"))),
        };
        let (message, bytes) = match crate::rpc::parse_line(line).await {
            Ok(parsed) => parsed,
            Err(error) => return ReadEnd::Closed(Err(error.context("Claude bridge 协议消息无法解析"))),
        };
        if message["type"] == "response" {
            if let Some(id) = message["id"].as_str().and_then(|id| id.parse::<u64>().ok()) {
                if let Some(reply) = pending.lock().await.remove(&id) {
                    let result = if let Some(error) = message.get("error").filter(|v| !v.is_null()) {
                        Err(Rejected(error.as_str().or_else(|| error["message"].as_str()).unwrap_or("Claude 拒绝请求").into()).into())
                    } else {
                        Ok(message["result"].clone())
                    };
                    let _ = reply.send(result);
                }
            }
        } else if events.send_sized(message, bytes).await.is_err() {
            return ReadEnd::Closed(Err(anyhow!("Claude 事件接收器已关闭")));
        }
    }
}

/// Writes each message as one line. Asked to park, it first writes what is
/// already queued, so nothing Core sent is left behind.
async fn write(mut stdin: pipe::Sender, mut rx: mpsc::Receiver<Value>, mut park: oneshot::Receiver<()>) -> WriteEnd {
    async fn line(stdin: &mut pipe::Sender, message: &Value) -> Result<()> {
        let mut line = serde_json::to_vec(message)?;
        line.push(b'\n');
        stdin.write_all(&line).await?;
        stdin.flush().await?;
        Ok(())
    }
    let mut parkable = true;
    loop {
        tokio::select! {
            biased;
            asked = &mut park, if parkable => {
                if asked.is_err() {
                    parkable = false;
                    continue;
                }
                while let Ok(message) = rx.try_recv() {
                    if let Err(error) = line(&mut stdin, &message).await {
                        return WriteEnd::Closed(Err(error));
                    }
                }
                return WriteEnd::Parked(stdin);
            }
            message = rx.recv() => match message {
                Some(message) => {
                    if let Err(error) = line(&mut stdin, &message).await {
                        return WriteEnd::Closed(Err(error));
                    }
                }
                None => return WriteEnd::Closed(Ok(())),
            },
        }
    }
}

/// Keep the newest bytes of a stream, cut on a character boundary.
pub(crate) fn keep_tail(text: &mut String, limit: usize) {
    if text.len() > limit {
        let mut start = text.len() - limit;
        while !text.is_char_boundary(start) {
            start += 1;
        }
        text.drain(..start);
    }
}

pub(crate) const DIAGNOSTIC_BYTES: usize = 8 * 1024;

/// Bound the input as well as the retained tail: diagnostics need not contain
/// newlines, and a native process can keep stderr open for the whole session.
/// Asked to park, it gives its pipe back unread from there on; at the end of
/// stderr it says so.
pub(crate) async fn drain_diagnostics<R: AsyncRead + Unpin>(
    mut reader: R,
    sink: Arc<std::sync::Mutex<String>>,
    mut park: oneshot::Receiver<()>,
    closed: watch::Sender<bool>,
) -> Option<R> {
    let mut chunk = [0_u8; 4096];
    // Drain raw bytes continuously: a chatty CLI never blocks on a full
    // pipe, and invalid UTF-8 never closes the pipe under the bridge. Once
    // the supervisor has ended without parking, this reads to the end.
    let mut parkable = true;
    loop {
        let read = tokio::select! {
            biased;
            asked = &mut park, if parkable => match asked {
                Ok(()) => return Some(reader),
                Err(_) => {
                    parkable = false;
                    continue;
                }
            },
            read = reader.read(&mut chunk) => read,
        };
        match read {
            Ok(0) | Err(_) => break,
            Ok(count) => {
                let mut tail = sink.lock().unwrap();
                tail.push_str(&String::from_utf8_lossy(&chunk[..count]));
                keep_tail(&mut tail, DIAGNOSTIC_BYTES);
            }
        }
    }
    let _ = closed.send(true);
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn diagnostics_drain_long_output_without_newlines_before_stderr_closes() {
        let (mut writer, reader) = tokio::io::duplex(16 * 1024);
        let sink = Arc::new(std::sync::Mutex::new(String::new()));
        let (_park, parked) = oneshot::channel();
        let (closed_tx, mut closed) = watch::channel(false);
        let drain = tokio::spawn(drain_diagnostics(reader, sink.clone(), parked, closed_tx));
        let writer = tokio::spawn(async move {
            let block = [b'x'; 4096];
            for _ in 0..256 {
                writer.write_all(&block).await.unwrap();
            }
            writer.write_all(b"diagnostic tail").await.unwrap();
            writer // Keep stderr open: a newline or EOF must not be required.
        })
        .await
        .unwrap();
        timeout(Duration::from_secs(2), async {
            loop {
                if sink.lock().unwrap().ends_with("diagnostic tail") {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("diagnostic tail should be readable before EOF");
        assert!(sink.lock().unwrap().len() <= DIAGNOSTIC_BYTES);
        assert!(!*closed.borrow_and_update());
        drop(writer);
        assert!(drain.await.unwrap().is_none());
        assert!(*closed.borrow());
    }

    #[tokio::test]
    async fn a_dropped_park_signal_keeps_diagnostics_draining_to_the_end() {
        let (mut writer, reader) = tokio::io::duplex(1024);
        let sink = Arc::new(std::sync::Mutex::new(String::new()));
        let (park, parked) = oneshot::channel::<()>();
        let (closed_tx, _closed) = watch::channel(false);
        let drain = tokio::spawn(drain_diagnostics(reader, sink.clone(), parked, closed_tx));
        drop(park);
        writer.write_all(b"after the supervisor ended").await.unwrap();
        drop(writer);
        assert!(drain.await.unwrap().is_none());
        assert_eq!(sink.lock().unwrap().as_str(), "after the supervisor ended");
    }

    #[tokio::test]
    async fn a_parked_drain_gives_its_stream_back_unread() {
        let (mut writer, reader) = tokio::io::duplex(1024);
        let sink = Arc::new(std::sync::Mutex::new(String::new()));
        let (park, parked) = oneshot::channel();
        let (closed_tx, closed) = watch::channel(false);
        let drain = tokio::spawn(drain_diagnostics(reader, sink.clone(), parked, closed_tx));
        writer.write_all(b"before").await.unwrap();
        timeout(Duration::from_secs(2), async {
            while sink.lock().unwrap().as_str() != "before" {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        park.send(()).unwrap();
        let mut reader = drain.await.unwrap().expect("the stream is given back");
        writer.write_all(b"after").await.unwrap();
        let mut rest = [0_u8; 5];
        reader.read_exact(&mut rest).await.unwrap();
        assert_eq!(&rest, b"after");
        assert_eq!(sink.lock().unwrap().as_str(), "before");
        assert!(!*closed.borrow());
    }

    /// A stand-in bridge: answers each request with its op, its number and
    /// how many lines it has read; `emit` also sends an event and the start
    /// of another, whose end `finish` sends. Ends at the end of its input.
    const STAND_IN: &str = r#"
import sys, json
sys.stderr.write("stderr-before\n"); sys.stderr.flush()
seen = 0
for line in sys.stdin:
    seen += 1
    m = json.loads(line)
    reply = json.dumps({"type":"response","id":m["id"],"result":{"op":m["op"],"id":m["id"],"seen":seen}}) + "\n"
    if m["op"] == "emit":
        sys.stdout.write(reply + json.dumps({"type":"event","n":1}) + "\n" + '{"type":"event","n":')
    elif m["op"] == "finish":
        sys.stdout.write('2}\n' + reply)
    else:
        sys.stdout.write(reply)
    sys.stdout.flush()
"#;

    fn stand_in() -> (crate::claude::BridgeHandle, mpsc::Receiver<Value>, u32) {
        let mut child = tokio::process::Command::new("python3")
            .args(["-I", "-c", STAND_IN])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .expect("python3 runs the stand-in bridge");
        let pid = child.id().unwrap();
        let io = Io::of_child(&mut child).unwrap();
        let (tx, rx) = mpsc::channel(16);
        (crate::claude::Bridge::start(tx.into(), io, Owner::Child(child), 1, String::new()), rx, pid)
    }

    async fn event(rx: &mut mpsc::Receiver<Value>) -> Value {
        timeout(Duration::from_secs(10), rx.recv()).await.expect("an event in time").expect("the queue is open")
    }

    /// A parked bridge runs on: its process is not ended, a line it had
    /// begun is handed on with its pipes and completed after, its requests
    /// keep their numbering, and its stderr tail goes with it. Taken over
    /// under another Bridge (here, as the next Core takes it over after an
    /// update), it answers there and ends as any bridge ends.
    #[tokio::test]
    async fn a_parked_bridge_runs_on_and_is_taken_over_where_it_stopped() {
        let (bridge, mut events, pid) = stand_in();
        assert_eq!(bridge.request(json!({"op":"status"})).await.unwrap()["id"], "1");
        assert_eq!(bridge.request(json!({"op":"emit"})).await.unwrap()["id"], "2");
        assert_eq!(event(&mut events).await["n"], 1);
        timeout(Duration::from_secs(5), async {
            while !bridge.diagnostics_tail().contains("stderr-before") {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        bridge.pause_reading().await.unwrap();
        // Paused, it cannot be paused again; resumed, it reads again.
        assert!(bridge.pause_reading().await.is_err());
        bridge.resume_reading().await.unwrap();
        bridge.pause_reading().await.unwrap();
        let parked = bridge.park().await.unwrap();
        assert_eq!(parked.next, 3);
        assert_eq!(parked.io.residual, br#"{"type":"event","n":"#);
        assert!(parked.diagnostics.contains("stderr-before"));
        // The old Bridge sends nothing more, and its process runs on.
        assert!(bridge.request(json!({"op":"status"})).await.is_err());
        assert!(ProcessIdentity::read(pid).is_ok());
        drop(bridge);
        let Parked { io, owner, next, diagnostics, events: _ } = parked;
        let (fds, residual) = io.into_fds().unwrap();
        let io = Io::from_fds(fds, residual).unwrap();
        let (tx, mut taken) = mpsc::channel(16);
        let bridge = crate::claude::Bridge::start(tx.into(), io, owner, next, diagnostics);
        assert_eq!(bridge.request(json!({"op":"finish"})).await.unwrap()["id"], "3");
        assert_eq!(event(&mut taken).await, json!({"type":"event","n":2}));
        assert!(bridge.diagnostics_tail().contains("stderr-before"));
        bridge.close_and_wait().await.unwrap();
        assert_eq!(event(&mut taken).await["type"], "disconnected");
        assert!(ProcessIdentity::read(pid).is_err());
        // Nothing reached the first Bridge's events after it was parked.
        assert!(events.try_recv().is_err());
    }

    /// A request still unanswered keeps a bridge from being parked, and it
    /// reads on: what is waiting for an answer gets it.
    #[tokio::test]
    async fn a_bridge_waiting_for_an_answer_is_not_parked() {
        let (bridge, _events, _pid) = stand_in();
        bridge.request(json!({"op":"status"})).await.unwrap();
        bridge.pause_reading().await.unwrap();
        let waiting = tokio::spawn({
            let bridge = bridge.clone();
            async move { bridge.request(json!({"op":"status"})).await }
        });
        timeout(Duration::from_secs(5), async {
            while bridge.waiting().await == 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        assert!(bridge.park().await.is_err());
        bridge.resume_reading().await.unwrap();
        assert_eq!(waiting.await.unwrap().unwrap()["id"], "2");
        bridge.close_and_wait().await.unwrap();
    }

    async fn waiting(bridge: &crate::claude::Bridge, count: usize) {
        timeout(Duration::from_secs(5), async {
            while bridge.waiting().await != count {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("{count} request(s) waiting in time"));
    }

    /// Held for a Core update, a bridge refuses a request at once, before
    /// it is sent; one sent before keeps it from being held and gets its
    /// own answer. A request no longer waited for keeps nothing waiting, so
    /// the bridge can still be held (YN-266).
    #[tokio::test]
    async fn a_held_bridge_refuses_requests_before_they_are_sent() {
        let (bridge, _events, _pid) = stand_in();
        assert_eq!(bridge.request(json!({"op":"status"})).await.unwrap()["seen"], 1);
        bridge.pause_reading().await.unwrap();
        let sent = tokio::spawn({
            let bridge = bridge.clone();
            async move { bridge.request(json!({"op":"status"})).await }
        });
        waiting(&bridge, 1).await;
        assert!(bridge.hold().await.is_err(), "a request is waiting for its answer");
        bridge.resume_reading().await.unwrap();
        assert_eq!(sent.await.unwrap().unwrap()["id"], "2", "its own answer");

        bridge.hold().await.unwrap();
        let refused = timeout(Duration::from_secs(1), bridge.request(json!({"op":"status"})))
            .await
            .expect("refused at once")
            .unwrap_err();
        assert!(format!("{refused:#}").contains("请求未发送"), "{refused:#}");
        assert!(refused.downcast_ref::<OutcomeUnknown>().is_none(), "known not to be sent");
        bridge.release();
        let answer = bridge.request(json!({"op":"status"})).await.unwrap();
        assert_eq!(answer["id"], "3", "the refused request took no number");
        assert_eq!(answer["seen"], 3, "the bridge never read the refused request");

        bridge.pause_reading().await.unwrap();
        let given_up = tokio::spawn({
            let bridge = bridge.clone();
            async move { bridge.request(json!({"op":"status"})).await }
        });
        waiting(&bridge, 1).await;
        given_up.abort();
        assert!(given_up.await.unwrap_err().is_cancelled());
        waiting(&bridge, 0).await;
        bridge.hold().await.unwrap();
        bridge.release();
        bridge.resume_reading().await.unwrap();
        bridge.close_and_wait().await.unwrap();
    }

    #[test]
    fn diagnostics_keep_their_tail_on_a_character_boundary() {
        let mut text = "前".repeat(10);
        keep_tail(&mut text, 7);
        assert_eq!(text, "前前");
    }
}
