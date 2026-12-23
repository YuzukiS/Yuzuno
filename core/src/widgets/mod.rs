//! Home widgets Core refreshes in the background (YN-296; design §3, §4, §8,
//! with the lead's bounds in task comment 15581).
//!
//! A widget is a definition the user enabled: a fixed public HTTPS read with
//! a field mapping, or the subscription quota reader. Core fetches it on its
//! own schedule and keeps what it read as a snapshot of its own, apart from
//! the Project Brief: no message, Turn, Brief version or unread is written.
//!
//! This slice (1a) is the data only: the tables, their writes and reads, and
//! the backup copy. Nothing here reads the network, schedules, or is reached
//! by a route or an MCP tool; those are slices 1b and 1c.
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
//! - `widget_runs`: each read. At most one runs per widget at once, and a
//!   slot of a grant succeeds at most once. A run commits only while the
//!   widget is still active under the same grant and epoch it started with:
//!   the epoch changes on every pause, resume, enable and backup copy, so a
//!   late result never writes back across one.
//! - `widget_snapshots`, `widget_history`: what the last good read shows, and
//!   its short history of values.
//!
//! No table holds a secret: a definition names secret slots only, and the
//! values live in the Workspace's `secrets` folder, which a backup never
//! copies (workspace_backup.rs). The copy a backup holds has every enabled
//! widget paused, saying it was restored, and drafts left drafts
//! (`pause_for_backup`): a restored Workspace never reads beside this one.
pub(crate) mod store;

#[cfg(test)]
mod tests;

pub(crate) use store::{interrupt_unfinished, migrate, pause_for_backup};
