use super::{
    admission::Admission,
    api, catalog,
    controller::{Blocker, Controller, Runtime},
    package,
    state::{Launch, Layout, Phase, ReleaseRef, SessionRef},
};
use anyhow::Result;
use futures_util::{future::BoxFuture, FutureExt};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc,
};
use tower::ServiceExt;

#[derive(Default)]
struct FakeRuntime {
    busy: AtomicBool,
    flushed: AtomicUsize,
    detach_failed: AtomicBool,
    detach_hangs: AtomicBool,
    restore_failed: AtomicBool,
    restored: AtomicUsize,
    flush_failed: AtomicBool,
    /// Its Workspace's admission, for the late writer below.
    admission: std::sync::OnceLock<Arc<Admission>>,
    /// The flush (counted from 1) after which a late event-lane writer
    /// enters and ends on its own 200 ms later (YN-169); 0 for none.
    writer_on_flush: AtomicUsize,
    /// Native work shows up while detaching (YN-169).
    busy_after_detach: AtomicBool,
    /// One connected native session to detach and restore.
    session: AtomicBool,
    restored_ids: std::sync::Mutex<Vec<String>>,
    ended: AtomicUsize,
    /// The busy Agent's session is one the update keeps (YN-266).
    keep: AtomicBool,
    park_failed: AtomicBool,
    parked: AtomicUsize,
    unparked: AtomicUsize,
    /// Other work shows up once the kept session is parked.
    busy_after_park: AtomicBool,
    /// By the time it is parked, the kept session has to be waited for
    /// (an approval held, say), so it is not parked.
    waits_once_parking: AtomicBool,
    /// A remote session that rides the update on its machine (YN-280),
    /// left there at Detach until the update ends.
    rides: AtomicBool,
    left: AtomicBool,
}
impl Runtime for FakeRuntime {
    fn update_ended(&self) {
        self.ended.fetch_add(1, Ordering::SeqCst);
        self.left.store(false, Ordering::SeqCst);
    }
    fn workspace_id(&self) -> Result<String> {
        Ok("same-workspace".into())
    }
    fn blockers(&self) -> Result<Vec<Blocker>> {
        let parked = self.parked.load(Ordering::SeqCst) > 0;
        let mut blockers = vec![];
        if self.busy.load(Ordering::SeqCst) && !parked {
            blockers.push(Blocker {
                agent_id: Some("agent".into()),
                name: "Mori".into(),
                reason: "Turn is running".into(),
                handoff: self.keep.load(Ordering::SeqCst),
                rides: false,
                waits: None,
            });
        }
        if self.rides.load(Ordering::SeqCst) && !self.left.load(Ordering::SeqCst) {
            blockers.push(Blocker {
                agent_id: Some("remote".into()),
                name: "Sora".into(),
                reason: "Waiting for an approval or answer".into(),
                handoff: true,
                rides: true,
                waits: None,
            });
        }
        if self.busy_after_park.load(Ordering::SeqCst) && parked {
            blockers.push(Blocker {
                agent_id: Some("other".into()),
                name: "Kai".into(),
                reason: "Turn is running".into(),
                handoff: false,
                rides: false,
                waits: Some("dsh".into()),
            });
        }
        Ok(blockers)
    }
    fn park(&self) -> BoxFuture<'_, Result<usize>> {
        async {
            anyhow::ensure!(
                !self.park_failed.load(Ordering::SeqCst),
                "its Claude bridge is changing its session"
            );
            if self.waits_once_parking.load(Ordering::SeqCst) {
                self.keep.store(false, Ordering::SeqCst);
            }
            let kept = usize::from(self.busy.load(Ordering::SeqCst) && self.keep.load(Ordering::SeqCst));
            self.parked.store(kept, Ordering::SeqCst);
            Ok(kept)
        }
        .boxed()
    }
    fn unpark(&self) -> BoxFuture<'_, usize> {
        async {
            self.unparked.fetch_add(1, Ordering::SeqCst);
            self.parked.swap(0, Ordering::SeqCst)
        }
        .boxed()
    }
    fn handoff_write(&self, _layout: &Layout, _operation: &super::state::Operation) -> Result<usize> {
        Ok(self.parked.load(Ordering::SeqCst))
    }
    fn handoff_take(&self) -> Vec<std::os::fd::OwnedFd> {
        pipes(3 * self.parked.load(Ordering::SeqCst))
    }
    fn sessions(&self) -> Result<Vec<SessionRef>> {
        Ok(if self.session.load(Ordering::SeqCst) {
            vec![SessionRef {
                agent_id: "agent".into(),
                harness: "codex".into(),
                native_id: "thread-1".into(),
            }]
        } else {
            vec![]
        })
    }
    fn health(&self) -> Result<Value> {
        Ok(json!({"storageReady":true,"apiReady":true,"schema":2,"recordsReady":true}))
    }
    fn flush(&self) -> BoxFuture<'_, Result<()>> {
        async {
            let flush = self.flushed.fetch_add(1, Ordering::SeqCst) + 1;
            if flush == self.writer_on_flush.load(Ordering::SeqCst) {
                let writer = self.admission.get().unwrap().enter_event();
                tokio::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                    drop(writer);
                });
            }
            anyhow::ensure!(
                !self.flush_failed.load(Ordering::SeqCst),
                "injected pending record write failure"
            );
            Ok(())
        }
        .boxed()
    }
    fn detach(&self) -> BoxFuture<'_, Result<()>> {
        async {
            if self.detach_hangs.load(Ordering::SeqCst) {
                futures_util::future::pending::<()>().await;
            }
            anyhow::ensure!(
                !self.detach_failed.load(Ordering::SeqCst),
                "transport stopped but consumer did not acknowledge"
            );
            if self.busy_after_detach.load(Ordering::SeqCst) {
                self.busy.store(true, Ordering::SeqCst);
            }
            if self.rides.load(Ordering::SeqCst) {
                self.left.store(true, Ordering::SeqCst);
            }
            Ok(())
        }
        .boxed()
    }
    fn restore<'a>(&'a self, sessions: &'a [SessionRef]) -> BoxFuture<'a, Result<usize>> {
        async move {
            self.restored.fetch_add(1, Ordering::SeqCst);
            self.restored_ids
                .lock()
                .unwrap()
                .extend(sessions.iter().map(|s| s.native_id.clone()));
            anyhow::ensure!(
                !self.restore_failed.load(Ordering::SeqCst),
                "one session is unavailable"
            );
            Ok(sessions.len())
        }
        .boxed()
    }
}

#[tokio::test]
async fn cancelled_helpers_yield_to_a_new_operation_with_a_bounded_wait() {
    let f = fixture();
    let op = waiting(&f).await;
    let held = super::state::private_file(&f.layout.updates().join("helper.lock")).unwrap();
    held.lock().unwrap();
    assert!(
        super::helper::acquire_operation_lock(&f.layout, &op.id, std::time::Duration::ZERO)
            .is_err()
    );
    let release = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(75));
        drop(held);
    });
    let acquired =
        super::helper::acquire_operation_lock(&f.layout, &op.id, std::time::Duration::from_secs(2))
            .unwrap();
    release.join().unwrap();
    drop(acquired);
}

#[tokio::test]
async fn failed_final_flush_never_accepts_stop_or_changes_the_old_core_phase() {
    use super::control::{self, Command, Request};
    let f = fixture();
    let op = waiting(&f).await;
    f.layout
        .edit_operation(&op.id, |o| {
            o.phase = Phase::Flushing;
            Ok(())
        })
        .unwrap();
    f.controller.admission.try_seal(&op.id).unwrap();
    f.runtime.flush_failed.store(true, Ordering::SeqCst);
    let error = control::dispatch(
        &f.controller,
        Request {
            operation_id: op.id.clone(),
            token: op.token.clone(),
            command: Command::Stop,
        },
    )
    .await
    .unwrap_err();
    assert!(error.to_string().contains("pending record write failure"));
    assert_eq!(
        f.layout.journal().unwrap().operation.unwrap().phase,
        Phase::Flushing
    );
    assert!(!*f.controller.shutdown.borrow());
}

struct Fixture {
    _temp: tempfile::TempDir,
    controller: Arc<Controller>,
    layout: Layout,
    runtime: Arc<FakeRuntime>,
}
fn fixture() -> Fixture {
    fixture_in(|temp| temp.into())
}

/// `fixture` of a Core launched in `cwd`, given the fixture's own folder.
fn fixture_in(cwd: impl FnOnce(&std::path::Path) -> std::path::PathBuf) -> Fixture {
    let temp = tempfile::tempdir().unwrap();
    let a = package::fixture(&temp.path().join("source-a"), "a");
    let mut b = package::fixture(&temp.path().join("source-b"), "b");
    b.manifest.built_at = "2026-10-14T00:00:00Z".into();
    package::atomic_json(&b.path.join("manifest.json"), &b.manifest).unwrap();
    b.manifest_sha256 = package::sha256(&b.path.join("manifest.json")).unwrap();
    let root = temp.path().join("managed");
    catalog::register(&root, &a.path, &a.manifest_sha256, "review a", true).unwrap();
    catalog::register(&root, &b.path, &b.manifest_sha256, "review b", false).unwrap();
    let layout = Layout::open(&root).unwrap();
    let a = layout.release(&ReleaseRef::from(&a)).unwrap();
    let data = temp.path().join("data");
    std::fs::create_dir(&data).unwrap();
    drop(crate::store::Store::open(&data.join("workspace.sqlite")).unwrap());
    let runtime = Arc::new(FakeRuntime::default());
    let admission = Arc::new(Admission::default());
    runtime.admission.set(admission.clone()).ok().unwrap();
    let controller = Controller::new(
        Some(layout.clone()),
        Some(a),
        Launch {
            port: 4399,
            data_dir: data,
            cwd: cwd(temp.path()),
            codex: "fixture".into(),
        },
        runtime.clone(),
        admission,
    )
    .unwrap();
    Fixture {
        _temp: temp,
        controller,
        layout,
        runtime,
    }
}

#[tokio::test]
async fn update_probe_socket_timeout_and_verifier_spawn_keep_distinct_evidence() {
    use std::{io::{BufRead, BufReader}, os::unix::{net::UnixListener, process::CommandExt}, time::Duration};
    let f = fixture();
    let op = waiting(&f).await;
    let listener = UnixListener::bind(f.layout.socket()).unwrap();
    let (release, held) = std::sync::mpsc::channel();
    let server = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(stream);
        let mut request = String::new();
        reader.read_line(&mut request).unwrap();
        held.recv_timeout(Duration::from_secs(10)).unwrap();
    });
    let error = super::helper::call(&f.layout, &op, super::control::Command::Inspect, Duration::from_millis(50)).unwrap_err();
    release.send(()).unwrap();
    server.join().unwrap();
    let socket_io = error.downcast_ref::<std::io::Error>().unwrap();
    assert!(matches!(socket_io.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut));
    println!("socket_timeout: {error:#}; kind={:?}; errno={:?}", socket_io.kind(), socket_io.raw_os_error());
    let diagnostic = format!("{error:#}");
    assert!(diagnostic.contains(&op.id) && diagnostic.contains("Inspect") && diagnostic.contains("Timed out reading"));
    assert!(!diagnostic.contains(&op.token));

    // A read timeout does not stop Core. The same operation can still abort
    // its drain and reopen admission, using the real control handler.
    std::fs::remove_file(f.layout.socket()).unwrap();
    super::control::listen(f.controller.clone()).unwrap();
    let layout = f.layout.clone();
    tokio::task::spawn_blocking(move || super::helper::call(&layout, &op, super::control::Command::Abort, Duration::from_secs(5)))
        .await.unwrap().unwrap();
    assert!(f.controller.admission.enter_work().is_ok());
    assert!(!*f.controller.shutdown.borrow());
    let failed = f.layout.journal().unwrap().operation.unwrap();
    assert_eq!(failed.phase, Phase::Failed);
    assert!(failed.new_process.is_none());

    let mut command = std::process::Command::new("/bin/true");
    // Inject only the spawn result, without exhausting the host's process limit.
    unsafe { command.pre_exec(|| Err(std::io::Error::from_raw_os_error(rustix::io::Errno::AGAIN.raw_os_error()))); }
    let error = super::helper::run_verifier(command, Duration::from_secs(1)).unwrap_err();
    assert_eq!(error.downcast_ref::<std::io::Error>().unwrap().raw_os_error(), Some(rustix::io::Errno::AGAIN.raw_os_error()));
    println!("verifier_spawn: {error:#}");
    let diagnostic = format!("{error:#}");
    assert!(diagnostic.contains("spawn workspace records verifier"));
    assert!(!diagnostic.contains("Timed out reading"));
}

#[tokio::test]
async fn preparation_survives_request_end_without_closing_admission() {
    let f = fixture();
    let id = f.controller.prepare("b").await.unwrap();
    assert!(f.controller.admission.enter_work().is_ok());
    let mut prepared = false;
    for _ in 0..200 {
        let op = f.layout.journal().unwrap().operation.unwrap();
        assert_eq!(op.id, id);
        if op.phase == Phase::Prepared {
            prepared = true;
            break;
        }
        assert_eq!(op.phase, Phase::Preparing);
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(prepared);
    assert!(f.layout.root.join("releases/b/manifest.json").is_file());
    assert!(!f.layout.root.join("incoming/b").exists());
    assert!(f.controller.admission.enter_work().is_ok());
    let public = f.controller.status().await.unwrap();
    assert_eq!(public["preparedReleaseId"], "b");
    assert!(public["operation"].get("token").is_none());
    assert!(public["operation"].get("launch").is_none());
}

#[tokio::test]
async fn helper_launch_failure_reopens_admission_and_retry_does_not_repeat_operation() {
    let f = fixture();
    f.controller.prepare("b").await.unwrap();
    for _ in 0..200 {
        if f.layout.journal().unwrap().prepared.is_some() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let request = uuid::Uuid::new_v4().to_string();
    // Inject an unambiguous launch failure. Some process launchers execute a
    // text-only fixture through a shell, which is not an ENOENT spawn failure.
    std::fs::remove_file(f.layout.root.join("releases/a/bin/yuzuno-update-helper")).unwrap();
    assert!(f.controller.apply("b", &request).await.is_err());
    let op = f.layout.journal().unwrap().operation.unwrap();
    assert_eq!(op.phase, Phase::Failed);
    assert!(f.controller.admission.enter_work().is_ok());
    assert_eq!(f.controller.apply("b", &request).await.unwrap(), op.id);
    assert_eq!(f.layout.journal().unwrap().requests.len(), 1);
    assert!(f.controller.apply("different", &request).await.is_err());
}

#[tokio::test]
async fn api_rejects_unknown_paths_and_unprepared_apply_without_mutation() {
    let f = fixture();
    let request = axum::http::Request::builder()
        .method("POST")
        .uri("/api/updates/apply")
        .header("content-type", "application/json")
        .body(axum::body::Body::from(
            json!({"releaseId":"../outside","requestId":uuid::Uuid::new_v4().to_string()})
                .to_string(),
        ))
        .unwrap();
    let response = api::router::<()>(f.controller.clone())
        .oneshot(request)
        .await
        .unwrap();
    assert_eq!(response.status(), axum::http::StatusCode::CONFLICT);
    assert!(f.layout.journal().unwrap().operation.is_none());
    assert!(f.controller.admission.enter_work().is_ok());
    assert!(f.controller.prepare("../outside").await.is_err());
}

/// A managed Core starts only from a release packaged with its own storage
/// (`running_bundle`): what the release packager writes, as the package
/// fixture does. T-140: the session store's packages were refused at start.
#[test]
fn a_release_starts_with_the_storage_it_was_packaged_with_and_no_other() {
    let dir = tempfile::tempdir().unwrap();
    let current = package::fixture(&dir.path().join("current"), "current");
    super::helper::packaged_storage(&current.manifest).unwrap();
    let layout = super::storage::RECORD_LAYOUT;
    for (id, records) in [
        ("earlier", package::Schema { writes: layout - 1, reads_min: 0, reads_max: layout - 1 }),
        ("wider", package::Schema { writes: layout, reads_min: 0, reads_max: layout }),
    ] {
        let other = package::fixture_records(&dir.path().join(id), id, records);
        assert!(super::helper::packaged_storage(&other.manifest).is_err(), "{id}");
    }
}

/// Core finds its release by the file that runs, resolved (YN-108 M2a): a
/// path through a link to a release's `bin/yuzuno-workspace`, as macOS's
/// current_exe() can give it, is that release; a copy elsewhere is not.
#[test]
fn a_running_release_is_found_by_its_resolved_executable() {
    let f = fixture();
    let core = f.layout.root.join("releases/a/bin/yuzuno-workspace");
    let release = |path: &std::path::Path| super::helper::bundle_of(&f.layout, path).map(|bundle| bundle.manifest.release_id);
    assert_eq!(release(&core).unwrap(), "a");
    let link = f._temp.path().join("linked-core");
    std::os::unix::fs::symlink(&core, &link).unwrap();
    assert_eq!(release(&link).unwrap(), "a");
    let copy = f._temp.path().join("yuzuno-workspace");
    std::fs::copy(&core, &copy).unwrap();
    let error = format!("{:#}", release(&copy).unwrap_err());
    assert!(error.contains("outside the managed, reviewed release paths"), "{error}");
}

/// Log pruning keeps the six newest logs and, older or not, the one the
/// pruning process writes to (its stdout): that open file is told by its
/// device and inode on every Unix, where it used to be /proc/self/fd/1,
/// which macOS does not have (YN-108 M2a).
#[test]
fn log_pruning_keeps_the_log_its_process_writes_to() {
    let f = fixture();
    let updates = f.layout.updates();
    let now = std::time::SystemTime::now();
    for n in 0..8u64 {
        let log = std::fs::File::create(updates.join(format!("old-{n}.log"))).unwrap();
        log.set_modified(now - std::time::Duration::from_secs(3600 * (8 - n))).unwrap();
    }
    let logs = || {
        let mut names: Vec<String> = std::fs::read_dir(&updates).unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with("old-"))
            .collect();
        names.sort();
        names
    };
    let written = std::fs::OpenOptions::new().append(true).open(updates.join("old-0.log")).unwrap();
    super::helper::prune_logs_but(&f.layout, "op-1", &written).unwrap();
    assert_eq!(logs(), ["old-0.log", "old-2.log", "old-3.log", "old-4.log", "old-5.log", "old-6.log", "old-7.log"], "the oldest is kept while written to");
    let elsewhere = std::fs::File::open("/dev/null").unwrap();
    super::helper::prune_logs_but(&f.layout, "op-1", &elsewhere).unwrap();
    assert_eq!(logs(), ["old-2.log", "old-3.log", "old-4.log", "old-5.log", "old-6.log", "old-7.log"]);
}

#[test]
fn catalog_registration_never_replaces_an_existing_release_identity() {
    let f = fixture();
    let mut changed = package::fixture(&f._temp.path().join("changed"), "b");
    changed.manifest.notes = "Different content under the same ID".into();
    package::atomic_json(&changed.path.join("manifest.json"), &changed.manifest).unwrap();
    let hash = package::sha256(&changed.path.join("manifest.json")).unwrap();
    assert!(catalog::register(
        &f.layout.root,
        &changed.path,
        &hash,
        "another review",
        false
    )
    .is_err());
    assert!(
        catalog::register(&f.layout.root, &changed.path, &hash, "another review", true).is_err()
    );
}

#[tokio::test]
async fn accepted_requests_prevent_seal_and_cancel_reopens_work() {
    use super::control::{self, Command, Request};
    let f = fixture();
    f.controller.prepare("b").await.unwrap();
    for _ in 0..200 {
        if f.layout.journal().unwrap().prepared.is_some() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let mut op = f.layout.journal().unwrap().operation.unwrap();
    let accepted = f.controller.admission.enter_work().unwrap();
    f.layout
        .edit_operation(&op.id, |o| {
            o.phase = Phase::Waiting;
            Ok(())
        })
        .unwrap();
    f.controller.admission.begin_drain(&op.id).unwrap();
    op.phase = Phase::Waiting;
    let seal = || Request {
        operation_id: op.id.clone(),
        token: op.token.clone(),
        command: Command::Seal,
    };
    assert!(f.controller.admission.enter_work().is_err());
    assert_eq!(
        control::dispatch(&f.controller, seal()).await.unwrap()["sealed"],
        false
    );
    assert!(f.controller.admission.enter_completion().is_ok());
    f.controller.cancel(&op.id).await.unwrap();
    f.controller.cancel(&op.id).await.unwrap();
    assert!(f.controller.admission.enter_work().is_ok());
    assert!(control::dispatch(&f.controller, seal()).await.is_err());
    drop(accepted);
    assert_eq!(f.controller.admission.snapshot().in_flight, 0);
}

#[tokio::test]
async fn private_control_requires_operation_secret_before_any_transition() {
    use super::control::{self, Command, Request};
    let f = fixture();
    f.controller.prepare("b").await.unwrap();
    let op = f.layout.journal().unwrap().operation.unwrap();
    assert!(control::dispatch(
        &f.controller,
        Request {
            operation_id: op.id,
            token: "wrong".into(),
            command: Command::Seal
        }
    )
    .await
    .is_err());
    assert!(!f.controller.admission.snapshot().sealed);
    for _ in 0..200 {
        if f.layout.journal().unwrap().operation.unwrap().phase == Phase::Prepared {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    panic!("Preparation did not finish");
}

async fn prepared(f: &Fixture) -> super::state::Operation {
    f.controller.prepare("b").await.unwrap();
    for _ in 0..200 {
        if f.layout.journal().unwrap().prepared.is_some() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let op = f.layout.journal().unwrap().operation.unwrap();
    assert_eq!(op.phase, Phase::Prepared);
    op
}

async fn waiting(f: &Fixture) -> super::state::Operation {
    let op = prepared(f).await;
    f.layout
        .edit_operation(&op.id, |op| {
            op.phase = Phase::Waiting;
            Ok(())
        })
        .unwrap();
    f.controller.admission.begin_drain(&op.id).unwrap();
    f.layout.journal().unwrap().operation.unwrap()
}

#[tokio::test]
async fn partial_detach_and_failed_restore_are_visible_and_reopen_admission() {
    use super::control::{self, Command, Request};
    let f = fixture();
    let op = waiting(&f).await;
    let command = |command| Request {
        operation_id: op.id.clone(),
        token: op.token.clone(),
        command,
    };
    f.runtime.detach_failed.store(true, Ordering::SeqCst);
    assert!(control::dispatch(&f.controller, command(Command::Seal))
        .await
        .unwrap_err()
        .to_string()
        .contains("consumer"));
    assert!(f.controller.admission.snapshot().sealed);
    assert_eq!(
        f.layout.journal().unwrap().operation.unwrap().phase,
        Phase::Flushing
    );
    assert!(!*f.controller.shutdown.borrow());
    f.layout
        .edit_operation(&op.id, |op| {
            op.error = Some("original records verification failed".into());
            Ok(())
        })
        .unwrap();
    f.runtime.restore_failed.store(true, Ordering::SeqCst);
    control::dispatch(&f.controller, command(Command::Abort))
        .await
        .unwrap();
    let failed = f.layout.journal().unwrap().operation.unwrap();
    assert_eq!(failed.phase, Phase::Failed);
    let error = failed.error.unwrap();
    assert!(error.contains("Reconnect affected sessions manually"));
    assert!(error.contains("original records verification failed"));
    assert_eq!(f.runtime.restored.load(Ordering::SeqCst), 1);
    assert!(f.controller.admission.enter_work().is_ok());
    assert!(!f.controller.admission.snapshot().sealed);
}

#[tokio::test]
async fn busy_turns_and_completion_responses_prevent_native_detach() {
    use super::control::{self, Command, Request};
    let f = fixture();
    let op = waiting(&f).await;
    let command = || Request {
        operation_id: op.id.clone(),
        token: op.token.clone(),
        command: Command::Seal,
    };
    f.runtime.busy.store(true, Ordering::SeqCst);
    assert_eq!(
        control::dispatch(&f.controller, command()).await.unwrap()["sealed"],
        false
    );
    assert_eq!(f.runtime.flushed.load(Ordering::SeqCst), 0);
    let approval = f.controller.admission.enter_completion().unwrap();
    f.runtime.busy.store(false, Ordering::SeqCst);
    assert_eq!(
        control::dispatch(&f.controller, command()).await.unwrap()["sealed"],
        false
    );
    drop(approval);
    assert_eq!(
        control::dispatch(&f.controller, command()).await.unwrap()["sealed"],
        true
    );
    assert!(f.controller.admission.enter_completion().is_err());
}

#[tokio::test]
async fn cancelling_a_stalled_seal_releases_transition_and_allows_recovery() {
    use super::control::{self, Command, Request};
    let f = fixture();
    let op = waiting(&f).await;
    let command = |command| Request {
        operation_id: op.id.clone(),
        token: op.token.clone(),
        command,
    };
    f.runtime.detach_hangs.store(true, Ordering::SeqCst);
    assert!(tokio::time::timeout(
        std::time::Duration::from_millis(30),
        control::dispatch(&f.controller, command(Command::Seal))
    )
    .await
    .is_err());
    assert_eq!(
        f.layout.journal().unwrap().operation.unwrap().phase,
        Phase::Flushing
    );
    assert!(!*f.controller.shutdown.borrow());
    tokio::time::timeout(
        std::time::Duration::from_secs(1),
        control::dispatch(&f.controller, command(Command::Abort)),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        f.layout.journal().unwrap().operation.unwrap().phase,
        Phase::Failed
    );
    assert!(f.controller.admission.enter_work().is_ok());
}

#[tokio::test]
async fn expired_wait_reopens_while_busy_turn_keeps_running() {
    let f = fixture();
    let op = waiting(&f).await;
    f.runtime.busy.store(true, Ordering::SeqCst);
    f.layout
        .edit_operation(&op.id, |op| {
            op.deadline = (chrono::Utc::now() - chrono::Duration::seconds(1)).to_rfc3339();
            Ok(())
        })
        .unwrap();
    f.controller.monitor();
    for _ in 0..80 {
        if f.layout.journal().unwrap().operation.unwrap().phase == Phase::Failed {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let failed = f.layout.journal().unwrap().operation.unwrap();
    assert_eq!(failed.phase, Phase::Failed);
    assert!(failed.error.unwrap().contains("timed out"));
    assert!(f.runtime.busy.load(Ordering::SeqCst));
    assert_eq!(f.runtime.flushed.load(Ordering::SeqCst), 0);
    assert!(!*f.controller.shutdown.borrow());
    assert!(f.controller.admission.enter_work().is_ok());
}

#[tokio::test]
async fn preparation_prunes_unused_packages_and_failed_backups_do_not_accumulate() {
    let f = fixture();
    for n in 0..7 {
        std::fs::create_dir(f.layout.root.join("releases").join(format!("old-{n}"))).unwrap();
        std::fs::write(f.layout.updates().join(format!("old-{n}.log")), "old log").unwrap();
    }
    let abandoned = f
        .layout
        .root
        .join("releases")
        .join(format!(".stage-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&abandoned).unwrap();
    let op = waiting(&f).await;
    assert!(!abandoned.exists());
    assert_eq!(
        std::fs::read_dir(f.layout.root.join("releases"))
            .unwrap()
            .count(),
        3
    );
    assert!(f.layout.root.join("releases/a/manifest.json").is_file());
    assert!(f.layout.root.join("releases/b/manifest.json").is_file());
    assert_eq!(
        std::fs::read_dir(f.layout.updates())
            .unwrap()
            .filter(|entry| entry
                .as_ref()
                .unwrap()
                .path()
                .extension()
                .is_some_and(|ext| ext == "log"))
            .count(),
        6
    );
    let source = f.controller.launch.data_dir.join("workspace.sqlite");
    {
        // Discard no WAL pages: make the deliberate corruption the only source.
        let db = rusqlite::Connection::open(&source).unwrap();
        db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;")
            .unwrap();
    }
    std::fs::write(&source, "invalid fixture database").unwrap();
    assert!(super::helper::backup(&f.layout, &op).is_err());
    assert!(std::fs::read_dir(f.layout.root.join("backups"))
        .unwrap()
        .next()
        .is_none());
    assert_eq!(
        std::fs::read_to_string(source).unwrap(),
        "invalid fixture database"
    );
}

#[tokio::test]
async fn locked_backup_has_a_deadline_and_never_replaces_source_records() {
    let f = fixture();
    let op = waiting(&f).await;
    let source = f.controller.launch.data_dir.join("workspace.sqlite");
    let database = rusqlite::Connection::open(&source).unwrap();
    database.execute_batch("PRAGMA journal_mode=DELETE; CREATE TABLE sentinel(value TEXT); INSERT INTO sentinel VALUES('keep'); BEGIN EXCLUSIVE;").unwrap();
    let error =
        super::helper::backup_with_budget(&f.layout, &op, std::time::Duration::from_millis(150))
            .unwrap_err();
    assert!(error.to_string().contains("timed out"), "{error:#}");
    assert!(std::fs::read_dir(f.layout.root.join("backups"))
        .unwrap()
        .next()
        .is_none());
    database.execute_batch("COMMIT;").unwrap();
    assert_eq!(
        database
            .query_row("SELECT value FROM sentinel", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "keep"
    );
}

#[tokio::test]
async fn restarted_core_recovers_stopping_for_old_or_failed_candidate() {
    for candidate_stopped in [false, true] {
        let f = fixture();
        let op = waiting(&f).await;
        f.layout
            .edit_operation(&op.id, |op| {
                op.phase = Phase::Stopping;
                op.started_at = (chrono::Utc::now() - chrono::Duration::seconds(30)).to_rfc3339();
                op.old_process.start_ticks = 0;
                let mut stopped = op.old_process.clone();
                if candidate_stopped {
                    stopped.executable = f.layout.root.join("releases/b/bin/yuzuno-workspace");
                    op.new_process = Some(stopped.clone());
                }
                op.stopping_process = Some(stopped);
                op.helper_process = None;
                op.sessions = vec![SessionRef {
                    agent_id: "a".into(),
                    harness: "codex".into(),
                    native_id: "original".into(),
                }];
                op.total_sessions = 1;
                Ok(())
            })
            .unwrap();
        let restarted = Controller::new(
            Some(f.layout.clone()),
            f.controller.running.clone(),
            f.controller.launch.clone(),
            f.runtime.clone(),
            Arc::new(Admission::default()),
        )
        .unwrap();
        assert!(restarted.admission.enter_work().is_err());
        restarted.recover_abandoned_operation().await.unwrap();
        assert!(restarted.admission.enter_work().is_ok());
        assert_eq!(f.runtime.restored.load(Ordering::SeqCst), 1);
        let failed = f.layout.journal().unwrap().operation.unwrap();
        assert_eq!(failed.phase, Phase::Failed);
        assert_eq!(failed.recovered_sessions, 1);
        assert!(failed.error.unwrap().contains("restarted Core"));
        let pointer: ReleaseRef =
            serde_json::from_slice(&std::fs::read(f.layout.root.join("current.json")).unwrap())
                .unwrap();
        assert_eq!(pointer.release_id, "a");
    }
}

#[tokio::test]
async fn stopping_recovery_never_races_live_helper_or_stopping_process() {
    let f = fixture();
    let op = waiting(&f).await;
    let me = super::state::ProcessIdentity::read(std::process::id()).unwrap();
    f.layout
        .edit_operation(&op.id, |op| {
            op.phase = Phase::Stopping;
            op.started_at = (chrono::Utc::now() - chrono::Duration::seconds(30)).to_rfc3339();
            op.stopping_process = Some(me.clone());
            Ok(())
        })
        .unwrap();
    f.controller.recover_abandoned_operation().await.unwrap();
    assert!(f.controller.admission.enter_work().is_err());
    f.layout
        .edit_operation(&op.id, |op| {
            op.stopping_process.as_mut().unwrap().start_ticks = 0;
            op.helper_process = Some(me);
            Ok(())
        })
        .unwrap();
    f.controller.recover_abandoned_operation().await.unwrap();
    assert_eq!(f.runtime.restored.load(Ordering::SeqCst), 0);
    f.layout
        .edit_operation(&op.id, |op| {
            op.helper_process = None;
            Ok(())
        })
        .unwrap();
    let lease = super::state::private_file(&f.layout.updates().join("helper.lock")).unwrap();
    lease.lock().unwrap();
    f.controller.recover_abandoned_operation().await.unwrap();
    assert_eq!(f.runtime.restored.load(Ordering::SeqCst), 0);
    assert!(f.controller.admission.enter_work().is_err());
    drop(lease);
    f.controller.recover_abandoned_operation().await.unwrap();
    assert!(f.controller.admission.enter_work().is_ok());
}

#[test]
fn records_verifier_has_its_own_budget_and_cannot_return_a_stale_proof() {
    use std::{
        process::Command,
        time::{Duration, Instant},
    };
    let mut slow = Command::new("python3");
    slow.args([
        "-c",
        "import time; time.sleep(3.2); print('{\"recordsReady\":true}')",
    ]);
    let start = Instant::now();
    assert_eq!(
        super::helper::run_verifier(slow, Duration::from_secs(5)).unwrap()["recordsReady"],
        true
    );
    assert!(start.elapsed() > Duration::from_secs(3));
    let mut stalled = Command::new("python3");
    stalled.args(["-c", "import time; time.sleep(60)"]);
    let start = Instant::now();
    let error = super::helper::run_verifier(stalled, Duration::from_millis(100)).unwrap_err();
    assert!(error.to_string().contains("timed out"));
    assert!(start.elapsed() < Duration::from_secs(2));
    let mut invalid = Command::new("python3");
    invalid.args(["-c", "raise SystemExit('damaged payload')"]);
    assert!(super::helper::run_verifier(invalid, Duration::from_secs(2))
        .unwrap_err()
        .to_string()
        .contains("damaged payload"));
}

#[test]
fn interrupted_registration_stage_does_not_poison_the_catalog() {
    let f = fixture();
    let stage = f
        .layout
        .root
        .join("incoming")
        .join(format!(".stage-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&stage).unwrap();
    let b = package::fixture(&f._temp.path().join("source-c"), "c");
    catalog::register(
        &f.layout.root,
        &b.path,
        &b.manifest_sha256,
        "review c",
        false,
    )
    .unwrap();
    assert!(!stage.exists());
}

#[tokio::test]
async fn recovery_reopens_even_if_current_pointer_cannot_be_written() {
    let f = fixture();
    let mut op = waiting(&f).await;
    op.phase = Phase::Stopping;
    std::fs::remove_file(f.layout.root.join("current.json")).unwrap();
    std::fs::create_dir(f.layout.root.join("current.json")).unwrap();
    let error = f
        .controller
        .reopen_after_failure(&op, "Interrupted stop", std::time::Duration::from_secs(1))
        .await;
    assert!(error.is_err());
    assert!(f.controller.admission.enter_work().is_ok());
    let failed = f.layout.journal().unwrap().operation.unwrap();
    assert_eq!(failed.phase, Phase::Failed);
    assert!(failed.error.unwrap().contains("Interrupted stop"));
    assert_eq!(f.runtime.restored.load(Ordering::SeqCst), 1);
}

/// An update pauses nothing unless a Core can start where this one did
/// (T-11). With Core's launch directory missing, not a directory or not
/// enterable, apply refuses before new work pauses, saying where and why. No
/// operation begins, no helper starts, nothing stops, and the Core keeps
/// taking work.
#[tokio::test]
async fn apply_refuses_before_pausing_when_the_launch_directory_cannot_be_used() {
    use std::os::unix::fs::PermissionsExt;
    for (case, cause) in [("missing", "is missing or unreadable"), ("file", "is not a directory"), ("closed", "cannot be entered")] {
        // Root enters any directory.
        if case == "closed" && rustix::process::geteuid().is_root() {
            continue;
        }
        let f = fixture_in(|temp| temp.join(format!("launch-{case}")));
        let cwd = f.controller.launch.cwd.clone();
        match case {
            "file" => std::fs::write(&cwd, b"").unwrap(),
            "closed" => {
                std::fs::create_dir(&cwd).unwrap();
                std::fs::set_permissions(&cwd, std::fs::Permissions::from_mode(0o600)).unwrap();
            }
            _ => {}
        }
        let before = prepared(&f).await;
        let error = f.controller.apply("b", &uuid::Uuid::new_v4().to_string()).await.unwrap_err();
        let message = format!("{error:#}");
        assert!(message.starts_with("Before pausing new work") && message.contains(&format!("{} {cause}", cwd.display())), "{case}: {message}");
        let journal = f.layout.journal().unwrap();
        let op = journal.operation.unwrap();
        assert_eq!((op.id.as_str(), op.phase), (before.id.as_str(), Phase::Prepared), "{case}: no operation began");
        assert!(journal.requests.is_empty(), "{case}: the request was not taken");
        assert!(f.controller.admission.enter_work().is_ok(), "{case}: new work is still taken");
        assert!(!*f.controller.shutdown.borrow(), "{case}: nothing stopped");
        let helpers = std::fs::read_dir(f.layout.updates()).unwrap()
            .filter(|e| e.as_ref().unwrap().file_name().to_string_lossy().ends_with(".helper.log")).count();
        assert_eq!(helpers, 0, "{case}: no helper started");
        if case == "closed" {
            std::fs::set_permissions(&cwd, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
    }
}

/// The running Core stops only while a Core can still start where it did
/// (T-11). If its launch directory went away while the update waited, Stop
/// is refused, saying where and why: the Core stays Flushing and doesn't shut
/// down, and the helper's Abort gives it back its sessions and new work. With
/// the directory there, the same Stop goes on as before.
#[tokio::test]
async fn stop_is_refused_when_the_launch_directory_went_away_while_waiting() {
    use super::control::{self, Command, Request};
    for present in [true, false] {
        let f = fixture_in(|temp| temp.join("launch"));
        let cwd = f.controller.launch.cwd.clone();
        std::fs::create_dir(&cwd).unwrap();
        let op = waiting(&f).await;
        f.layout.edit_operation(&op.id, |o| {
            o.phase = Phase::Flushing;
            Ok(())
        }).unwrap();
        f.controller.admission.try_seal(&op.id).unwrap();
        if !present {
            std::fs::remove_dir(&cwd).unwrap();
        }
        let request = |command: Command| Request { operation_id: op.id.clone(), token: op.token.clone(), command };
        let phase = || f.layout.journal().unwrap().operation.unwrap().phase;
        let stopped = control::dispatch(&f.controller, request(Command::Stop)).await;
        if present {
            stopped.unwrap();
            assert_eq!(phase(), Phase::Stopping, "the update goes on as before");
            continue;
        }
        let message = format!("{:#}", stopped.unwrap_err());
        assert!(message.starts_with("Before stopping the running Core") && message.contains(&format!("{} is missing", cwd.display())), "{message}");
        assert_eq!(phase(), Phase::Flushing, "not stopping");
        assert!(!*f.controller.shutdown.borrow());
        let restored = f.runtime.restored.load(Ordering::SeqCst);
        control::dispatch(&f.controller, request(Command::Abort)).await.unwrap();
        assert_eq!(f.runtime.restored.load(Ordering::SeqCst), restored + 1, "its sessions are given back");
        assert!(f.controller.admission.enter_work().is_ok(), "it takes work again");
        assert_eq!(phase(), Phase::Failed);
    }
}

/// A Core that can't start says which release, where and why (T-11): the
/// candidate, or after it fails, the previous release, which starts in the
/// same directory.
#[tokio::test]
async fn a_core_that_cannot_start_names_its_release_and_launch_directory() {
    let f = fixture_in(|temp| temp.join("launch"));
    let op = waiting(&f).await;
    let candidate = f.layout.release(&op.candidate).unwrap();
    let message = format!("{:#}", super::helper::launch(&f.layout, &op, &candidate, vec![]).unwrap_err());
    assert!(message.starts_with("Cannot start packaged Core b") && message.contains(&format!("{} is missing", op.launch.cwd.display())), "{message}");
}

/// The desktop app reads an installation's files to find a Core it can start
/// (YN-107): `current.json`'s `releaseId`, and `updates/launch.json`'s
/// `port`, `workspaceId` and `dataDir`. A change here must change the
/// desktop's parsing too.
#[test]
fn the_files_the_desktop_app_reads_keep_their_names_and_fields() {
    use super::start;
    assert_eq!((start::RECORD, start::ENTRY), ("launch.json", "start"));
    let record = start::Record {
        port: 4317,
        data_dir: "/home/u/.local/share/yuzuno-core-data".into(),
        cwd: "/home/u".into(),
        codex: "codex".into(),
        workspace_id: "workspace-1".into(),
        environment: Default::default(),
        recorded_at: "2026-11-13T00:00:00Z".into(),
    };
    let record = serde_json::to_value(&record).unwrap();
    assert_eq!(
        (&record["port"], &record["workspaceId"], &record["dataDir"]),
        (&json!(4317), &json!("workspace-1"), &json!("/home/u/.local/share/yuzuno-core-data"))
    );
    let current = serde_json::to_value(ReleaseRef { release_id: "core-a".into(), manifest_sha256: "0".repeat(64) }).unwrap();
    assert_eq!(current["releaseId"], "core-a");
}

async fn send(f: &Fixture, op: &super::state::Operation, command: super::control::Command) -> Result<Value> {
    let request = super::control::Request { operation_id: op.id.clone(), token: op.token.clone(), command };
    super::control::dispatch(&f.controller, request).await
}

/// On 2026-11-15 a seal failed the update: a background read entered on the
/// event lane, which sealing does not close, just as the final barrier
/// looked (YN-169). The barrier now waits such a writer out.
#[tokio::test]
async fn a_writer_that_enters_after_the_final_flush_is_waited_out() {
    use super::control::Command;
    let f = fixture();
    let op = waiting(&f).await;
    // Flush 1 is before the first seal, flush 2 the final barrier's.
    f.runtime.writer_on_flush.store(2, Ordering::SeqCst);
    let sealed = send(&f, &op, Command::Seal).await.unwrap();
    assert_eq!(sealed["sealed"], true);
    assert!(f.runtime.flushed.load(Ordering::SeqCst) >= 3, "flushed again after the writer ended");
    assert_eq!(f.layout.journal().unwrap().operation.unwrap().phase, Phase::Flushing);
    assert!(f.controller.admission.snapshot().sealed);
    assert_eq!(f.runtime.restored.load(Ordering::SeqCst), 0, "nothing was reattached");
}

/// Native work found after detach takes the seal back to Waiting with its
/// sessions reattached; the helper's next Seal then holds (YN-169). The
/// update has not ended, so no continue-after-update notice is due (YN-131).
#[tokio::test]
async fn native_work_after_detach_goes_back_to_waiting_and_the_next_seal_holds() {
    use super::control::Command;
    let f = fixture();
    let op = waiting(&f).await;
    f.runtime.session.store(true, Ordering::SeqCst);
    f.runtime.busy_after_detach.store(true, Ordering::SeqCst);
    let back = send(&f, &op, Command::Seal).await.unwrap();
    assert_eq!(back["sealed"], false);
    assert_eq!(back["retry"], 1);
    assert!(back["reason"].as_str().unwrap().contains("Mori: Turn is running"), "{back}");
    assert_eq!(*f.runtime.restored_ids.lock().unwrap(), vec!["thread-1".to_owned()]);
    let again = f.layout.journal().unwrap().operation.unwrap();
    assert_eq!(again.phase, Phase::Waiting);
    assert!(again.sessions.is_empty() && again.total_sessions == 0 && again.error.is_none());
    assert!(again.old_process == op.old_process && again.deadline == op.deadline);
    let admission = f.controller.admission.snapshot();
    assert!(!admission.sealed);
    assert_eq!(admission.operation_id.as_deref(), Some(op.id.as_str()));
    assert!(f.controller.admission.enter_work().is_err(), "new work still waits");
    drop(f.controller.admission.enter_completion().unwrap());
    assert_eq!(f.runtime.ended.load(Ordering::SeqCst), 0);
    // The Agent's Turn ends; the helper's next round seals.
    f.runtime.busy_after_detach.store(false, Ordering::SeqCst);
    f.runtime.busy.store(false, Ordering::SeqCst);
    assert_eq!(send(&f, &again, Command::Seal).await.unwrap()["sealed"], true);
    let flushing = f.layout.journal().unwrap().operation.unwrap();
    assert_eq!(flushing.phase, Phase::Flushing);
    assert_eq!(flushing.sessions.len(), 1);
    assert_eq!(f.runtime.ended.load(Ordering::SeqCst), 0);
}

/// Three returns to Waiting at most (YN-169); the fourth seal that meets
/// native work fails as before, naming it, and Abort reopens this Core.
#[tokio::test]
async fn a_seal_goes_back_to_waiting_at_most_three_times_then_fails_as_before() {
    use super::control::Command;
    let f = fixture();
    let op = waiting(&f).await;
    f.runtime.busy_after_detach.store(true, Ordering::SeqCst);
    for attempt in 1..=3 {
        f.runtime.busy.store(false, Ordering::SeqCst);
        assert_eq!(send(&f, &op, Command::Seal).await.unwrap()["retry"], attempt);
    }
    f.runtime.busy.store(false, Ordering::SeqCst);
    let error = send(&f, &op, Command::Seal).await.unwrap_err().to_string();
    assert!(error.contains("Native work arrived during final flush (Mori: Turn is running)"), "{error}");
    assert_eq!(f.layout.journal().unwrap().operation.unwrap().phase, Phase::Flushing);
    assert_eq!(f.runtime.restored.load(Ordering::SeqCst), 3);
    send(&f, &op, Command::Abort).await.unwrap();
    assert_eq!(f.layout.journal().unwrap().operation.unwrap().phase, Phase::Failed);
    assert_eq!(f.runtime.restored.load(Ordering::SeqCst), 4, "Abort gives the sessions back");
    assert!(f.controller.admission.enter_work().is_ok());
}

/// A seal that cannot reattach stays Flushing, sealed, and fails as before:
/// the helper's Abort restores the sessions again and reopens (YN-169).
#[tokio::test]
async fn a_seal_that_cannot_reattach_stays_flushing_for_abort() {
    use super::control::Command;
    let f = fixture();
    let op = waiting(&f).await;
    f.runtime.busy_after_detach.store(true, Ordering::SeqCst);
    f.runtime.restore_failed.store(true, Ordering::SeqCst);
    let error = send(&f, &op, Command::Seal).await.unwrap_err().to_string();
    assert!(error.contains("one session is unavailable"), "{error}");
    assert_eq!(f.layout.journal().unwrap().operation.unwrap().phase, Phase::Flushing);
    assert!(f.controller.admission.snapshot().sealed);
    send(&f, &op, Command::Abort).await.unwrap();
    let failed = f.layout.journal().unwrap().operation.unwrap();
    assert_eq!(failed.phase, Phase::Failed);
    assert!(failed.error.unwrap().contains("Reconnect affected sessions manually"));
    assert!(f.controller.admission.enter_work().is_ok());
}

/// Stop's barrier waits a late writer out too, and still refuses native
/// work (YN-169).
#[tokio::test]
async fn stop_waits_out_a_late_writer_and_still_refuses_native_work() {
    use super::control::Command;
    let f = fixture();
    let op = waiting(&f).await;
    assert_eq!(send(&f, &op, Command::Seal).await.unwrap()["sealed"], true);
    // Flushes 1 and 2 were the seal's; Stop's barrier flushes next.
    f.runtime.writer_on_flush.store(3, Ordering::SeqCst);
    assert_eq!(send(&f, &op, Command::Stop).await.unwrap()["stopping"], true);
    assert_eq!(f.layout.journal().unwrap().operation.unwrap().phase, Phase::Stopping);

    let f = fixture();
    let op = waiting(&f).await;
    assert_eq!(send(&f, &op, Command::Seal).await.unwrap()["sealed"], true);
    f.runtime.busy.store(true, Ordering::SeqCst);
    let error = send(&f, &op, Command::Stop).await.unwrap_err().to_string();
    assert!(error.contains("Core still has accepted work"), "{error}");
    assert_eq!(f.layout.journal().unwrap().operation.unwrap().phase, Phase::Flushing);
}

fn pipes(count: usize) -> Vec<std::os::fd::OwnedFd> {
    (0..count).map(|_| std::io::pipe().unwrap().0.into()).collect()
}

/// A busy session the update keeps (YN-266) does not hold the seal: it is
/// parked once admission is sealed, and Stop hands its pipes over with its
/// answer, three a session, once Stopping is recorded.
#[tokio::test]
async fn a_kept_busy_session_does_not_hold_the_seal_and_goes_with_stop() {
    use super::control::Command;
    let f = fixture();
    let op = waiting(&f).await;
    f.runtime.busy.store(true, Ordering::SeqCst);
    f.runtime.keep.store(true, Ordering::SeqCst);
    let sealed = send(&f, &op, Command::Seal).await.unwrap();
    assert_eq!(sealed["sealed"], true, "{sealed}");
    assert_eq!(f.runtime.parked.load(Ordering::SeqCst), 1);
    assert_eq!(f.layout.journal().unwrap().operation.unwrap().phase, Phase::Flushing);
    assert!(f.controller.handoff_fds.lock().unwrap().is_empty(), "nothing leaves before Stop");
    let stopped = send(&f, &op, Command::Stop).await.unwrap();
    assert_eq!(stopped, json!({"stopping":true,"handoff":1}));
    assert_eq!(f.controller.handoff_fds.lock().unwrap().len(), 3);
    assert_eq!(f.layout.journal().unwrap().operation.unwrap().phase, Phase::Stopping);
    assert_eq!(f.runtime.unparked.load(Ordering::SeqCst), 0);
}

/// A remote session that rides the update (YN-280) is not parked and does
/// not hold the seal: Detach leaves it on its machine, so the settle after
/// it and Stop find nothing busy, and Stop hands nothing over. Lab Job
/// c6fab8cb found the seal held by it before this.
#[tokio::test]
async fn a_remote_session_that_rides_does_not_hold_the_seal_or_stop() {
    use super::control::Command;
    let f = fixture();
    let op = waiting(&f).await;
    f.runtime.rides.store(true, Ordering::SeqCst);
    let sealed = send(&f, &op, Command::Seal).await.unwrap();
    assert_eq!(sealed["sealed"], true, "{sealed}");
    assert_eq!(f.runtime.parked.load(Ordering::SeqCst), 0, "nothing of it is parked");
    assert!(f.runtime.left.load(Ordering::SeqCst), "left on its machine at Detach");
    assert_eq!(f.layout.journal().unwrap().operation.unwrap().phase, Phase::Flushing);
    assert_eq!(send(&f, &op, Command::Stop).await.unwrap(), json!({"stopping":true}));
    assert_eq!(f.layout.journal().unwrap().operation.unwrap().phase, Phase::Stopping);
}

/// Beside a rider, a busy session the update does not keep still holds the
/// seal, and nothing is detached.
#[tokio::test]
async fn a_rider_does_not_carry_a_session_that_must_be_waited_for() {
    use super::control::Command;
    let f = fixture();
    let op = waiting(&f).await;
    f.runtime.rides.store(true, Ordering::SeqCst);
    f.runtime.busy.store(true, Ordering::SeqCst);
    assert_eq!(send(&f, &op, Command::Seal).await.unwrap(), json!({"sealed":false}));
    assert!(!f.runtime.left.load(Ordering::SeqCst));
    assert_eq!(f.layout.journal().unwrap().operation.unwrap().phase, Phase::Waiting);
    // Kept now (parked at Seal) beside the rider: both go.
    f.runtime.keep.store(true, Ordering::SeqCst);
    assert_eq!(send(&f, &op, Command::Seal).await.unwrap()["sealed"], true);
    assert!(f.runtime.left.load(Ordering::SeqCst));
    assert_eq!(f.runtime.parked.load(Ordering::SeqCst), 1);
}

/// The same busy session holds the seal as before when the update does
/// not keep it.
#[tokio::test]
async fn a_busy_session_the_update_does_not_keep_holds_the_seal() {
    use super::control::Command;
    let f = fixture();
    let op = waiting(&f).await;
    f.runtime.busy.store(true, Ordering::SeqCst);
    assert_eq!(send(&f, &op, Command::Seal).await.unwrap(), json!({"sealed":false}));
    assert_eq!(f.runtime.parked.load(Ordering::SeqCst), 0);
    assert_eq!(f.layout.journal().unwrap().operation.unwrap().phase, Phase::Waiting);
}

/// A kept session that cannot be parked leaves the update waiting, its
/// admission draining again, and the helper's next round tries again.
#[tokio::test]
async fn a_session_that_cannot_be_parked_leaves_the_update_waiting() {
    use super::control::Command;
    let f = fixture();
    let op = waiting(&f).await;
    f.runtime.busy.store(true, Ordering::SeqCst);
    f.runtime.keep.store(true, Ordering::SeqCst);
    f.runtime.park_failed.store(true, Ordering::SeqCst);
    let back = send(&f, &op, Command::Seal).await.unwrap();
    assert_eq!(back["sealed"], false);
    assert!(back["reason"].as_str().unwrap().contains("changing its session"), "{back}");
    assert_eq!(f.layout.journal().unwrap().operation.unwrap().phase, Phase::Waiting);
    let admission = f.controller.admission.snapshot();
    assert!(!admission.sealed);
    assert_eq!(admission.operation_id.as_deref(), Some(op.id.as_str()));
    assert!(f.controller.admission.enter_work().is_err(), "new work still waits");
    f.runtime.park_failed.store(false, Ordering::SeqCst);
    assert_eq!(send(&f, &op, Command::Seal).await.unwrap()["sealed"], true);
}

/// Other work found once the kept session is parked resumes it in this
/// Core, and the seal waits as for any busy Agent.
#[tokio::test]
async fn other_work_after_parking_resumes_the_kept_session() {
    use super::control::Command;
    let f = fixture();
    let op = waiting(&f).await;
    f.runtime.busy.store(true, Ordering::SeqCst);
    f.runtime.keep.store(true, Ordering::SeqCst);
    f.runtime.busy_after_park.store(true, Ordering::SeqCst);
    assert_eq!(send(&f, &op, Command::Seal).await.unwrap(), json!({"sealed":false}));
    assert_eq!(f.runtime.unparked.load(Ordering::SeqCst), 1);
    assert_eq!(f.runtime.parked.load(Ordering::SeqCst), 0);
    assert!(!f.controller.admission.snapshot().sealed);
    assert_eq!(f.layout.journal().unwrap().operation.unwrap().phase, Phase::Waiting);
}

/// A kept session that has to be waited for by the time it is parked is not
/// parked, and still holds the seal: no session parked does not mean none
/// busy. The update waits, its admission draining again, before anything
/// is detached.
#[tokio::test]
async fn a_session_that_must_wait_by_parking_time_holds_the_seal() {
    use super::control::Command;
    let f = fixture();
    let op = waiting(&f).await;
    f.runtime.busy.store(true, Ordering::SeqCst);
    f.runtime.keep.store(true, Ordering::SeqCst);
    f.runtime.waits_once_parking.store(true, Ordering::SeqCst);
    assert_eq!(send(&f, &op, Command::Seal).await.unwrap(), json!({"sealed":false}));
    assert_eq!(f.runtime.parked.load(Ordering::SeqCst), 0);
    assert_eq!(f.runtime.unparked.load(Ordering::SeqCst), 0, "nothing was parked");
    let admission = f.controller.admission.snapshot();
    assert!(!admission.sealed);
    assert_eq!(admission.operation_id.as_deref(), Some(op.id.as_str()));
    assert_eq!(f.layout.journal().unwrap().operation.unwrap().phase, Phase::Waiting);
    // Once its Turn is over, the next round seals as before.
    f.runtime.busy.store(false, Ordering::SeqCst);
    assert_eq!(send(&f, &op, Command::Seal).await.unwrap()["sealed"], true);
}

/// The switch turns on only where an update can keep busy sessions, Linux
/// and WSL (YN-266). On macOS it is refused and stays off, so every busy
/// session is waited for as before; CI runs this on both.
#[tokio::test]
async fn the_switch_turns_on_only_where_updates_keep_sessions() {
    let f = fixture();
    let switch = |enabled: bool| {
        axum::http::Request::builder()
            .method("POST")
            .uri("/api/updates/handoff")
            .header("content-type", "application/json")
            .body(axum::body::Body::from(json!({"enabled":enabled}).to_string()))
            .unwrap()
    };
    let supported = super::handoff::SUPPORTED;
    assert_eq!(supported, cfg!(target_os = "linux"));
    let on = api::router::<()>(f.controller.clone()).oneshot(switch(true)).await.unwrap();
    assert_eq!(on.status().is_success(), supported, "{}", on.status());
    let handoff = f.controller.status().await.unwrap()["handoff"].clone();
    assert_eq!(handoff["supported"], supported);
    assert_eq!(handoff["enabled"], supported);
    assert_eq!(handoff["planned"], false);
    let off = api::router::<()>(f.controller.clone()).oneshot(switch(false)).await.unwrap();
    assert!(off.status().is_success(), "{}", off.status());
    assert_eq!(f.controller.status().await.unwrap()["handoff"]["enabled"], false);
}

/// An update that fails before its seal recorded Flushing resumes what the
/// seal parked; once Flushing, restore does (lifecycle.rs).
#[tokio::test]
async fn abort_while_waiting_resumes_what_a_seal_parked() {
    use super::control::Command;
    let f = fixture();
    let op = waiting(&f).await;
    f.runtime.parked.store(1, Ordering::SeqCst);
    assert_eq!(send(&f, &op, Command::Abort).await.unwrap()["reopened"], true);
    assert_eq!(f.runtime.unparked.load(Ordering::SeqCst), 1);
    assert_eq!(f.runtime.parked.load(Ordering::SeqCst), 0);
    assert_eq!(f.layout.journal().unwrap().operation.unwrap().phase, Phase::Failed);
    assert!(f.controller.admission.enter_work().is_ok());
}

/// The candidate takes handed-over sessions over only for this update,
/// while it starts, from a manifest that matches the old Core and its pipes.
#[tokio::test]
async fn a_candidate_takes_over_only_this_updates_matching_sessions() {
    use super::handoff::{self, Inherited, Manifest, Session};
    let f = fixture();
    let op = prepared(&f).await;
    let starting = |phase| {
        f.layout
            .edit_operation(&op.id, |op| {
                op.phase = phase;
                Ok(())
            })
            .unwrap()
    };
    starting(Phase::Starting);
    let manifest = Manifest {
        format: handoff::FORMAT,
        operation_id: op.id.clone(),
        workspace_id: op.workspace_id.clone(),
        old_process: op.old_process.clone(),
        sessions: vec![Session {
            agent_id: "agent".into(),
            session_id: "session-1".into(),
            turn_id: Some("turn-1".into()),
            native_turn_id: None,
            bridge: op.old_process.clone(),
            next_request: 4,
            generation: 2,
            pending: vec![],
            collaboration: true,
            diagnostics: String::new(),
        }],
    };
    let dir = f.layout.updates().join(format!("handoff-{}", op.id));
    std::fs::create_dir(&dir).unwrap();
    let write = |manifest: &Manifest| package::atomic_json(&dir.join("manifest.json"), manifest).unwrap();
    let named = |operation: &str, count| Inherited { operation: operation.into(), fds: pipes(count) };
    write(&manifest);
    let (taken, fds) = handoff::plan(&f.layout, named(&op.id, 3)).unwrap();
    assert_eq!((taken.sessions[0].next_request, fds.len()), (4, 3));
    assert!(handoff::plan(&f.layout, named(&op.id, 6)).is_none(), "pipes it does not name");
    assert!(handoff::plan(&f.layout, named(&uuid::Uuid::new_v4().to_string(), 3)).is_none());
    let mut other = manifest.clone();
    other.workspace_id = "elsewhere".into();
    write(&other);
    assert!(handoff::plan(&f.layout, named(&op.id, 3)).is_none(), "another Workspace's");
    let mut other = manifest.clone();
    other.old_process.start_ticks += 1;
    write(&other);
    assert!(handoff::plan(&f.layout, named(&op.id, 3)).is_none(), "another Core's");
    write(&manifest);
    starting(Phase::Restoring);
    assert!(handoff::plan(&f.layout, named(&op.id, 3)).is_none(), "only while it starts");
}
