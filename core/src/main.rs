use anyhow::Context;
use clap::Parser;
use std::{future::IntoFuture, path::PathBuf, sync::Arc};
use yuzuno_workspace::{
    server,
    updates::{
        self,
        controller::Controller,
        lifecycle::WorkspaceRuntime,
        state::{Launch, Layout},
    },
    workspace::Workspace,
};

/// Yuzuno Core. Runs independently of any desktop or browser client.
#[derive(Parser)]
#[command(version, about)]
struct Options {
    /// Managed, owner-controlled release root. Packaged Core/UI/bridge assets
    /// must all belong to this running executable's verified release.
    #[arg(long, env = "YUZUNO_INSTALL_DIR")]
    install_dir: Option<PathBuf>,
    /// Loopback port; Windows clients can use WSL localhost forwarding.
    #[arg(long, env="YUZUNO_CORE_PORT", default_value_t=4317, value_parser=clap::value_parser!(u16).range(1..))]
    port: u16,
    /// Workspace identity, event history and read-state storage on the Core host.
    #[arg(long, env = "YUZUNO_DATA_DIR")]
    data_dir: Option<PathBuf>,
    /// Production UI assets served to all clients.
    #[arg(long, env = "YUZUNO_WEB_DIR", default_value = "web/dist")]
    web_dir: PathBuf,
    /// Default task directory on the Core host, not on the desktop client.
    #[arg(long, env = "YUZUNO_DEFAULT_CWD")]
    cwd: Option<PathBuf>,
    /// Official Codex executable installed and authenticated on the Core host.
    #[arg(long, env = "YUZUNO_CODEX_BIN", default_value = "codex")]
    codex: String,
    /// Move a Workspace that builds before this one kept in the old default
    /// folder (yuzuno-next) to the new one, leaving a link at the old path,
    /// then exit. Core must not be running; see README, Data.
    #[arg(long)]
    move_workspace: bool,
    /// Back up the Workspace into this new folder, then exit: its database,
    /// image copies, Brief attachments, review records and Job folders, with a
    /// manifest of what is in it and what is not. Core must not be running,
    /// and no Job may be unfinished; see README, Data.
    #[arg(long, value_name = "FOLDER")]
    backup_to: Option<PathBuf>,
    /// Check a Workspace backup folder, every file and the database, then exit.
    #[arg(long, value_name = "FOLDER")]
    verify_backup: Option<PathBuf>,
    /// Restore a Workspace backup into the new or empty folder --restore-to
    /// names, check it there, then exit. It never replaces a Workspace.
    #[arg(long, value_name = "FOLDER", requires = "restore_to")]
    restore_backup: Option<PathBuf>,
    /// Where --restore-backup puts the Workspace.
    #[arg(long, value_name = "FOLDER", requires = "restore_backup")]
    restore_to: Option<PathBuf>,
}

fn main() -> anyhow::Result<()> {
    limit_malloc_arenas();
    let mut options = Options::parse();
    if options.move_workspace {
        return move_workspace(&options);
    }
    if let Some(backup) = &options.verify_backup {
        return report(&yuzuno_workspace::workspace_backup::verify(backup)?);
    }
    if let (Some(backup), Some(target)) = (&options.restore_backup, &options.restore_to) {
        return report(&yuzuno_workspace::workspace_backup::restore(backup, target)?);
    }
    // Before any thread or child exists: the pipes of the Claude sessions
    // an update helper handed this Core, never inherited further (YN-266).
    let inherited = updates::handoff::take_inherited(options.install_dir.is_some());
    let (layout, bundle) = if let Some(root) = &options.install_dir {
        let layout = Layout::open(root)?;
        let bundle = updates::helper::running_bundle(&layout)?;
        options.web_dir = bundle.path.join("web");
        // Set once before any runtime threads exist. A managed release must
        // never resolve bridge assets through its build machine's checkout.
        std::env::set_var(
            "YUZUNO_CLAUDE_BRIDGE",
            bundle.path.join("runtimes/claude/bridge.mjs"),
        );
        // Optional: an older release without it only lacks the validator.
        std::env::set_var(
            "YUZUNO_RESULT_VALIDATOR",
            yuzuno_workspace::results::release_validator(&bundle),
        );
        // Only the release's own Windows Jobs helper, checked against its
        // signed digest before each run; none in an older release.
        let (helper, sha256) = yuzuno_workspace::jobs::release_windows_helper(&bundle);
        std::env::set_var("YUZUNO_WINDOWS_JOBS_HELPER", helper);
        std::env::set_var("YUZUNO_WINDOWS_JOBS_HELPER_SHA256", sha256);
        // Likewise its own widget transform runner and its signed digest;
        // none in a release that ships none (design r2 §4.4).
        let (runner, sha256) = yuzuno_workspace::widget_runner::release_runner(&bundle);
        std::env::set_var(yuzuno_workspace::widget_runner::RUNNER_ENV, runner);
        std::env::set_var(yuzuno_workspace::widget_runner::RUNNER_SHA256_ENV, sha256);
        // yuzuno_guide names the release whose guide it serves.
        let manifest = &bundle.manifest;
        yuzuno_workspace::guide::set_release(&manifest.release_id, &manifest.version, &manifest.git_sha);
        (Some(layout), Some(bundle))
    } else {
        (None, None)
    };
    // Threads named by role (YN-221 S7b): yz-async workers, yz-blocking pool.
    yuzuno_workspace::runtime_diag::name_threads(&mut tokio::runtime::Builder::new_multi_thread())
        .enable_all()
        .max_blocking_threads(yuzuno_workspace::db::MAX_BLOCKING_THREADS)
        .build()?
        .block_on(run(options, layout, bundle, inherited))
}

type Inherited = Option<updates::handoff::Inherited>;

/// Prints what a backup command did, as JSON.
fn report(value: &impl serde::Serialize) -> anyhow::Result<()> {
    println!("{}", serde_json::to_string_pretty(value)?);
    Ok(())
}

/// glibc gives each new thread its own malloc arena (up to 8 per core), and
/// freed multi-megabyte records stay cached in each. Two arenas keep peak
/// memory near what one thread would use. Must run before any thread starts.
fn limit_malloc_arenas() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    // SAFETY: mallopt only adjusts allocator tuning; no other thread exists yet.
    unsafe {
        libc::mallopt(libc::M_ARENA_MAX, 2);
    }
}

async fn run(
    options: Options,
    layout: Option<Layout>,
    bundle: Option<updates::package::Bundle>,
    inherited: Inherited,
) -> anyhow::Result<()> {
    // Not told: the platform's data folder, classified before anything is
    // made there (see data_dir).
    let data = match options.data_dir {
        Some(data) => data,
        None => {
            let base = dirs::data_local_dir().context("Cannot determine the workspace data directory; set --data-dir")?;
            let chosen = yuzuno_workspace::data_dir::resolve(&base)?;
            if chosen.legacy {
                eprintln!(
                    "Workspace: {}, where builds before this one kept it; it stays there unless you move it with Core stopped: yuzuno-workspace --move-workspace (see README, Data).",
                    chosen.path.display()
                );
            }
            chosen.path
        }
    };
    if let Some(out) = &options.backup_to {
        return report(&yuzuno_workspace::workspace_backup::backup(&data, out)?);
    }
    // The phone entry Settings applied, or else YUZUNO_REMOTE_* (T-185).
    let remote = yuzuno_workspace::remote_access::startup(&data, remote_entry(options.port)?);
    // Bind before touching the database: another process must not mark a live
    // workspace offline. Windows-to-WSL uses localhost, without LAN exposure.
    let listener=tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST,options.port))
        .await.context("Cannot bind Core's loopback port; check permissions or whether Core is already running")?;
    let remote = remote.bind().await?;
    let cwd = options.cwd.unwrap_or(std::env::current_dir()?);
    if let Some(layout) = &layout {
        let absolute = std::path::absolute(&data)?;
        anyhow::ensure!(
            !absolute.starts_with(layout.root.join("releases"))
                && !absolute.starts_with(layout.root.join("incoming")),
            "Workspace data must live outside release packages"
        );
    }
    // The sessions handed over, when they are this update's: their records
    // are kept as they are, not marked restarted, until each is taken over.
    let handoff = match (&layout, inherited) {
        (Some(layout), Some(inherited)) => updates::handoff::plan(layout, inherited),
        _ => None,
    };
    let kept = handoff
        .as_ref()
        .map(|(manifest, _)| manifest.sessions.iter().map(|s| s.agent_id.clone()).collect())
        .unwrap_or_default();
    let (workspace_data, workspace_cwd, program) = (data.clone(), cwd.to_string_lossy().into_owned(), options.codex.clone());
    let ws = yuzuno_workspace::db::blocking(move || Workspace::new_keeping(workspace_data, workspace_cwd, program, &kept)).await?;
    let launch = Launch {
        port: options.port,
        data_dir: std::fs::canonicalize(&data)?,
        cwd: std::fs::canonicalize(&cwd)?,
        codex: options.codex,
    };
    let handoff_layout = layout.clone();
    let updates = Controller::new(
        layout,
        bundle,
        launch,
        Arc::new(WorkspaceRuntime(ws.clone())),
        ws.admission.clone(),
    )?;
    // From the moment Core's shutdown is sent (Ctrl+C, SIGTERM or an
    // update's Stop), no SSH machine's remote session starts again and each
    // is asked to close (YN-83 S1); the close below only waits.
    ws.follow_core_shutdown(updates.shutdown.subscribe());
    if updates.layout.is_some() {
        updates::control::listen(updates.clone())?;
        updates.monitor();
    }
    // How this Core started, so the desktop app can start it again (T-171).
    if let Ok((layout, running)) = updates.managed() {
        let recorded = updates.runtime_read(|runtime| runtime.workspace_id()).await.and_then(|workspace| {
            updates::start::record(layout, running, &updates.launch, &workspace, |name| std::env::var(name).ok())
        });
        if let Err(error) = recorded {
            eprintln!("Could not record how Core started; the desktop app cannot start it: {error:#}");
        }
    }
    ws.start_remote_recovery();
    ws.start_claude_quota_resume();
    // Which merged PRs the release this Core runs has (R-38 §2.6).
    ws.start_installed_check();
    let probe = Arc::clone(&ws);
    let check = updates.clone();
    tokio::spawn(async move {
        while probe.admission.snapshot().operation_id.is_some() {
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        }
        // A replacement must restore native sessions before background bundle
        // hashing can own the transition lock needed by Restore and Finish.
        if check.layout.is_some() {
            tokio::spawn(async move {
                if let Err(error) = check.check().await {
                    eprintln!("Local release catalog: {error:#}");
                }
            });
        }
        if let Err(e) = probe.catalog().await {
            probe.set_runtime(serde_json::json!({"connected":false,"error":e.to_string()})).await;
        }
    });
    eprintln!(
        "Yuzuno Core: http://127.0.0.1:{} (desktop clients connect independently)",
        options.port
    );
    let events = ws.changes.clone();
    // An interrupt (Ctrl+C) and a termination request (SIGTERM, as `kill` and
    // service managers send) both stop Core through the shutdown below. The
    // SIGTERM handler is installed here, before Core serves, so a request
    // that comes once Core answers never ends it at once (T-88).
    #[cfg(unix)]
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .context("Cannot handle SIGTERM")?;
    let signal = updates.clone();
    tokio::spawn(async move {
        #[cfg(unix)]
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = terminate.recv() => {}
        }
        #[cfg(not(unix))]
        let _ = tokio::signal::ctrl_c().await;
        signal.shutdown.send_replace(true);
    });
    let mut shutdown = updates.shutdown.subscribe();
    // Leaving the Workspace, older Cores may open it again if nothing in it is
    // what they would mishandle (older_cores.rs).
    let store = ws.store.clone();
    let opencode = ws.clone();
    yuzuno_workspace::remote_access::run(&ws, remote, options.web_dir.clone(), Some(updates.clone()), options.port);
    // The router starts the Workspace MCP, which each session handed over
    // needs for its new credential: taken over once it serves, before the
    // update restores the other sessions (handoff.rs).
    let adopting = ws.clone();
    let router = server::router_with_updates(ws, options.web_dir, options.port, Some(updates.clone()));
    if let (Some(layout), Some(plan)) = (handoff_layout, handoff) {
        adopting.adopt_handoff(layout, Some(plan));
    }
    let graceful = axum::serve(listener, router)
    .with_graceful_shutdown(async move {
        while !*shutdown.borrow_and_update() {
            if shutdown.changed().await.is_err() {
                break;
            }
        }
        events.close();
    })
    .into_future();
    let mut shutdown_deadline = updates.shutdown.subscribe();
    tokio::select! {
        result = graceful => result?,
        _ = async {
            while !*shutdown_deadline.borrow_and_update() { if shutdown_deadline.changed().await.is_err() { break; } }
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
        } => eprintln!("Core shutdown: closing remaining client streams after native work and events drained"),
    }
    // What OpenCode's tools run outlives its process group: each OpenCode is
    // asked to end it before the Workspace goes (opencode.rs).
    opencode.opencode_stop_all().await;
    // Each dsh too, ending what stays in its group (dsh.rs).
    opencode.dsh_stop_all().await;
    // Each SSH machine's remote session, asked to close when the shutdown
    // was sent, gets 14 s with all the others (YN-83 S1); a child not
    // reaped by then stays with its reaper.
    let unreaped = opencode.close_remote_sessions().await;
    if unreaped > 0 {
        eprintln!("Core shutdown: {unreaped} remote session(s) not yet reaped");
    }
    drop(opencode);
    yuzuno_workspace::db::blocking(move || { store.settle_older_cores(); Ok(()) }).await?;
    Ok(())
}

/// The phone entry through Tailscale Serve (T-170; docs/independent-core.md),
/// a second loopback port that only Serve is pointed at. It is read from the
/// environment, not from options: a Core update starts the new Core with only
/// its own options but the same environment, so the entry stays.
fn remote_entry(core_port: u16) -> anyhow::Result<Option<(u16, server::RemoteEntry)>> {
    let var = |name: &str| match std::env::var(name) {
        Ok(value) if value.is_empty() => Ok(None),
        Ok(value) => Ok(Some(value)),
        Err(std::env::VarError::NotPresent) => Ok(None),
        Err(error) => Err(anyhow::anyhow!("{name}: {error}")),
    };
    server::RemoteEntry::from_settings(var("YUZUNO_REMOTE_PORT")?, var("YUZUNO_REMOTE_ORIGIN")?, var("YUZUNO_REMOTE_LOGIN")?, core_port)
}

/// `--move-workspace` (data_dir::move_legacy). A development build can be
/// held at a step (YUZUNO_MOVE_PAUSE names it; it waits in
/// YUZUNO_MOVE_PAUSE_DIR for a `go` file) for the interruption tests.
fn move_workspace(options: &Options) -> anyhow::Result<()> {
    anyhow::ensure!(options.data_dir.is_none(),
        "--move-workspace moves only the default Workspace folder; it takes no --data-dir or YUZUNO_DATA_DIR");
    let base = dirs::data_local_dir().context("Cannot determine the platform's data folder")?;
    let mut step = |name: &str| -> anyhow::Result<()> {
        if cfg!(debug_assertions) && std::env::var("YUZUNO_MOVE_PAUSE").is_ok_and(|at| at == name) {
            let dir = std::path::PathBuf::from(std::env::var("YUZUNO_MOVE_PAUSE_DIR")?);
            std::fs::write(dir.join("paused"), format!("{name} {}", std::process::id()))?;
            while !dir.join("go").exists() {
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
        }
        Ok(())
    };
    match yuzuno_workspace::data_dir::move_legacy(&base, options.install_dir.as_deref(), &mut step)? {
        yuzuno_workspace::data_dir::Moved::Moved(path) => println!(
            "Moved the Workspace to {}; {} links to it.", path.display(), base.join(yuzuno_workspace::data_dir::LEGACY).display()),
        yuzuno_workspace::data_dir::Moved::AlreadyMoved(path) => println!("The Workspace already is in {}.", path.display()),
    }
    Ok(())
}

