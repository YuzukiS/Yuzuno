//! The limits the user sets for Home widgets (design §9), kept in
//! `workspace_meta` under `widgets.limits` beside the card refresh's own
//! (project_brief/refresh_writes.rs `save_limits`): the defaults until the
//! user saves some, each saved against the version the page read.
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
