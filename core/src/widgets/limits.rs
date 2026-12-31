//! The limits the user sets for Home widgets (design §9), kept in
//! `workspace_meta` under `widgets.limits` beside the card refresh's own
//! (project_brief/refresh_writes.rs `save_limits`): the defaults until the
//! user saves some, each saved against the version the page read. A chain's
//! run limits (spec 2, design r2 §6.4) are kept apart, under
//! `widgets.runLimits` (`RunLimits`).
use anyhow::{bail, ensure, Result};
use rusqlite::{params, Connection, OptionalExtension as _};
use serde::{Deserialize, Serialize};
use std::{ops::RangeInclusive, time::Duration};

const KEY: &str = "widgets.limits";

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Limits {
    pub(crate) version: i64,
    /// The shortest interval a widget is enabled with: the quota reader reads
    /// every 300 s.
    pub(crate) min_interval_minutes: u32,
    /// Widgets active at once, as the card refresh's `maxActive`.
    pub(crate) max_active: u32,
    /// Reads at once, and reads of one host at once.
    pub(crate) concurrency: u32,
    pub(crate) per_host_concurrency: u32,
    /// The whole exchange of one read, and the largest answer.
    pub(crate) request_timeout_seconds: u32,
    #[serde(rename = "maxResponseKiB")]
    pub(crate) max_response_kib: u32,
    /// A refresh asked for within this long of a good read is that read; a
    /// trial of the same version within it is refused.
    pub(crate) refresh_cooldown_seconds: u32,
    /// The longest a failing read backs off.
    pub(crate) max_backoff_minutes: u32,
    /// Failed reads in a row, each of which would fail again, that pause a
    /// widget as failing.
    pub(crate) pause_after_failures: u32,
    /// Values a widget's history keeps.
    pub(crate) history_points: u32,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            version: 0,
            min_interval_minutes: 5,
            max_active: 10,
            concurrency: 4,
            per_host_concurrency: 1,
            request_timeout_seconds: 15,
            max_response_kib: 1024,
            refresh_cooldown_seconds: 10,
            max_backoff_minutes: 60,
            pause_after_failures: 3,
            history_points: 288,
        }
    }
}

impl Limits {
    fn ranges(&self) -> [(&'static str, u32, RangeInclusive<u32>); 10] {
        [
            ("minIntervalMinutes", self.min_interval_minutes, 1..=1440),
            ("maxActive", self.max_active, 1..=50),
            ("concurrency", self.concurrency, 1..=16),
            ("perHostConcurrency", self.per_host_concurrency, 1..=4),
            ("requestTimeoutSeconds", self.request_timeout_seconds, 5..=60),
            ("maxResponseKiB", self.max_response_kib, 64..=8192),
            ("refreshCooldownSeconds", self.refresh_cooldown_seconds, 0..=300),
            ("maxBackoffMinutes", self.max_backoff_minutes, 5..=1440),
            ("pauseAfterFailures", self.pause_after_failures, 1..=10),
            ("historyPoints", self.history_points, 0..=500),
        ]
    }

    fn check(&self) -> Result<()> {
        for (name, value, range) in self.ranges() {
            ensure!(range.contains(&value), "invalid_input: {name} is a whole number from {} to {}", range.start(), range.end());
        }
        Ok(())
    }

    pub(crate) fn timeout(&self) -> Duration {
        Duration::from_secs(self.request_timeout_seconds.into())
    }

    pub(crate) fn max_bytes(&self) -> usize {
        self.max_response_kib as usize * 1024
    }

    pub(crate) fn cooldown(&self) -> Duration {
        Duration::from_secs(self.refresh_cooldown_seconds.into())
    }
}

/// The limits saved, or the defaults; a saved value out of its range (from
/// another Core's release) gives the defaults.
pub(crate) fn get(db: &Connection) -> Result<Limits> {
    let stored: Option<String> = db.query_row("SELECT value FROM workspace_meta WHERE key=?1", [KEY], |row| row.get(0)).optional()?;
    Ok(stored.and_then(|text| serde_json::from_str::<Limits>(&text).ok()).filter(|limits| limits.check().is_ok()).unwrap_or_default())
}

/// Saves the user's limits against the version the page read
/// (`version_conflict` otherwise). A lower limit stops nothing already
/// running: it applies to the next enable and the next read.
pub(crate) fn save(db: &Connection, input: Limits) -> Result<Limits> {
    let tx = db.unchecked_transaction()?;
    let current = get(&tx)?;
    if current.version != input.version {
        bail!("version_conflict: the limits changed since the page read them (version {} now, not {})", current.version, input.version);
    }
    input.check()?;
    let saved = Limits { version: current.version + 1, ..input };
    tx.execute("INSERT INTO workspace_meta(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![KEY, serde_json::to_string(&saved)?])?;
    tx.commit()?;
    Ok(saved)
}

const RUN_KEY: &str = "widgets.runLimits";
/// The run limits' fields, as they are stored and read.
const RUN_FIELDS: [&str; 9] = ["version", "maxSteps", "runTimeoutSeconds", "maxRunKiB", "transforms", "transformMemoryMiB",
    "transformDeadlineMs", "transformInputKiB", "transformOutputKiB"];

/// The user's switch for transforms (design r2 §4.10): `on` lets them run
/// where this Core's platform is open, `off` runs none.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Switch {
    #[default]
    On,
    Off,
}

/// A chain's limits for each run (design r2 §3.3, §6.4), kept apart from
/// `widgets.limits` under `widgets.runLimits` with a version of its own, so
/// a Core or a page that knows only one of them never resets the other. A
/// spec 1 read is one request, as it always was: these bound spec 2 runs,
/// and the transforms' (PR 2-4): whether they run at all, and what one may
/// use. A field an earlier Core saved none of reads as its default.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RunLimits {
    pub(crate) version: i64,
    /// Reads a run makes at most, its source included, each one request.
    pub(crate) max_steps: u32,
    /// A whole run, every step's wait and read included.
    pub(crate) run_timeout_seconds: u32,
    /// Every step's answer together.
    #[serde(rename = "maxRunKiB")]
    pub(crate) max_run_kib: u32,
    #[serde(default)]
    pub(crate) transforms: Switch,
    /// The engine's memory, a transform's deadline, its input as Core
    /// writes it, and its output, at most.
    #[serde(rename = "transformMemoryMiB", default = "memory_mib")]
    pub(crate) transform_memory_mib: u32,
    #[serde(default = "deadline_ms")]
    pub(crate) transform_deadline_ms: u32,
    #[serde(rename = "transformInputKiB", default = "input_kib")]
    pub(crate) transform_input_kib: u32,
    #[serde(rename = "transformOutputKiB", default = "output_kib")]
    pub(crate) transform_output_kib: u32,
}

fn memory_mib() -> u32 {
    64
}

fn deadline_ms() -> u32 {
    500
}

fn input_kib() -> u32 {
    1024
}

fn output_kib() -> u32 {
    256
}

impl Default for RunLimits {
    fn default() -> Self {
        Self {
            version: 0,
            max_steps: 3,
            run_timeout_seconds: 45,
            max_run_kib: 2048,
            transforms: Switch::On,
            transform_memory_mib: memory_mib(),
            transform_deadline_ms: deadline_ms(),
            transform_input_kib: input_kib(),
            transform_output_kib: output_kib(),
        }
    }
}

impl RunLimits {
    fn ranges(&self) -> [(&'static str, u32, RangeInclusive<u32>); 7] {
        [
            ("maxSteps", self.max_steps, 1..=super::chain::MAX_STEPS as u32),
            ("runTimeoutSeconds", self.run_timeout_seconds, 10..=180),
            ("maxRunKiB", self.max_run_kib, 256..=16384),
            ("transformMemoryMiB", self.transform_memory_mib, 16..=256),
            ("transformDeadlineMs", self.transform_deadline_ms, 50..=2000),
            ("transformInputKiB", self.transform_input_kib, 64..=4096),
            ("transformOutputKiB", self.transform_output_kib, 16..=1024),
        ]
    }

    fn check(&self) -> Result<()> {
        for (name, value, range) in self.ranges() {
            ensure!(range.contains(&value), "invalid_input: {name} is a whole number from {} to {}", range.start(), range.end());
        }
        Ok(())
    }

    pub(crate) fn timeout(&self) -> Duration {
        Duration::from_secs(self.run_timeout_seconds.into())
    }

    pub(crate) fn max_bytes(&self) -> usize {
        self.max_run_kib as usize * 1024
    }

    /// Whether the user lets transforms run.
    pub(crate) fn transforms_on(&self) -> bool {
        self.transforms == Switch::On
    }

    /// A transform's input, as Core writes it, at most.
    pub(crate) fn max_input_bytes(&self) -> usize {
        self.transform_input_kib as usize * 1024
    }

    /// A page's data, as Core writes it, at most (view.rs): what a
    /// transform may return, the bound on what a snapshot shows however it
    /// was made.
    pub(crate) fn max_view_bytes(&self) -> usize {
        self.transform_output_kib as usize * 1024
    }

    /// What the runner is told a transform may use (runner.rs `Limits`), the
    /// stack as the design fixes it.
    pub(crate) fn transform(&self) -> super::runner::Limits {
        super::runner::Limits {
            deadline: Duration::from_millis(self.transform_deadline_ms.into()),
            memory_bytes: u64::from(self.transform_memory_mib) << 20,
            max_output_bytes: u64::from(self.transform_output_kib) << 10,
            ..super::runner::Limits::default()
        }
    }
}

/// What the run limits' answer names beside them (`GET
/// /api/widgets/run-limits`) when the saved ones could not be read; a page
/// sends it back with them, and a save lets it be.
pub(crate) const UNREADABLE: &str = "unreadable";

/// The run limits as read (`read_run_limits`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ReadRunLimits {
    pub(crate) limits: RunLimits,
    /// Saved run limits this Core could not read: not an object of their
    /// fields, a field of another type, or a value out of its range.
    pub(crate) unreadable: bool,
}

/// The run limits saved, or the defaults where none were. Fields a later
/// Core saved beside them are let be, and a field an earlier Core saved
/// none of reads as its default. Saved ones that cannot be read (damaged,
/// or a later Core's value out of this one's range) are `unreadable`: the
/// defaults with transforms off, at the version saved where that reads,
/// until the user saves valid ones, so that a switch the user turned off is
/// never read as on (design r2 §4.10). A database that cannot be read is
/// an error, as ever.
pub(crate) fn read_run_limits(db: &Connection) -> Result<ReadRunLimits> {
    let stored: Option<String> = db.query_row("SELECT value FROM workspace_meta WHERE key=?1", [RUN_KEY], |row| row.get(0)).optional()?;
    let Some(text) = stored else { return Ok(ReadRunLimits { limits: RunLimits::default(), unreadable: false }) };
    let object = serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(&text).ok();
    let version = object.as_ref().and_then(|object| object.get("version")).and_then(serde_json::Value::as_i64);
    let known = object.and_then(|mut object| {
        object.retain(|name, _| RUN_FIELDS.contains(&name.as_str()));
        serde_json::from_value::<RunLimits>(serde_json::Value::Object(object)).ok()
    });
    Ok(match known.filter(|limits| limits.check().is_ok()) {
        Some(limits) => ReadRunLimits { limits, unreadable: false },
        None => ReadRunLimits {
            limits: RunLimits { version: version.unwrap_or(0), transforms: Switch::Off, ..RunLimits::default() },
            unreadable: true,
        },
    })
}

/// The run limits as they hold (`read_run_limits`).
pub(crate) fn run_limits(db: &Connection) -> Result<RunLimits> {
    Ok(read_run_limits(db)?.limits)
}

/// Saves the user's run limits against the version the page read
/// (`version_conflict` otherwise), keeping any field a later Core saved.
pub(crate) fn save_run_limits(db: &Connection, input: RunLimits) -> Result<RunLimits> {
    let tx = db.unchecked_transaction()?;
    let current = run_limits(&tx)?;
    if current.version != input.version {
        bail!("version_conflict: the run limits changed since the page read them (version {} now, not {})", current.version,
            input.version);
    }
    input.check()?;
    let saved = RunLimits { version: current.version + 1, ..input };
    let stored: Option<String> = tx.query_row("SELECT value FROM workspace_meta WHERE key=?1", [RUN_KEY], |row| row.get(0)).optional()?;
    let mut object = stored.and_then(|text| serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(&text).ok()).unwrap_or_default();
    if let serde_json::Value::Object(fields) = serde_json::to_value(saved)? {
        object.extend(fields);
    }
    tx.execute("INSERT INTO workspace_meta(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![RUN_KEY, serde_json::to_string(&object)?])?;
    tx.commit()?;
    Ok(saved)
}

/// The run limits a page saves (`PUT /api/widgets/run-limits`): its
/// `version`, the version it read, and the fields it changes, each as
/// `RunLimits` names it; a field it leaves out keeps its value now, so a
/// page that knows fewer fields than this Core changes none of the others
/// (a switch turned off stays off, and one read as off because the saved
/// limits were unreadable stays off). `UNREADABLE`, as the page read it, is
/// let be. `invalid_input` for a field it does not know or a value out of
/// its range.
pub(crate) fn changed_run_limits(db: &Connection, changes: &serde_json::Map<String, serde_json::Value>) -> Result<RunLimits> {
    let mut changes = changes.clone();
    changes.remove(UNREADABLE);
    ensure!(changes.get("version").is_some_and(serde_json::Value::is_i64),
        "invalid_input: the run limits saved name the version the page read");
    // Not named: a field's name could be a key pasted into the wrong place.
    ensure!(changes.keys().all(|name| RUN_FIELDS.contains(&name.as_str())), "invalid_input: a field is not one of the run limits");
    let mut merged = match serde_json::to_value(run_limits(db)?)? {
        serde_json::Value::Object(fields) => fields,
        _ => serde_json::Map::new(),
    };
    merged.extend(changes);
    serde_json::from_value(serde_json::Value::Object(merged))
        .map_err(|_| anyhow::anyhow!("invalid_input: a run limit is not a whole number, or transforms is not \"on\" or \"off\""))
}
