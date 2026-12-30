//! Home widgets Core refreshes in the background (YN-296; design §3, §4, §8,
//! with the lead's bounds in task comment 15581).
//!
//! A widget is a definition the user enabled: a fixed public HTTPS read with
//! a field mapping, or the subscription quota reader. Core fetches it on its
//! own schedule and keeps what it read as a snapshot of its own, apart from
//! the Project Brief: no message, Turn, Brief version or unread is written.
//!
//! Slice 1a is the data: the tables, their writes and reads, and the backup
//! copy. Slice 1b is the controlled read and its bounds: the definition
//! format (spec.rs), where a widget may connect (address.rs), the widget key
//! file (secrets.rs), the read itself (fetch.rs) and what the user authorizes
//! (authorize.rs). Slice 1c runs them: the scheduler and the user's actions
//! (schedule.rs), what a read shows (map.rs), the limits the user sets
//! (limits.rs) and the user's routes (routes.rs), each refusing an Agent's
//! credential. PR2 adds usage widgets (quota_source.rs): the quota reader's
//! readings of the exact accounts the user granted, read for them on the
//! reader's own passes. PR3 gives Agents two MCP tools (tools.rs):
//! `widget_draft`, which keeps a definition as a draft and reads nothing, and
//! `widget_get`, the widgets' metadata without their data. Phase 2's PR 2-1
//! (design r2) reads a chain of steps on one host (chain.rs, spec 2), checks
//! each step again right before it is sent (guard.rs), and enables a spec 2
//! version only with the ID of a trial of its very offer.
//! PR 2-2 adds the transform runner, apart from every widget: the binary
//! (src/bin/yuzuno-widget-run.rs) and how Core checks and starts it
//! (runner.rs). PR 2-4 lets a spec 2 definition carry a transform
//! (transform.rs): drafted and shown with its code, tried only with the
//! user's confirmation of that very code, and run with the fields it names
//! alone. PR 2-5 opens transforms on Linux x86_64 alone; elsewhere none is
//! tried or run. R-130 (YN-309) adds weather widgets (weather.rs, spec 3):
//! the places the user picked, one Open-Meteo read Core writes for them all,
//! a place search the user asks for and the place shown first.
//!
//! - `widgets`: one row per widget, in one of three states. A draft has never
//!   been enabled and has no grant. Active and paused widgets have the grant
//!   the user gave, which names the exact version and definition digest it
//!   enabled, the hosts it reaches and the account it reads as.
//! - `widget_versions`: every definition, canonical JSON and its SHA-256. An
//!   Agent's change is always a new version; the enabled one keeps its grant
//!   until the user enables another.
//! - `widget_grants`: each authorization, kept by ID. Runs, the snapshot and
//!   the history all belong to one grant, so a new version or account never
//!   shows a value read under another.
//! - `widget_runs`: each read, the newest 200 per widget. At most one runs
//!   per widget at once, and a slot of a grant succeeds at most once: the
//!   last slot a grant wrote stays in `widget_progress` when its run is
//!   pruned, and no slot at or before it is written again. A run commits only while the
//!   widget is still active under the same grant and epoch it started with:
//!   the epoch changes on every pause, resume, enable and backup copy, so a
//!   late result never writes back across one.
//! - `widget_snapshots`, `widget_history`: what the last good read shows, and
//!   its short history of values.
//! - `widget_draft_requests`: each Agent's draft request by its requestId,
//!   so a retry is the same draft (tools.rs).
//! - `widget_prefs`: the place a weather widget shows first, as the user set
//!   it on any device; no part of a version or grant, and gone with its
//!   widget.
//!
//! No table holds a secret: a definition names key slots only, and the keys
//! live in the Workspace's `secrets` folder (secrets.rs), which a backup never
//! copies (workspace_backup.rs). The copy a backup holds has every enabled
//! widget paused, saying it was restored, and drafts left drafts
//! (`pause_for_backup`): a restored Workspace never reads beside this one.
mod address;
mod authorize;
mod chain;
mod fetch;
mod guard;
mod limits;
mod map;
mod quota_source;
pub(crate) mod routes;
pub mod runner;
mod schedule;
mod secrets;
mod spec;
pub(crate) mod store;
pub(crate) mod tools;
mod transform;
mod weather;

#[cfg(test)]
mod authorize_tests;
#[cfg(test)]
mod chain_tests;
#[cfg(test)]
mod fetch_tests;
#[cfg(test)]
mod map_tests;
#[cfg(test)]
mod quota_source_tests;
#[cfg(test)]
mod schedule_tests;
#[cfg(test)]
mod spec_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod tools_tests;
#[cfg(test)]
mod transform_tests;
#[cfg(test)]
mod weather_tests;

pub(crate) use quota_source::standing;
pub(crate) use schedule::Service;
pub(crate) use store::{interrupt_unfinished, migrate, pause_for_backup, restored};
