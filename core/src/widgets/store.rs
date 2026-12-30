//! The widget tables and every write to them (what they hold: mod.rs).

use crate::model::now;
use anyhow::{bail, ensure, Context as _, Result};
use rusqlite::{
    params,
    types::{FromSql, FromSqlError, FromSqlResult, ToSql, ToSqlOutput, ValueRef},
    Connection, OptionalExtension as _, Row,
};
use serde_json::Value;
use sha2::{Digest as _, Sha256};

/// Runs kept per widget, the newest (design §3).
pub(crate) const RUNS_KEPT: i64 = 200;

/// Why a run ended without writing, as `widget_runs.reason` keeps it.
pub(crate) const SUPERSEDED: &str = "superseded";
pub(crate) const PAUSED: &str = "paused";
pub(crate) const SLOT_DONE: &str = "slot_done";
pub(crate) const CORE_STOPPED: &str = "core_stopped";
pub(crate) const BACKUP: &str = "backup";

// The circular reference (a widget names its grant, a grant its widget's
// version) is resolved at the end of each statement: deleting a widget
// removes its versions, grants, runs, snapshot and history with it, and a
// version the current grant names cannot be deleted on its own.
const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS widgets(
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK(state IN ('draft','active','paused')),
  paused_reason TEXT CHECK(paused_reason IN ('user','agent','auth','failing','restored')),
  paused_by TEXT,
  grant_id TEXT REFERENCES widget_grants(id),
  epoch INTEGER NOT NULL DEFAULT 0,
  next_due TEXT,
  retry_at TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  last_error_at TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK((state='draft') = (grant_id IS NULL)),
  CHECK((state='paused') = (paused_reason IS NOT NULL)),
  CHECK(state='active' OR (next_due IS NULL AND retry_at IS NULL))
);
CREATE TABLE IF NOT EXISTS widget_versions(
  widget_id TEXT NOT NULL REFERENCES widgets(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK(version >= 1),
  spec TEXT NOT NULL,
  hash TEXT NOT NULL CHECK(length(hash) = 64),
  author TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(widget_id, version)
);
CREATE TABLE IF NOT EXISTS widget_grants(
  id TEXT PRIMARY KEY,
  widget_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  hash TEXT NOT NULL,
  targets TEXT NOT NULL,
  account TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  FOREIGN KEY(widget_id, version) REFERENCES widget_versions(widget_id, version) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS widget_grants_widget ON widget_grants(widget_id, version);
CREATE TABLE IF NOT EXISTS widget_runs(
  id TEXT PRIMARY KEY,
  widget_id TEXT NOT NULL REFERENCES widgets(id) ON DELETE CASCADE,
  grant_id TEXT NOT NULL REFERENCES widget_grants(id) ON DELETE CASCADE,
  epoch INTEGER NOT NULL,
  slot TEXT NOT NULL,
  trigger TEXT NOT NULL CHECK(trigger IN ('schedule','catchup','manual')),
  missed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK(status IN ('running','ok','failed','cancelled','discarded','interrupted')),
  reason TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  CHECK((status='running') = (finished_at IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS widget_runs_ok_once ON widget_runs(grant_id, slot) WHERE status='ok';
CREATE UNIQUE INDEX IF NOT EXISTS widget_runs_one_running ON widget_runs(widget_id) WHERE status='running';
CREATE INDEX IF NOT EXISTS widget_runs_recent ON widget_runs(widget_id, started_at);
CREATE INDEX IF NOT EXISTS widget_runs_grant ON widget_runs(grant_id);
CREATE TABLE IF NOT EXISTS widget_snapshots(
  grant_id TEXT PRIMARY KEY REFERENCES widget_grants(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  body TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS widget_history(
  grant_id TEXT NOT NULL REFERENCES widget_grants(id) ON DELETE CASCADE,
  slot TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  value REAL NOT NULL,
  PRIMARY KEY(grant_id, slot)
);
CREATE TABLE IF NOT EXISTS widget_progress(
  grant_id TEXT PRIMARY KEY REFERENCES widget_grants(id) ON DELETE CASCADE,
  done_through TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS widget_prefs(
  widget_id TEXT PRIMARY KEY REFERENCES widgets(id) ON DELETE CASCADE,
  default_place TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS widget_draft_requests(
  agent_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  target TEXT,
  hash TEXT NOT NULL CHECK(length(hash) = 64),
  widget_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(agent_id, request_id)
);";

/// The place a weather widget shows first on every device, as the user set
/// it (routes.rs); whether the places it shows still name it is the
/// caller's to check. None when the user set none.
pub(crate) fn default_place(db: &Connection, widget_id: &str) -> Result<Option<String>> {
    Ok(db.query_row("SELECT default_place FROM widget_prefs WHERE widget_id=?1", params![widget_id], |row| row.get(0)).optional()?)
}

/// Sets a weather widget's default place, or clears it (`None`). It is no
/// part of any version: setting it adds none, reads nothing and changes no
/// grant. Gone with its widget.
pub(crate) fn set_default_place(db: &Connection, widget_id: &str, place: Option<&str>) -> Result<()> {
    match place {
        Some(place) => db.execute("INSERT INTO widget_prefs(widget_id,default_place,updated_at) VALUES(?1,?2,?3)
            ON CONFLICT(widget_id) DO UPDATE SET default_place=excluded.default_place, updated_at=excluded.updated_at",
            params![widget_id, place, now()])?,
        None => db.execute("DELETE FROM widget_prefs WHERE widget_id=?1", params![widget_id])?,
    };
    Ok(())
}

/// Clears a weather widget's default place unless `places`, the ids of the
/// places its version enabled now shows, name it.
pub(crate) fn keep_default_place(db: &Connection, widget_id: &str, places: &[&str]) -> Result<()> {
    if default_place(db, widget_id)?.is_some_and(|place| !places.contains(&place.as_str())) {
        set_default_place(db, widget_id, None)?;
    }
    Ok(())
}

/// The tables, made when missing; a Workspace that has them is left as it is.
pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(SCHEMA)?;
    Ok(())
}

/// Text values kept in a column, each with the one word the column holds.
macro_rules! words {
    ($(#[$meta:meta])* $name:ident { $($variant:ident => $word:literal),+ $(,)? }) => {
        $(#[$meta])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        pub(crate) enum $name { $($variant),+ }
        impl $name {
            pub(crate) fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $word),+ }
            }
        }
        impl ToSql for $name {
            fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
                Ok(self.as_str().into())
            }
        }
        impl FromSql for $name {
            fn column_result(value: ValueRef<'_>) -> FromSqlResult<Self> {
                match value.as_str()? {
                    $($word => Ok(Self::$variant),)+
                    other => Err(FromSqlError::Other(format!("{other} is not a {}", stringify!($name)).into())),
                }
            }
        }
    };
}

words!(
    /// A widget's state (design §4.1). A draft has never been enabled.
    State { Draft => "draft", Active => "active", Paused => "paused" });
words!(
    /// Why a widget is paused. The user and an Agent pause it themselves;
    /// Core pauses it on an authentication failure, on failing too often, and
    /// in a backup's copy.
    Paused { User => "user", Agent => "agent", Auth => "auth", Failing => "failing", Restored => "restored" });
words!(
    /// What started a run: its slot, a missed slot made up once, or the user.
    Trigger { Schedule => "schedule", Catchup => "catchup", Manual => "manual" });
words!(
    /// How a run ended (design §4.2).
    RunStatus { Running => "running", Ok => "ok", Failed => "failed", Cancelled => "cancelled", Discarded => "discarded",
        Interrupted => "interrupted" });

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Widget {
    pub(crate) id: String,
    pub(crate) state: State,
    pub(crate) paused: Option<Paused>,
    pub(crate) paused_by: Option<String>,
    /// What the user enabled; None for a draft.
    pub(crate) grant: Option<Grant>,
    pub(crate) epoch: i64,
    pub(crate) next_due: Option<String>,
    pub(crate) retry_at: Option<String>,
    pub(crate) failures: i64,
    pub(crate) last_error: Option<String>,
    pub(crate) last_error_at: Option<String>,
    pub(crate) latest_version: i64,
    pub(crate) created_by: String,
    pub(crate) created_at: String,
    pub(crate) updated_at: String,
}

/// One authorization the user gave: this version with this definition
/// digest, reaching these hosts, read as this account. The account names
/// secret slots and the version of each key, never a key itself; empty when
/// the widget uses none.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Grant {
    pub(crate) id: String,
    pub(crate) version: i64,
    pub(crate) hash: String,
    pub(crate) targets: Vec<String>,
    pub(crate) account: String,
    pub(crate) granted_at: String,
}

/// What the user authorizes when enabling a version.
pub(crate) struct Authorization<'a> {
    pub(crate) version: i64,
    pub(crate) hash: &'a str,
    pub(crate) targets: &'a [String],
    pub(crate) account: &'a str,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Version {
    pub(crate) version: i64,
    pub(crate) spec: Value,
    pub(crate) hash: String,
    pub(crate) author: String,
    pub(crate) created_at: String,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Run {
    pub(crate) id: String,
    pub(crate) widget_id: String,
    pub(crate) grant_id: String,
    pub(crate) epoch: i64,
    pub(crate) slot: String,
    pub(crate) trigger: Trigger,
    pub(crate) missed: i64,
    pub(crate) status: RunStatus,
    pub(crate) reason: Option<String>,
    pub(crate) started_at: String,
    pub(crate) finished_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Snapshot {
    pub(crate) run_id: String,
    pub(crate) observed_at: String,
    pub(crate) body: Value,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Point {
    pub(crate) slot: String,
    pub(crate) observed_at: String,
    pub(crate) value: f64,
}

/// What a run read.
pub(crate) enum Outcome {
    /// What to show, read at `observed_at`, and the value its history keeps.
    Ok { observed_at: String, body: Value, point: Option<f64> },
    /// A fixed reason code (design §6.4), never a response's text.
    Failed { reason: String },
    Cancelled { reason: String },
}

/// What a run's end does to its widget's schedule (schedule.rs decides it).
/// The default changes nothing but what a run always writes.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Then {
    /// After a good read: when the widget is next due. None keeps it.
    pub(crate) next_due: Option<String>,
    /// After a failure: when it is tried again, or that it pauses.
    pub(crate) failure: Option<OnFailure>,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum OnFailure {
    /// Tried again no sooner than `at` (a Retry-After, or a backoff).
    Retry { at: String },
    /// The same read would fail again: tried again no sooner than `at`, and
    /// paused as failing once `pause_after` reads in a row failed.
    Permanent { at: String, pause_after: i64 },
    /// Paused until the user acts: a key refused, missing or changed.
    Pause(Paused),
}

/// A definition's canonical text: object keys in byte order at every level,
/// no white space. Equal definitions have one text, whatever order their keys
/// came in, so the same digest (design §5.2).
pub(crate) fn canonical(spec: &Value) -> String {
    fn write(value: &Value, out: &mut String) {
        match value {
            Value::Object(map) => {
                let mut keys: Vec<&String> = map.keys().collect();
                keys.sort();
                out.push('{');
                for (i, key) in keys.into_iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    out.push_str(&Value::String(key.clone()).to_string());
                    out.push(':');
                    write(&map[key], out);
                }
                out.push('}');
            }
            Value::Array(items) => {
                out.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    write(item, out);
                }
                out.push(']');
            }
            other => out.push_str(&other.to_string()),
        }
    }
    let mut out = String::new();
    write(spec, &mut out);
    out
}

/// The SHA-256 of a definition's canonical text, in lower-case hex.
pub(crate) fn digest(spec: &Value) -> String {
    format!("{:x}", Sha256::digest(canonical(spec).as_bytes()))
}

/// A new widget, a draft, with `spec` as its version 1.
pub(crate) fn create(db: &Connection, author: &str, spec: &Value) -> Result<(String, Version)> {
    let tx = db.unchecked_transaction()?;
    let created = create_in(&tx, author, spec)?;
    tx.commit()?;
    Ok(created)
}

/// `create`, in a transaction the caller holds and commits.
pub(crate) fn create_in(tx: &Connection, author: &str, spec: &Value) -> Result<(String, Version)> {
    ensure!(spec.is_object(), "invalid_input: a widget definition is a JSON object");
    let (id, at) = (format!("w-{}", uuid::Uuid::new_v4()), now());
    tx.execute("INSERT INTO widgets(id,state,created_by,created_at,updated_at) VALUES(?1,'draft',?2,?3,?3)",
        params![id, author, at])?;
    let version = insert_version(tx, &id, 1, author, spec, &at)?;
    Ok((id, version))
}

/// The author of what the user drafts on Home (routes.rs); an Agent's
/// drafts are kept under its id (tools.rs).
pub(crate) const USER: &str = "user";

/// A new version of a widget, which stays a draft until the user enables it:
/// a widget's enabled version keeps running meanwhile. A definition that is
/// its latest version (`reuses`) is that version.
pub(crate) fn add_version(db: &Connection, widget_id: &str, author: &str, spec: &Value) -> Result<Version> {
    let tx = db.unchecked_transaction()?;
    let (version, _) = add_version_in(&tx, widget_id, author, spec)?;
    tx.commit()?;
    Ok(version)
}

/// `add_version`, in a transaction the caller holds and commits; true when
/// the version is new.
pub(crate) fn add_version_in(tx: &Connection, widget_id: &str, author: &str, spec: &Value) -> Result<(Version, bool)> {
    ensure!(spec.is_object(), "invalid_input: a widget definition is a JSON object");
    let latest = latest_version(tx, widget_id)?.with_context(|| format!("not_found: no widget {widget_id}"))?;
    if reuses(&latest, author, spec) {
        return Ok((latest, false));
    }
    let at = now();
    let version = insert_version(tx, widget_id, latest.version + 1, author, spec, &at)?;
    tx.execute("UPDATE widgets SET updated_at=?2 WHERE id=?1", params![widget_id, at])?;
    Ok((version, true))
}

/// Whether `author`'s definition `spec` is the widget's latest version as it
/// stands, so that keeping it adds no version (`add_version_in`, in the same
/// transaction).
pub(crate) fn is_latest(tx: &Connection, widget_id: &str, author: &str, spec: &Value) -> Result<bool> {
    let latest = latest_version(tx, widget_id)?.with_context(|| format!("not_found: no widget {widget_id}"))?;
    Ok(reuses(&latest, author, spec))
}

/// The one rule for whether a definition is `latest` rather than a new
/// version. The user reads every definition, so theirs is any equal latest
/// version. An Agent's is only its own latest version: whether the user's or
/// another Agent's definition equals its own is not the Agent's to learn
/// (task comment 15770), so after their version it always drafts a new one,
/// whatever it holds.
fn reuses(latest: &Version, author: &str, spec: &Value) -> bool {
    latest.hash == digest(spec) && (author == USER || latest.author == author)
}

/// What an Agent's draft request kept (tools.rs): the widget it named, if
/// any, the digest of the definition it gave, and the version it answered.
#[derive(Debug)]
pub(crate) struct DraftRequest {
    pub(crate) target: Option<String>,
    pub(crate) hash: String,
    pub(crate) widget_id: String,
    pub(crate) version: i64,
}

/// The draft request `request` of Agent `agent`, if it made one. The row
/// stays when its widget is deleted, so a late retry never drafts it again.
pub(crate) fn draft_request(db: &Connection, agent: &str, request: &str) -> Result<Option<DraftRequest>> {
    Ok(db.query_row("SELECT target,hash,widget_id,version FROM widget_draft_requests WHERE agent_id=?1 AND request_id=?2",
        params![agent, request], |row| Ok(DraftRequest { target: row.get(0)?, hash: row.get(1)?, widget_id: row.get(2)?, version: row.get(3)? }))
        .optional()?)
}

pub(crate) fn record_draft_request(db: &Connection, agent: &str, request: &str, kept: &DraftRequest) -> Result<()> {
    db.execute("INSERT INTO widget_draft_requests(agent_id,request_id,target,hash,widget_id,version,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![agent, request, kept.target, kept.hash, kept.widget_id, kept.version, now()])?;
    Ok(())
}

/// How many widgets were never enabled.
pub(crate) fn draft_count(db: &Connection) -> Result<i64> {
    Ok(db.query_row("SELECT COUNT(*) FROM widgets WHERE state='draft'", [], |row| row.get(0))?)
}

/// A widget's versions after the one it is enabled with (all of a draft's):
/// those the user has not enabled.
pub(crate) fn versions_after(db: &Connection, widget_id: &str, enabled: Option<i64>) -> Result<i64> {
    Ok(db.query_row("SELECT COUNT(*) FROM widget_versions WHERE widget_id=?1 AND version>?2", params![widget_id, enabled.unwrap_or(0)],
        |row| row.get(0))?)
}

fn insert_version(db: &Connection, widget_id: &str, version: i64, author: &str, spec: &Value, at: &str) -> Result<Version> {
    let hash = digest(spec);
    db.execute("INSERT INTO widget_versions(widget_id,version,spec,hash,author,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
        params![widget_id, version, canonical(spec), hash, author, at])?;
    Ok(Version { version, spec: spec.clone(), hash, author: author.into(), created_at: at.into() })
}

/// The user enables a version, authorizing exactly what `auth` names. Each
/// enable is a new grant: what was read under an earlier one (its snapshot
/// and history) goes, and a run still going under it is cancelled, so its
/// result is never written. The widget is due at once.
pub(crate) fn enable(db: &Connection, widget_id: &str, auth: &Authorization) -> Result<Grant> {
    let tx = db.unchecked_transaction()?;
    state(&tx, widget_id)?;
    let hash: Option<String> = tx.query_row("SELECT hash FROM widget_versions WHERE widget_id=?1 AND version=?2",
        params![widget_id, auth.version], |row| row.get(0)).optional()?;
    let hash = hash.with_context(|| format!("not_found: widget {widget_id} has no version {}", auth.version))?;
    ensure!(hash == auth.hash, "hash_mismatch: version {} of widget {widget_id} is not the definition enabled", auth.version);
    let grant = Grant {
        id: format!("g-{}", uuid::Uuid::new_v4()),
        version: auth.version,
        hash,
        targets: auth.targets.to_vec(),
        account: auth.account.into(),
        granted_at: now(),
    };
    tx.execute("INSERT INTO widget_grants(id,widget_id,version,hash,targets,account,granted_at) VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![grant.id, widget_id, grant.version, grant.hash, serde_json::to_string(&grant.targets)?, grant.account,
            grant.granted_at])?;
    end_running(&tx, widget_id, RunStatus::Cancelled, SUPERSEDED, &grant.granted_at)?;
    for table in ["widget_snapshots", "widget_history"] {
        tx.execute(&format!("DELETE FROM {table} WHERE grant_id IN (SELECT id FROM widget_grants WHERE widget_id=?1 AND id<>?2)"),
            params![widget_id, grant.id])?;
    }
    tx.execute(
        "UPDATE widgets SET state='active',paused_reason=NULL,paused_by=NULL,grant_id=?2,epoch=epoch+1,next_due=?3,retry_at=NULL,
         failures=0,last_error=NULL,last_error_at=NULL,updated_at=?3 WHERE id=?1",
        params![widget_id, grant.id, grant.granted_at])?;
    tx.commit()?;
    Ok(grant)
}

/// Pauses an enabled widget, cancelling a run still going. False when it is
/// paused already, which keeps its first reason. A draft has nothing to pause.
pub(crate) fn pause(db: &Connection, widget_id: &str, why: Paused, by: Option<&str>) -> Result<bool> {
    let tx = db.unchecked_transaction()?;
    match state(&tx, widget_id)? {
        State::Draft => bail!("not_enabled: widget {widget_id} is a draft; nothing of it runs"),
        State::Paused => return Ok(false),
        State::Active => {}
    }
    let at = now();
    end_running(&tx, widget_id, RunStatus::Cancelled, PAUSED, &at)?;
    tx.execute(
        "UPDATE widgets SET state='paused',paused_reason=?2,paused_by=?3,epoch=epoch+1,next_due=NULL,retry_at=NULL,updated_at=?4
         WHERE id=?1",
        params![widget_id, why, by, at])?;
    tx.commit()?;
    Ok(true)
}

/// Pauses an active widget as failing, saying why (`reason`, a fixed code,
/// as its last error), and ends the run it has going as cancelled for that
/// reason: what turning transforms off does to a widget whose version runs
/// one (design r2 §4.10). False when it is not active, which keeps it as it is.
pub(crate) fn pause_failing(db: &Connection, widget_id: &str, reason: &str) -> Result<bool> {
    let tx = db.unchecked_transaction()?;
    if state(&tx, widget_id)? != State::Active {
        return Ok(false);
    }
    let at = now();
    end_running(&tx, widget_id, RunStatus::Cancelled, reason, &at)?;
    tx.execute(
        "UPDATE widgets SET state='paused',paused_reason=?2,paused_by=NULL,epoch=epoch+1,next_due=NULL,retry_at=NULL,last_error=?3,
         last_error_at=?4,updated_at=?4 WHERE id=?1",
        params![widget_id, Paused::Failing, reason, at])?;
    tx.commit()?;
    Ok(true)
}

/// Resumes a paused widget under the grant it has: never a newer draft, and
/// never a widget that was not enabled. `now` is what that version would be
/// authorized for today (authorize.rs, from the keys as they are): unless it
/// is the grant exactly (version, digest, hosts, and each slot's key
/// version), nothing changes and the user enables the widget again instead.
/// It is due at once. False when it is active already.
pub(crate) fn resume(db: &Connection, widget_id: &str, now: &Authorization) -> Result<bool> {
    let tx = db.unchecked_transaction()?;
    match state(&tx, widget_id)? {
        State::Draft => bail!("not_enabled: widget {widget_id} was never enabled; only the user enables a version"),
        State::Active => return Ok(false),
        State::Paused => {}
    }
    let grant = granted(&tx, widget_id)?;
    ensure!(grant.version == now.version && grant.hash == now.hash && grant.targets == now.targets && grant.account == now.account,
        "grant_changed: widget {widget_id} was enabled for other hosts or keys than it would reach now; the user enables it again");
    tx.execute(
        "UPDATE widgets SET state='active',paused_reason=NULL,paused_by=NULL,epoch=epoch+1,next_due=?2,retry_at=NULL,failures=0,
         updated_at=?2 WHERE id=?1",
        params![widget_id, crate::model::now()])?;
    tx.commit()?;
    Ok(true)
}

fn granted(db: &Connection, widget_id: &str) -> Result<Grant> {
    widget(db, widget_id)?.and_then(|widget| widget.grant).with_context(|| format!("not_enabled: widget {widget_id} has no grant"))
}

/// Deletes a widget with everything kept of it. False when there is none.
pub(crate) fn delete(db: &Connection, widget_id: &str) -> Result<bool> {
    Ok(db.execute("DELETE FROM widgets WHERE id=?1", [widget_id])? > 0)
}

/// Starts a run of an active widget under its grant as it is now. None when
/// the widget is not active or a run of it is still going.
pub(crate) fn start_run(db: &Connection, widget_id: &str, slot: &str, trigger: Trigger, missed: i64) -> Result<Option<Run>> {
    let tx = db.unchecked_transaction()?;
    let now_active: Option<(State, Option<String>, i64)> = tx.query_row(
        "SELECT state,grant_id,epoch FROM widgets WHERE id=?1", [widget_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .optional()?;
    let Some((State::Active, Some(grant_id), epoch)) = now_active else {
        return Ok(None);
    };
    let running: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM widget_runs WHERE widget_id=?1 AND status='running')",
        [widget_id], |row| row.get(0))?;
    if running {
        return Ok(None);
    }
    let run = Run {
        id: format!("r-{}", uuid::Uuid::new_v4()),
        widget_id: widget_id.into(),
        grant_id,
        epoch,
        slot: slot.into(),
        trigger,
        missed,
        status: RunStatus::Running,
        reason: None,
        started_at: now(),
        finished_at: None,
    };
    tx.execute(
        "INSERT INTO widget_runs(id,widget_id,grant_id,epoch,slot,trigger,missed,status,started_at) VALUES(?1,?2,?3,?4,?5,?6,?7,'running',?8)",
        params![run.id, run.widget_id, run.grant_id, run.epoch, run.slot, run.trigger, run.missed, run.started_at])?;
    tx.commit()?;
    Ok(Some(run))
}

/// Ends a run with what it read, and says how it ended. What it read is
/// written only while the widget is still active under the grant and epoch
/// the run started with, and only once for its slot; otherwise the run is
/// discarded. A run already ended (cancelled, interrupted), or gone with its
/// widget, stays as it is and nothing is written. History keeps the newest
/// `history_points` values of the grant. The schedule is left as it is.
#[cfg(test)]
pub(crate) fn finish_run(db: &Connection, run_id: &str, outcome: Outcome, history_points: usize) -> Result<RunStatus> {
    commit(db, run_id, outcome, history_points, &Then::default())
}

/// The slot of a scheduled read a grant last wrote, kept apart from its
/// runs: runs are pruned to the newest `RUNS_KEPT`, and with them the rows
/// `widget_runs_ok_once` covers, but no slot at or before this one is written
/// again, after a restart, a clock set back or a catch-up. Slots are UTC
/// times in one fixed-width form (schedule.rs `slot_text`), so text order is
/// time order. None before the grant's first scheduled read.
pub(crate) fn done_through(db: &Connection, grant_id: &str) -> Result<Option<String>> {
    Ok(db.query_row("SELECT done_through FROM widget_progress WHERE grant_id=?1", [grant_id], |row| row.get(0)).optional()?)
}

/// `finish_run`, and what its end does to the schedule (`then`), in the same
/// transaction: a late or superseded run changes neither.
pub(crate) fn commit(db: &Connection, run_id: &str, outcome: Outcome, history_points: usize, then: &Then) -> Result<RunStatus> {
    let tx = db.unchecked_transaction()?;
    let Some(run) = tx.query_row(&format!("{RUN} WHERE id=?1"), [run_id], run_row).optional()? else {
        return Ok(RunStatus::Discarded);
    };
    if run.status != RunStatus::Running {
        return Ok(run.status);
    }
    let current: Option<(State, Option<String>, i64)> = tx.query_row(
        "SELECT state,grant_id,epoch FROM widgets WHERE id=?1", [&run.widget_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .optional()?;
    let same = matches!(&current, Some((State::Active, Some(grant), epoch)) if *grant == run.grant_id && *epoch == run.epoch);
    let at = now();
    let (status, reason) = match outcome {
        Outcome::Cancelled { reason } => (RunStatus::Cancelled, Some(reason)),
        _ if !same => (RunStatus::Discarded, Some(SUPERSEDED.to_owned())),
        Outcome::Ok { observed_at, body, point } => {
            let scheduled = run.trigger != Trigger::Manual;
            let done: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM widget_runs WHERE grant_id=?1 AND slot=?2 AND status='ok')",
                params![run.grant_id, run.slot], |row| row.get(0))?;
            let passed = scheduled && done_through(&tx, &run.grant_id)?.is_some_and(|through| run.slot <= through);
            if done || passed {
                (RunStatus::Discarded, Some(SLOT_DONE.to_owned()))
            } else {
                tx.execute(
                    "INSERT INTO widget_snapshots(grant_id,run_id,observed_at,body) VALUES(?1,?2,?3,?4)
                     ON CONFLICT(grant_id) DO UPDATE SET run_id=excluded.run_id,observed_at=excluded.observed_at,body=excluded.body",
                    params![run.grant_id, run.id, observed_at, serde_json::to_string(&body)?])?;
                if let Some(value) = point.filter(|value| value.is_finite() && history_points > 0) {
                    tx.execute("INSERT OR REPLACE INTO widget_history(grant_id,slot,observed_at,value) VALUES(?1,?2,?3,?4)",
                        params![run.grant_id, run.slot, observed_at, value])?;
                    tx.execute(
                        "DELETE FROM widget_history WHERE grant_id=?1 AND slot NOT IN
                         (SELECT slot FROM widget_history WHERE grant_id=?1 ORDER BY observed_at DESC, slot DESC LIMIT ?2)",
                        params![run.grant_id, i64::try_from(history_points)?])?;
                }
                if scheduled {
                    tx.execute("INSERT INTO widget_progress(grant_id,done_through) VALUES(?1,?2)
                        ON CONFLICT(grant_id) DO UPDATE SET done_through=MAX(done_through,excluded.done_through)",
                        params![run.grant_id, run.slot])?;
                }
                tx.execute("UPDATE widgets SET failures=0,last_error=NULL,last_error_at=NULL,retry_at=NULL,
                    next_due=COALESCE(?3,next_due),updated_at=?2 WHERE id=?1",
                    params![run.widget_id, at, then.next_due])?;
                (RunStatus::Ok, None)
            }
        }
        Outcome::Failed { reason } => {
            tx.execute("UPDATE widgets SET failures=failures+1,last_error=?2,last_error_at=?3,updated_at=?3 WHERE id=?1",
                params![run.widget_id, reason, at])?;
            let failures: i64 = tx.query_row("SELECT failures FROM widgets WHERE id=?1", [&run.widget_id], |row| row.get(0))?;
            let pause = match &then.failure {
                None => None,
                Some(OnFailure::Pause(why)) => Some(*why),
                Some(OnFailure::Permanent { pause_after, .. }) if failures >= *pause_after => Some(Paused::Failing),
                Some(OnFailure::Retry { at: retry } | OnFailure::Permanent { at: retry, .. }) => {
                    tx.execute("UPDATE widgets SET retry_at=?2 WHERE id=?1", params![run.widget_id, retry])?;
                    None
                }
            };
            if let Some(why) = pause {
                tx.execute("UPDATE widgets SET state='paused',paused_reason=?2,paused_by=NULL,epoch=epoch+1,next_due=NULL,retry_at=NULL
                    WHERE id=?1", params![run.widget_id, why])?;
            }
            (RunStatus::Failed, Some(reason))
        }
    };
    tx.execute("UPDATE widget_runs SET status=?2,reason=?3,finished_at=?4 WHERE id=?1", params![run.id, status, reason, at])?;
    tx.execute(
        "DELETE FROM widget_runs WHERE widget_id=?1 AND status<>'running' AND id NOT IN
         (SELECT id FROM widget_runs WHERE widget_id=?1 ORDER BY started_at DESC, rowid DESC LIMIT ?2)",
        params![run.widget_id, RUNS_KEPT])?;
    tx.commit()?;
    Ok(status)
}

/// Moves an active widget's next slot on without a read, when the slot due
/// was written already: only while it is still at `epoch`.
pub(crate) fn advance(db: &Connection, widget_id: &str, epoch: i64, next_due: &str) -> Result<bool> {
    Ok(db.execute("UPDATE widgets SET next_due=?3 WHERE id=?1 AND epoch=?2 AND state='active'", params![widget_id, epoch, next_due])? > 0)
}

/// How many widgets are active.
pub(crate) fn active_count(db: &Connection) -> Result<i64> {
    Ok(db.query_row("SELECT COUNT(*) FROM widgets WHERE state='active'", [], |row| row.get(0))?)
}

/// A widget's newest good run under its grant now, as (run, when it ended).
pub(crate) fn last_ok(db: &Connection, widget_id: &str) -> Result<Option<(String, String)>> {
    Ok(db.query_row(
        "SELECT r.id,r.finished_at FROM widget_runs r JOIN widgets w ON w.id=r.widget_id AND w.grant_id=r.grant_id
         WHERE r.widget_id=?1 AND r.status='ok' ORDER BY r.finished_at DESC LIMIT 1",
        [widget_id], |row| Ok((row.get(0)?, row.get(1)?))).optional()?)
}

/// Marks the runs an earlier Core process left going as interrupted: no
/// result of theirs can come any more. Called as Core opens the Workspace.
pub(crate) fn interrupt_unfinished(db: &Connection) -> Result<usize> {
    Ok(db.execute("UPDATE widget_runs SET status='interrupted',reason=?1,finished_at=?2 WHERE status='running'",
        params![CORE_STOPPED, now()])?)
}

/// Pauses every enabled widget in `db`, the copy a backup holds
/// (workspace_backup.rs `finish_copy`), saying it was restored, and ends the
/// runs it shows going as interrupted. Drafts stay drafts: nothing in the copy
/// is enabled that was not, and a restored Workspace reads nothing until the
/// user resumes each widget there. The Workspace backed up is not touched.
/// Answers how many widgets it paused; a database made before widgets has none.
pub(crate) fn pause_for_backup(db: &Connection) -> Result<usize> {
    if !has_widgets(db)? {
        return Ok(0);
    }
    let (tx, at) = (db.unchecked_transaction()?, now());
    tx.execute("UPDATE widget_runs SET status='interrupted',reason=?1,finished_at=?2 WHERE status='running'", params![BACKUP, at])?;
    let paused = tx.execute(
        "UPDATE widgets SET state='paused',paused_reason='restored',paused_by=NULL,epoch=epoch+1,next_due=NULL,retry_at=NULL,
         updated_at=?1 WHERE state IN ('active','paused')",
        [&at])?;
    tx.commit()?;
    Ok(paused)
}

/// How many widgets a database holds paused because it is a backup's copy;
/// none in a database made before widgets. A restore says it paused widgets
/// only when there are some (workspace_backup.rs `restore_with`).
pub(crate) fn restored(db: &Connection) -> Result<i64> {
    if !has_widgets(db)? {
        return Ok(0);
    }
    Ok(db.query_row("SELECT COUNT(*) FROM widgets WHERE paused_reason='restored'", [], |row| row.get(0))?)
}

fn has_widgets(db: &Connection) -> Result<bool> {
    Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='widgets')", [], |row| row.get(0))?)
}

/// Ends the run of a widget still going, as `status` with `reason`.
fn end_running(db: &Connection, widget_id: &str, status: RunStatus, reason: &str, at: &str) -> Result<usize> {
    Ok(db.execute("UPDATE widget_runs SET status=?2,reason=?3,finished_at=?4 WHERE widget_id=?1 AND status='running'",
        params![widget_id, status, reason, at])?)
}

fn state(db: &Connection, widget_id: &str) -> Result<State> {
    db.query_row("SELECT state FROM widgets WHERE id=?1", [widget_id], |row| row.get(0)).optional()?
        .with_context(|| format!("not_found: no widget {widget_id}"))
}

const WIDGET: &str = "SELECT w.id,w.state,w.paused_reason,w.paused_by,w.epoch,w.next_due,w.retry_at,w.failures,w.last_error,
    w.last_error_at,w.created_by,w.created_at,w.updated_at,
    (SELECT MAX(v.version) FROM widget_versions v WHERE v.widget_id=w.id),
    g.id,g.version,g.hash,g.targets,g.account,g.granted_at
    FROM widgets w LEFT JOIN widget_grants g ON g.id=w.grant_id";

fn widget_row(row: &Row) -> rusqlite::Result<Widget> {
    let grant = match row.get::<_, Option<String>>(14)? {
        None => None,
        Some(id) => {
            let targets: String = row.get(17)?;
            Some(Grant {
                id,
                version: row.get(15)?,
                hash: row.get(16)?,
                targets: serde_json::from_str(&targets)
                    .map_err(|error| rusqlite::Error::FromSqlConversionFailure(17, rusqlite::types::Type::Text, error.into()))?,
                account: row.get(18)?,
                granted_at: row.get(19)?,
            })
        }
    };
    Ok(Widget {
        id: row.get(0)?,
        state: row.get(1)?,
        paused: row.get(2)?,
        paused_by: row.get(3)?,
        grant,
        epoch: row.get(4)?,
        next_due: row.get(5)?,
        retry_at: row.get(6)?,
        failures: row.get(7)?,
        last_error: row.get(8)?,
        last_error_at: row.get(9)?,
        created_by: row.get(10)?,
        created_at: row.get(11)?,
        updated_at: row.get(12)?,
        latest_version: row.get(13)?,
    })
}

pub(crate) fn widget(db: &Connection, widget_id: &str) -> Result<Option<Widget>> {
    Ok(db.query_row(&format!("{WIDGET} WHERE w.id=?1"), [widget_id], widget_row).optional()?)
}

/// Every widget, oldest first.
pub(crate) fn list(db: &Connection) -> Result<Vec<Widget>> {
    let mut query = db.prepare(&format!("{WIDGET} ORDER BY w.created_at, w.id"))?;
    let rows = query.query_map([], widget_row)?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn version_row(row: &Row) -> rusqlite::Result<Version> {
    let spec: String = row.get(1)?;
    Ok(Version {
        version: row.get(0)?,
        spec: serde_json::from_str(&spec)
            .map_err(|error| rusqlite::Error::FromSqlConversionFailure(1, rusqlite::types::Type::Text, error.into()))?,
        hash: row.get(2)?,
        author: row.get(3)?,
        created_at: row.get(4)?,
    })
}

pub(crate) fn version(db: &Connection, widget_id: &str, version: i64) -> Result<Option<Version>> {
    Ok(db.query_row("SELECT version,spec,hash,author,created_at FROM widget_versions WHERE widget_id=?1 AND version=?2",
        params![widget_id, version], version_row).optional()?)
}

/// A widget's versions, newest first, at most `limit`.
pub(crate) fn versions(db: &Connection, widget_id: &str, limit: i64) -> Result<Vec<Version>> {
    let mut query = db.prepare(
        "SELECT version,spec,hash,author,created_at FROM widget_versions WHERE widget_id=?1 ORDER BY version DESC LIMIT ?2")?;
    let rows = query.query_map(params![widget_id, limit], version_row)?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn latest_version(db: &Connection, widget_id: &str) -> Result<Option<Version>> {
    Ok(db.query_row(
        "SELECT version,spec,hash,author,created_at FROM widget_versions WHERE widget_id=?1 ORDER BY version DESC LIMIT 1",
        [widget_id], version_row).optional()?)
}

/// The last good read of a widget under the grant it has now; none for a
/// draft, or before its grant's first good read.
pub(crate) fn snapshot(db: &Connection, widget_id: &str) -> Result<Option<Snapshot>> {
    let row: Option<(String, String, String)> = db.query_row(
        "SELECT s.run_id,s.observed_at,s.body FROM widgets w JOIN widget_snapshots s ON s.grant_id=w.grant_id WHERE w.id=?1",
        [widget_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).optional()?;
    row.map(|(run_id, observed_at, body)| -> Result<Snapshot> {
        Ok(Snapshot { run_id, observed_at, body: serde_json::from_str(&body)? })
    })
    .transpose()
}

/// The history of a widget's grant now, oldest first.
pub(crate) fn history(db: &Connection, widget_id: &str) -> Result<Vec<Point>> {
    let mut query = db.prepare(
        "SELECT h.slot,h.observed_at,h.value FROM widgets w JOIN widget_history h ON h.grant_id=w.grant_id WHERE w.id=?1
         ORDER BY h.observed_at, h.slot")?;
    let rows = query.query_map([widget_id], |row| Ok(Point { slot: row.get(0)?, observed_at: row.get(1)?, value: row.get(2)? }))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// The history of grant `grant_id`, oldest first: a run's own, whatever
/// grant its widget has since.
pub(crate) fn grant_history(db: &Connection, grant_id: &str) -> Result<Vec<Point>> {
    let mut query = db.prepare("SELECT slot,observed_at,value FROM widget_history WHERE grant_id=?1 ORDER BY observed_at, slot")?;
    let rows = query.query_map([grant_id], |row| Ok(Point { slot: row.get(0)?, observed_at: row.get(1)?, value: row.get(2)? }))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

const RUN: &str = "SELECT id,widget_id,grant_id,epoch,slot,trigger,missed,status,reason,started_at,finished_at FROM widget_runs";

fn run_row(row: &Row) -> rusqlite::Result<Run> {
    Ok(Run {
        id: row.get(0)?,
        widget_id: row.get(1)?,
        grant_id: row.get(2)?,
        epoch: row.get(3)?,
        slot: row.get(4)?,
        trigger: row.get(5)?,
        missed: row.get(6)?,
        status: row.get(7)?,
        reason: row.get(8)?,
        started_at: row.get(9)?,
        finished_at: row.get(10)?,
    })
}

#[cfg(test)]
pub(crate) fn run(db: &Connection, run_id: &str) -> Result<Option<Run>> {
    Ok(db.query_row(&format!("{RUN} WHERE id=?1"), [run_id], run_row).optional()?)
}

/// A widget's runs, newest first.
pub(crate) fn runs(db: &Connection, widget_id: &str) -> Result<Vec<Run>> {
    let mut query = db.prepare(&format!("{RUN} WHERE widget_id=?1 ORDER BY started_at DESC, rowid DESC"))?;
    let rows = query.query_map([widget_id], run_row)?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}
