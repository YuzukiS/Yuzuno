//! What a widget's read checks again before it goes on, and the trials that
//! may enable a version (YN-296 phase 2, design r2 §3.5, §5.2–5.3, PR 2-1).
//!
//! - **The run guard** (`run`). A run may wait for its turn at a host, share
//!   another widget's request, or read a cached value, and the user may
//!   pause the widget, enable another version or set a key again meanwhile.
//!   So before each step sends its request (after any wait for its turn) or
//!   takes a cached value, the run checks in one read that the widget is
//!   still active under the grant and epoch it started with, that the
//!   step's host is one the grant names, and that every key of the chain
//!   is still the version the grant names: a step goes on only under the
//!   whole scope the user enabled (design r2 §5.2), though it sends only its
//!   own keys. A key an earlier step sent, set again while that step was
//!   under way, so stops a later step that sends another key or none. A
//!   read of a list the user chooses also checks that the list is still
//!   the revision it was read at (`listed`, lead comment 17196 §1): a place
//!   added, removed or moved since sends nothing more of the list before.
//!   Otherwise the run stops there: no later request is sent and nothing is
//!   written. A request a run shares sends nothing for it; its next step,
//!   or its write (store.rs `commit`), checks again.
//! - **The write guard** (`written`, design r2 §3.5, the write). A run's
//!   answer is written only while every key of its grant is still the
//!   version granted: a key set again or removed while its last request was
//!   under way leaves the snapshot, the history and the slots done as they
//!   were, and the widget pauses for its key. It is read under the database
//!   writer, with the keys held steady to the write (secrets.rs
//!   `Keys::steady`), so no key changes between the check and the write.
//! - **The trial guard** (`trial`). A trial reads with the keys Core
//!   checked before its first request (authorize.rs `trial`): each step
//!   checks that the version is still there (not deleted) and that every key
//!   of the chain is still that version.
//! - **Trial IDs** (`TrialBook`). A trial that read every step, showed what
//!   Home would, and whose scope held to its end gives a trial ID. Enabling a
//!   spec 2 version takes one, once, for the same scope, within
//!   `TRIAL_FOR`. They are kept in memory only: a Core that restarts has
//!   none, and the user tries the version again.
use super::{
    choices::{self, Chosen},
    fetch::Failure,
    secrets::Keys,
    store::{self, State},
};
use rusqlite::Connection;
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    sync::Mutex,
    time::{Duration, Instant},
};

/// How long a trial's ID may enable its version.
pub(crate) const TRIAL_FOR: Duration = Duration::from_secs(30 * 60);
/// Trial IDs kept at most; the oldest goes first.
const TRIALS_KEPT: usize = 256;

/// Why a run or a trial stops before a step.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Stop {
    /// The widget left the grant or epoch the run started under (paused,
    /// enabled again, deleted, restored), or the version a trial reads is
    /// gone.
    Superseded,
    /// A key of the chain is gone or not the version granted (or tried), or
    /// the step's host is not one granted.
    Key(Failure),
    /// Core could not read what it checks.
    Core,
}

/// The run guard: widget `widget_id` is still active under `grant_id` at
/// `epoch`, `host` is one of the grant's targets, and every key the grant
/// names, and each of `slots`, the step's, is the version it names.
pub(crate) fn run(db: &Connection, keys: &Keys, widget_id: &str, grant_id: &str, epoch: i64, slots: &BTreeSet<String>, host: &str)
    -> Result<(), Stop> {
    let widget = store::widget(db, widget_id).map_err(|_| Stop::Core)?.ok_or(Stop::Superseded)?;
    let grant = widget.grant.as_ref().filter(|grant| widget.state == State::Active && grant.id == grant_id && widget.epoch == epoch)
        .ok_or(Stop::Superseded)?;
    if !grant.targets.iter().any(|target| target == host) {
        return Err(Stop::Key(Failure::DestinationRefused));
    }
    keys_as(keys, slots, &grant.account)
}

/// The list guard: the list a read sends (choices.rs `Chosen`) is still the
/// revision it was read at, as the database has it now; nothing to check
/// for a read of no list.
pub(crate) fn listed(db: &Connection, widget_id: &str, chosen: Option<&Chosen>) -> Result<(), Stop> {
    match chosen {
        Some(chosen) if choices::revision(db, widget_id, &chosen.name).map_err(|_| Stop::Core)? != chosen.revision => Err(Stop::Superseded),
        _ => Ok(()),
    }
}

/// The write guard: while widget `widget_id` is still active under
/// `grant_id` at `epoch`, as `db`, the writer, has it now, every key the
/// grant names is still the version it names. A run the widget left passes:
/// its write is discarded (store.rs `commit`) and changes nothing of the
/// widget's state since.
pub(crate) fn written(db: &Connection, keys: &Keys, widget_id: &str, grant_id: &str, epoch: i64) -> Result<(), Stop> {
    let widget = store::widget(db, widget_id).map_err(|_| Stop::Core)?;
    let granted = widget.as_ref().and_then(|widget| {
        widget.grant.as_ref().filter(|grant| widget.state == State::Active && grant.id == grant_id && widget.epoch == epoch)
    });
    match granted {
        Some(grant) => keys_as(keys, &BTreeSet::new(), &grant.account),
        None => Ok(()),
    }
}

/// The trial guard: version `version` of widget `widget_id` is still there,
/// and every key `account` names, and each of `slots`, the step's, is the
/// version `account` names, as the trial found them before its first
/// request.
pub(crate) fn trial(db: &Connection, keys: &Keys, widget_id: &str, version: i64, account: &str, slots: &BTreeSet<String>)
    -> Result<(), Stop> {
    store::version(db, widget_id, version).map_err(|_| Stop::Core)?.ok_or(Stop::Superseded)?;
    keys_as(keys, slots, account)
}

/// Whether every key `account` names (`slot@version`, joined by commas:
/// the whole chain's), and each key of `slots`, is the version `account`
/// names. A slot of `slots` that `account` does not name is a key changed.
fn keys_as(keys: &Keys, slots: &BTreeSet<String>, account: &str) -> Result<(), Stop> {
    let named: BTreeMap<&str, &str> = account.split(',').filter_map(|part| part.split_once('@')).collect();
    let all: BTreeSet<String> = named.keys().map(|slot| (*slot).to_owned()).chain(slots.iter().cloned()).collect();
    if all.is_empty() {
        return Ok(());
    }
    let found = keys.get(&all).map_err(|_| Stop::Core)?;
    for slot in &all {
        let key = found.get(slot).ok_or(Stop::Key(Failure::SecretMissing))?;
        if named.get(slot.as_str()) != Some(&key.key_version.as_str()) {
            return Err(Stop::Key(Failure::SecretChanged));
        }
    }
    Ok(())
}

/// What a trial read and an enable authorizes: a version with its digest,
/// its hosts, its keys and its flow (authorize.rs `Offer`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Scope {
    pub(crate) widget: String,
    pub(crate) version: i64,
    pub(crate) hash: String,
    pub(crate) targets: Vec<String>,
    pub(crate) account: String,
    pub(crate) flow_digest: String,
}

/// Why a trial ID does not enable.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Refusal {
    Missing,
    Expired,
    Used,
    /// Its scope is not the one enabled now.
    Changed,
}

struct Tried {
    scope: Scope,
    at: Instant,
    used: bool,
    /// How much older a test made it.
    #[cfg(test)]
    older: Duration,
}

impl Tried {
    fn age(&self) -> Duration {
        let age = self.at.elapsed();
        #[cfg(test)]
        let age = age + self.older;
        age
    }
}

/// The trial IDs Core gave, in memory.
#[derive(Default)]
pub(crate) struct TrialBook(Mutex<HashMap<String, Tried>>);

impl TrialBook {
    /// A new ID for a trial of `scope`.
    pub(crate) fn record(&self, scope: Scope) -> String {
        let id = format!("t-{}", uuid::Uuid::new_v4());
        let mut book = self.0.lock().unwrap();
        book.retain(|_, tried| tried.age() < TRIAL_FOR);
        while book.len() >= TRIALS_KEPT {
            let Some(oldest) = book.iter().max_by_key(|(_, tried)| tried.age()).map(|(id, _)| id.clone()) else { break };
            book.remove(&oldest);
        }
        book.insert(id.clone(), Tried {
            scope,
            at: Instant::now(),
            used: false,
            #[cfg(test)]
            older: Duration::ZERO,
        });
        id
    }

    /// Takes trial `id` to enable `scope`, at once and once: two enables
    /// with the same ID never both succeed. `release` gives it back when the
    /// enable it was taken for failed.
    pub(crate) fn claim(&self, id: &str, scope: &Scope) -> Result<(), Refusal> {
        let mut book = self.0.lock().unwrap();
        let tried = book.get_mut(id).ok_or(Refusal::Missing)?;
        if tried.age() >= TRIAL_FOR {
            return Err(Refusal::Expired);
        }
        if tried.used {
            return Err(Refusal::Used);
        }
        if tried.scope != *scope {
            return Err(Refusal::Changed);
        }
        tried.used = true;
        Ok(())
    }

    pub(crate) fn release(&self, id: &str) {
        if let Some(tried) = self.0.lock().unwrap().get_mut(id) {
            tried.used = false;
        }
    }

    /// A test's trial ID made `by` older.
    #[cfg(test)]
    pub(crate) fn age(&self, id: &str, by: Duration) {
        if let Some(tried) = self.0.lock().unwrap().get_mut(id) {
            tried.older += by;
        }
    }
}
