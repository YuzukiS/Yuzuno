//! A list the user chooses on Home for a widget's page (YN-310 PR B, with
//! the lead's decisions in task comments 17130 §1–3 and 17139): the places a
//! weather card reads, say. The definition says how a candidate is searched
//! for and what of it may be sent and shown (spec.rs `Choice`); the list is
//! the user's, kept here beside the widget, never part of a version.
//!
//! - **A search is the user's own act on Home** (`search`). The text typed,
//!   and Home's language, go to the search host the definition names and the
//!   offer shows, with no key, through the read service and the checks every
//!   read has (fetch.rs `plan`, schedule.rs `read_once`). Its answer stays in
//!   Core and is dropped there: Home is given each candidate's texts to show
//!   and the numbers it would send, as the definition takes them (finite, in
//!   range, at most two decimals: a city's point, never an exact place),
//!   with a search ID.
//! - **A candidate is added only as the user confirmed it** (`add`). Its
//!   search ID is bound to the widget, the version, the list and the entry
//!   that searched (Core's own port, or the phone entry on one run of it, as
//!   previews.rs binds what it gives), lasts `SEARCH_FOR`, and adds one
//!   candidate once. Home names the candidate, the numbers and texts it
//!   showed, and where they go (`Target`: the source's host, its path, and
//!   which parameter takes which number); Core adds it only when each is
//!   exactly what it found and what this version sends, and else sends
//!   nothing.
//! - **Nothing is passed to another host by itself** (17130 §1). The
//!   same-host rule of chain.rs holds as it was: no answer's value goes on.
//!   A value of the list is the user's input to this card alone, which only
//!   its source takes, as the whole value of the query parameters the
//!   definition names, each item's in order, joined by commas (chain.rs
//!   `Origin::Choice`).
//! - **What the list was confirmed for** (`use_of`, 17139): the target and
//!   how each number is taken. A version that sends them otherwise, on the
//!   same host too, is tried only as the user confirms that use anew
//!   (authorize.rs `sendChoices`), and enabling it keeps the list for it. A
//!   version that changes only how they are shown keeps the list as it is,
//!   and is tried and enabled as every version is. Every trial names the
//!   list it read (the offer's `choices`, in its `flowDigest`), so a trial of
//!   one list never enables another.
//! - **Added once enabled: read first, then kept** (17139). The new list is
//!   read once, as a trial reads (schedule.rs `read_added`), with no
//!   database lock held, within the run timeout. Each step, right before it
//!   is sent, checks what a run's does and that the list is still the
//!   revision the new one was made from (17196 §1): a pause, another grant
//!   or epoch, or a place removed meanwhile sends nothing. Only an answer
//!   with one item for each of the list's, each with a value of its own
//!   (view.rs), written while the widget is still active under that grant
//!   and epoch and the list is still the one read, keeps the new list and
//!   its snapshot together. Otherwise nothing changes, the list, its default,
//!   the snapshot and its time, and Home is told why (`retryAt` when the
//!   source asked to wait, which the read service keeps to); the widget is
//!   not paused or backed off for it. A search ID being added is not added
//!   again at once (`search_busy`); one that failed may be added again.
//! - **A new version with a list the enabled one has none of** (lead comment
//!   17230): no list, or one named otherwise. Its places are searched and
//!   added as that version sends them, for its trial alone, as a draft's
//!   are: nothing is read when one is added, and the enabled version's
//!   grant, snapshot, failures, schedule and list stay as they were until
//!   the user enables the new one. Written only while the widget is still
//!   active under that grant and epoch (a pause or another version enabled
//!   meanwhile keeps nothing). A version whose list the enabled one reads
//!   too takes places for the enabled version, read first, as above.
//! - **Removing, ordering and the default read nothing.** A page is given
//!   the snapshot's values for the items the list holds now alone, in its
//!   order (`shown`). An empty list the enabled version reads clears the
//!   snapshot and is read no more until an item is added (schedule.rs
//!   `tick`); another version's leaves the card as it was.
//!
//! Every route here is the user's (routes.rs refuses an Agent's
//! credential), no MCP tool reaches one, and a page's messages choose,
//! confirm or change nothing (the page bridge, web).
use super::{
    authorize,
    chain::{self, Inputs, Typed, Values},
    limits,
    schedule,
    secrets::Keys,
    spec::{self, Choice, Spec},
    store::{self, State},
};
use crate::workspace::Workspace;
use anyhow::{anyhow, ensure, Context as _, Result};
use rusqlite::{params, Connection, OptionalExtension as _};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

/// How long a search's ID may add one of its candidates.
pub(crate) const SEARCH_FOR: Duration = Duration::from_secs(10 * 60);
/// Searches kept at most; the oldest goes first.
const SEARCHES_KEPT: usize = 64;
/// The most candidates a search gives Home (Open-Meteo's geocoding answers
/// ten by default).
const CANDIDATES: usize = 10;
/// The longest text typed into a search, in characters.
const MAX_QUERY: usize = 64;
/// The longest text a candidate shows, in bytes: a place's name, region,
/// country or time zone.
const MAX_SHOWN: usize = 80;
/// The languages Home is written in (web `i18n`), which a search may name.
pub(crate) const LOCALES: [&str; 2] = ["en", "zh"];
/// What a run that found its list empty ends with: it sent nothing.
pub(crate) const EMPTY: &str = "choices_empty";

pub(crate) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS widget_choices(
  widget_id TEXT NOT NULL REFERENCES widgets(id) ON DELETE CASCADE,
  choice TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision >= 1),
  used_for TEXT NOT NULL,
  items TEXT NOT NULL,
  default_item TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(widget_id, choice)
);";

/// The entry a user's request came through, as the server admitted it (the
/// request names none): Core's own port, or the phone entry on one run of
/// it (server.rs `RemoteEntry::run`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Entry {
    Local,
    Phone(u64),
}

/// An item of the list, as the user confirmed it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Item {
    pub(crate) id: String,
    /// The numbers it sends, by the definition's names.
    pub(crate) send: BTreeMap<String, f64>,
    /// The texts it shows the user and the page: null where its candidate had none.
    pub(crate) show: BTreeMap<String, Option<String>>,
    pub(crate) added_at: String,
}

/// A widget's list, as kept: `revision` 0 when none is.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct List {
    pub(crate) revision: i64,
    /// The use its items were confirmed for (`use_of`); empty with none.
    pub(crate) used_for: String,
    pub(crate) items: Vec<Item>,
    pub(crate) default: Option<String>,
}

impl List {
    /// As Home's panel shows it: never what an item sends.
    pub(crate) fn view(&self, max: usize) -> Value {
        let items: Vec<Value> = self.items.iter().map(|item| json!({"id": item.id, "show": item.show})).collect();
        json!({"revision": self.revision, "items": items, "default": self.default, "max": max})
    }
}

/// Where a list's numbers go and as what (lead decision 17139): the
/// source's host and path, and each query parameter with the value it
/// takes, in the URL's order.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Target {
    pub(crate) host: String,
    pub(crate) path: String,
    pub(crate) params: Vec<(String, String)>,
}

/// What a candidate sends and shows, rounded and checked as the definition says.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct Candidate {
    pub(crate) send: BTreeMap<String, f64>,
    pub(crate) show: BTreeMap<String, Option<String>>,
}

/// The list a chain reads with: its name, the IDs of its items in order,
/// and the revision read (authorize.rs `Chain`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Chosen {
    pub(crate) name: String,
    pub(crate) ids: Vec<String>,
    pub(crate) revision: i64,
}

/// Where version `spec` sends list `name`'s numbers.
pub(crate) fn target(spec: &Spec, name: &str) -> Result<Target> {
    let reads = chain::reads(spec)?;
    let source = reads.last().context("source: a definition reads its source")?;
    Ok(Target { host: source.host().to_owned(), path: source.template.path().to_owned(), params: source.template.chosen(name) })
}

/// What list `name` of `spec` is confirmed for: its target, and how each
/// number it sends is taken.
pub(crate) fn use_of(spec: &Spec, name: &str) -> Result<String> {
    let choice = spec.choices.get(name).with_context(|| format!("choices: the definition has no list {name}"))?;
    Ok(store::digest(&json!({"target": target(spec, name)?, "send": choice.send})))
}

/// What `item` sends under `choice`, as the source is sent it: each number
/// rounded to the decimals this version takes, as the offer shows it; none
/// for a number the item was not picked with.
pub(crate) fn written(choice: &Choice, item: &Item) -> BTreeMap<String, Option<f64>> {
    choice.send.iter().map(|(field, sent)| (field.clone(), item.send.get(field).map(|value| round(*value, sent.decimals)))).collect()
}

/// Whether each of `items` has each number `choice` sends: a list picked
/// for a version that sent others is picked again, never sent in part.
pub(crate) fn complete(choice: &Choice, items: &[Item]) -> bool {
    items.iter().all(|item| choice.send.keys().all(|field| item.send.contains_key(field)))
}

/// The source's values from `items` (chain.rs `Origin::Choice`), by
/// `name.value`: each item's, in order, joined by commas, each written with
/// the decimals its definition takes. Only a `complete` list is read.
pub(crate) fn values(name: &str, choice: &Choice, items: &[Item]) -> Inputs {
    choice.send.iter().map(|(field, sent)| {
        let joined: Vec<String> = items.iter().filter_map(|item| item.send.get(field))
            .map(|value| format!("{:.*}", usize::from(sent.decimals), round(*value, sent.decimals))).collect();
        (format!("{name}.{field}"), Typed::Text(joined.join(",")))
    }).collect()
}

fn round(value: f64, decimals: u8) -> f64 {
    let scale = 10f64.powi(i32::from(decimals));
    (value * scale).round() / scale
}

fn shown_text(text: &str) -> bool {
    (1..=MAX_SHOWN).contains(&text.len()) && !text.chars().any(char::is_control)
}

/// The candidates of a search's answer: the items at the definition's
/// pointer (an object there is one), each with every number it sends found,
/// finite and in range; at most `CANDIDATES`.
fn candidates(choice: &Choice, answer: &Value) -> Vec<Candidate> {
    let items: Vec<&Value> = match answer.pointer(&choice.search.each) {
        Some(Value::Array(items)) => items.iter().collect(),
        Some(item @ Value::Object(_)) => vec![item],
        _ => Vec::new(),
    };
    items.into_iter().filter_map(|item| {
        let mut send = BTreeMap::new();
        for (name, sent) in &choice.send {
            let value = item.pointer(&sent.path)?.as_f64().filter(|value| value.is_finite() && *value >= sent.min && *value <= sent.max)?;
            send.insert(name.clone(), round(value, sent.decimals));
        }
        let show = choice.show.iter().map(|(name, path)| {
            (name.clone(), item.pointer(path).and_then(Value::as_str).filter(|text| shown_text(text)).map(str::to_owned))
        }).collect();
        Some(Candidate { send, show })
    }).take(CANDIDATES).collect()
}

// ---- The list, as kept.

/// Widget `widget_id`'s list `name`, or an empty one.
pub(crate) fn list(db: &Connection, widget_id: &str, name: &str) -> Result<List> {
    let row = db.query_row("SELECT revision,used_for,items,default_item FROM widget_choices WHERE widget_id=?1 AND choice=?2",
        params![widget_id, name], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?,
            row.get::<_, Option<String>>(3)?))).optional()?;
    Ok(match row {
        None => List::default(),
        Some((revision, used_for, items, default)) => List { revision, used_for, items: serde_json::from_str(&items)?, default },
    })
}

/// The list `spec` names for widget `widget_id`, with its name: none for a
/// definition without one.
pub(crate) fn of(db: &Connection, widget_id: &str, spec: &Spec) -> Result<Option<(String, List)>> {
    match spec.choices.keys().next() {
        None => Ok(None),
        Some(name) => Ok(Some((name.clone(), list(db, widget_id, name)?))),
    }
}

/// The revision of widget `widget_id`'s list `name` kept now: 0 with none.
pub(crate) fn revision(db: &Connection, widget_id: &str, name: &str) -> Result<i64> {
    Ok(db.query_row("SELECT revision FROM widget_choices WHERE widget_id=?1 AND choice=?2", params![widget_id, name],
        |row| row.get(0)).optional()?.unwrap_or(0))
}

/// Keeps `next` as the revision after `seen`, only while `seen` is still the
/// revision kept: the list as kept then, with that revision (lead comment
/// 17154: what a change answers is what a read gives next); none, writing
/// nothing, when another change came first.
fn write(db: &Connection, widget_id: &str, name: &str, seen: i64, next: &List) -> Result<Option<List>> {
    let (items, at) = (serde_json::to_string(&next.items)?, crate::model::now());
    let written = if seen == 0 {
        db.execute("INSERT INTO widget_choices(widget_id,choice,revision,used_for,items,default_item,updated_at)
            VALUES(?1,?2,1,?3,?4,?5,?6) ON CONFLICT(widget_id,choice) DO NOTHING",
            params![widget_id, name, next.used_for, items, next.default, at])?
    } else {
        db.execute("UPDATE widget_choices SET revision=revision+1,used_for=?4,items=?5,default_item=?6,updated_at=?7
            WHERE widget_id=?1 AND choice=?2 AND revision=?3", params![widget_id, name, seen, next.used_for, items, next.default, at])?
    };
    Ok((written == 1).then(|| List { revision: seen + 1, ..next.clone() }))
}

/// The list is kept for `used_for` from now on: enabling a version whose
/// trial the user confirmed for that use (authorize.rs `enable`).
pub(crate) fn confirm_for(db: &Connection, widget_id: &str, name: &str, used_for: &str) -> Result<()> {
    let kept = list(db, widget_id, name)?;
    if kept.revision > 0 && kept.used_for != used_for {
        let next = List { used_for: used_for.to_owned(), ..kept.clone() };
        ensure!(write(db, widget_id, name, kept.revision, &next)?.is_some(), "choices_changed: widget {widget_id}'s list changed meanwhile");
    }
    Ok(())
}

/// Keeps `next` for a widget never enabled (`add`), which reads it first in
/// its trial: only while the widget is still not enabled at `epoch` and the
/// list still revision `seen`. One enabled meanwhile, with the list it
/// tried, takes a place only with a read of the new list (lead comment
/// 17196 §2). The list as kept then; none, writing nothing, otherwise.
fn keep_unenabled(db: &Connection, widget_id: &str, name: &str, epoch: i64, seen: i64, next: &List) -> Result<Option<List>> {
    let tx = db.unchecked_transaction()?;
    let current: Option<(Option<String>, i64)> = tx.query_row("SELECT grant_id,epoch FROM widgets WHERE id=?1", [widget_id],
        |row| Ok((row.get(0)?, row.get(1)?))).optional()?;
    if !matches!(current, Some((None, at)) if at == epoch) {
        return Ok(None);
    }
    let Some(kept) = write(&tx, widget_id, name, seen, next)? else { return Ok(None) };
    tx.commit()?;
    Ok(Some(kept))
}

/// Whether version `version` of widget `widget_id` reads list `name`.
fn reads(db: &Connection, widget_id: &str, version: i64, name: &str) -> Result<bool> {
    let stored = store::version(db, widget_id, version)?.with_context(|| format!("not_found: widget {widget_id} has no version {version}"))?;
    Ok(spec::parse(&stored.spec)?.choices.contains_key(name))
}

/// Keeps `next` for version `version`, which an enabled widget does not
/// read yet and whose list the version it reads has none of (`add`, lead
/// comment 17230): its trial reads it first, as a draft's does. Only while
/// the widget is still active under `grant_id` at `epoch`, that grant's
/// version still reads no list `name`, `version` is still kept and the list
/// is still revision `seen`; the grant, its snapshot, failures and schedule
/// are not written. The list as kept then; none, writing nothing, otherwise.
#[allow(clippy::too_many_arguments)]
fn keep_aside(db: &Connection, widget_id: &str, name: &str, grant_id: &str, epoch: i64, version: i64, seen: i64, next: &List)
    -> Result<Option<List>> {
    let tx = db.unchecked_transaction()?;
    let current: Option<(State, Option<String>, i64, Option<i64>)> = tx.query_row("SELECT w.state,w.grant_id,w.epoch,g.version
        FROM widgets w LEFT JOIN widget_grants g ON g.id=w.grant_id WHERE w.id=?1", [widget_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))).optional()?;
    let Some((State::Active, Some(grant), at, Some(reading))) = current else { return Ok(None) };
    if grant != grant_id || at != epoch || reads(&tx, widget_id, reading, name)? || store::version(&tx, widget_id, version)?.is_none() {
        return Ok(None);
    }
    let Some(kept) = write(&tx, widget_id, name, seen, next)? else { return Ok(None) };
    tx.commit()?;
    Ok(Some(kept))
}

/// Keeps the list and the snapshot of its first read together (`add`): only
/// while the widget is still active under `grant_id` at `epoch` and the list
/// is still revision `seen`. The list as kept then; none, writing nothing,
/// otherwise.
#[allow(clippy::too_many_arguments)]
fn keep_read(db: &Connection, widget_id: &str, name: &str, grant_id: &str, epoch: i64, seen: i64, next: &List, observed_at: &str,
    body: &Value) -> Result<Option<List>> {
    let tx = db.unchecked_transaction()?;
    let current: Option<(State, Option<String>, i64)> = tx.query_row("SELECT state,grant_id,epoch FROM widgets WHERE id=?1",
        [widget_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).optional()?;
    let same = matches!(&current, Some((State::Active, Some(grant), at)) if grant == grant_id && *at == epoch);
    if !same {
        return Ok(None);
    }
    let Some(kept) = write(&tx, widget_id, name, seen, next)? else { return Ok(None) };
    let (run_id, at) = (format!("r-{}", uuid::Uuid::new_v4()), crate::model::now());
    tx.execute("INSERT INTO widget_runs(id,widget_id,grant_id,epoch,slot,trigger,missed,status,reason,started_at,finished_at)
        VALUES(?1,?2,?3,?4,?5,'manual',0,'ok',NULL,?6,?6)", params![run_id, widget_id, grant_id, epoch, format!("choice-{run_id}"), at])?;
    tx.execute("INSERT INTO widget_snapshots(grant_id,run_id,observed_at,body) VALUES(?1,?2,?3,?4)
        ON CONFLICT(grant_id) DO UPDATE SET run_id=excluded.run_id,observed_at=excluded.observed_at,body=excluded.body",
        params![grant_id, run_id, observed_at, serde_json::to_string(body)?])?;
    // A read that answered ends the card's failures, as a manual run's that answered does (store.rs `finish_run`):
    // otherwise Home goes on saying it shows the last data, and a refresh waits for a failure's retry, after it.
    tx.execute("UPDATE widgets SET failures=0,last_error=NULL,last_error_at=NULL,retry_at=NULL,updated_at=?2 WHERE id=?1",
        params![widget_id, at])?;
    tx.commit()?;
    Ok(Some(kept))
}

/// A snapshot as a page is given it now (lead decision 17139): the values
/// of the items the list holds, in its order, and none of an item removed;
/// none at all for an empty list. A snapshot without the list it read
/// (`chosen`) is a snapshot of no list.
pub(crate) fn shown(body: &Value, name: &str, list: &List) -> Option<Value> {
    let read: Vec<&str> = body.pointer(&format!("/chosen/{name}"))?.as_array()?.iter().filter_map(Value::as_str).collect();
    let at: Vec<usize> = list.items.iter().filter_map(|item| read.iter().position(|id| *id == item.id)).collect();
    if at.is_empty() {
        return None;
    }
    let mut view = Map::new();
    for (field, values) in body.get("view")?.as_object()? {
        let values = values.as_array()?;
        view.insert(field.clone(), Value::Array(at.iter().filter_map(|&i| values.get(i).cloned()).collect()));
    }
    let ids: Vec<&str> = at.iter().map(|&i| read[i]).collect();
    Some(json!({"view": view, "chosen": {name: ids}}))
}

// ---- Searches, in memory.

struct Found {
    widget: String,
    version: i64,
    choice: String,
    entry: Entry,
    target: Target,
    candidates: Vec<Candidate>,
    at: Instant,
    busy: bool,
    used: bool,
    /// How much older a test made it.
    #[cfg(test)]
    older: Duration,
}

impl Found {
    fn age(&self) -> Duration {
        let age = self.at.elapsed();
        #[cfg(test)]
        let age = age + self.older;
        age
    }
}

/// The searches Core answered, by ID, and when each widget last tried to
/// add a place (`Searches::attempt`). In memory only: a Core that starts
/// again has none, and the user searches again.
#[derive(Default)]
pub(crate) struct Searches(Mutex<(HashMap<String, Found>, HashMap<String, Instant>)>);

/// What the user picked, as Home names it.
pub(crate) struct Pick<'a> {
    pub(crate) widget: &'a str,
    pub(crate) version: i64,
    pub(crate) choice: &'a str,
    pub(crate) entry: Entry,
    pub(crate) candidate: usize,
    pub(crate) send: &'a BTreeMap<String, f64>,
    pub(crate) show: &'a BTreeMap<String, Option<String>>,
    pub(crate) target: &'a Target,
}

impl Searches {
    fn record(&self, found: Found) -> String {
        let id = format!("s-{}", uuid::Uuid::new_v4());
        let mut book = self.0.lock().unwrap();
        book.0.retain(|_, found| found.age() < SEARCH_FOR);
        while book.0.len() >= SEARCHES_KEPT {
            let Some(oldest) = book.0.iter().max_by_key(|(_, found)| found.age()).map(|(id, _)| id.clone()) else { break };
            book.0.remove(&oldest);
        }
        book.0.insert(id.clone(), found);
        id
    }

    /// Takes search `id`'s candidate for `pick`, at once and once, as it is
    /// exactly what Core found and showed: refused, taking nothing, when the
    /// ID is unknown (forged, or of a Core started since), expired, another
    /// widget's, version's, list's or entry's, being added, or added; when
    /// the candidate is not one of its own; or when what Home names of it
    /// is not what Core found. `release` gives it back after a failed add.
    pub(crate) fn claim(&self, id: &str, pick: &Pick) -> Result<Candidate> {
        let mut book = self.0.lock().unwrap();
        let found = book.0.get_mut(id)
            .with_context(|| format!("search_missing: no search {id}: search again; nothing was read"))?;
        ensure!(found.age() < SEARCH_FOR, "search_expired: search {id} is older than {} minutes; search again", SEARCH_FOR.as_secs() / 60);
        ensure!(found.widget == pick.widget && found.version == pick.version && found.choice == pick.choice && found.entry == pick.entry,
            "search_other: search {id} was made for another widget, version, list or page; search again here");
        ensure!(!found.used, "search_used: search {id}'s place was added already");
        ensure!(!found.busy, "search_busy: search {id}'s place is being added now");
        let candidate = found.candidates.get(pick.candidate)
            .with_context(|| format!("candidate_missing: search {id} found {} places", found.candidates.len()))?;
        ensure!(candidate.send == *pick.send && candidate.show == *pick.show,
            "candidate_changed: what the page names of place {} is not what search {id} found: nothing was added or read", pick.candidate);
        ensure!(found.target == *pick.target,
            "target_changed: version {} sends a place to {}{} as {:?}, not as the page showed", pick.version, found.target.host,
            found.target.path, found.target.params);
        found.busy = true;
        Ok(candidate.clone())
    }

    fn release(&self, id: &str) {
        if let Some(found) = self.0.lock().unwrap().0.get_mut(id) {
            found.busy = false;
        }
    }

    fn consume(&self, id: &str) {
        if let Some(found) = self.0.lock().unwrap().0.get_mut(id) {
            (found.busy, found.used) = (false, true);
        }
    }

    /// An attempt to add a place to `widget`, as often as a refresh is
    /// (limits.rs `refreshCooldownSeconds`): within the cooldown of the last
    /// one, how long until the next may be.
    fn attempt(&self, widget: &str, cooldown: Duration) -> Option<Duration> {
        let mut book = self.0.lock().unwrap();
        book.1.retain(|_, at| at.elapsed() < cooldown);
        if let Some(last) = book.1.get(widget) {
            return Some(cooldown.saturating_sub(last.elapsed()));
        }
        book.1.insert(widget.to_owned(), Instant::now());
        None
    }

    /// A test's search made `by` older.
    #[cfg(test)]
    pub(crate) fn age(&self, id: &str, by: Duration) {
        if let Some(found) = self.0.lock().unwrap().0.get_mut(id) {
            found.older += by;
        }
    }
}

/// A search ID taken for an add: given back when the add ends without
/// keeping its place, however it ends.
struct Claimed<'a> {
    searches: &'a Searches,
    id: String,
    kept: bool,
}

impl Claimed<'_> {
    fn keep(mut self) {
        self.searches.consume(&self.id);
        self.kept = true;
    }
}

impl Drop for Claimed<'_> {
    fn drop(&mut self) {
        if !self.kept {
            self.searches.release(&self.id);
        }
    }
}

// ---- The user's acts.

/// A search the user asks for in Home's panel.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Asked {
    pub(crate) version: i64,
    pub(crate) query: String,
    #[serde(default)]
    pub(crate) locale: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Searched {
    pub(crate) search: String,
    pub(crate) expires_at: String,
    pub(crate) candidates: Vec<Candidate>,
    /// Where a place added sends its numbers, and how often: what the
    /// confirmation shows.
    pub(crate) target: Target,
    pub(crate) interval_minutes: u32,
}

/// Reads version `asked.version`'s search for the text the user typed: the
/// text and Home's language go to its search host alone, and Home is given
/// the candidates, never the answer. Refused before anything is sent for a
/// text that is empty, longer than `MAX_QUERY` characters or holds a
/// control character, and for a language Home is not written in.
pub(crate) async fn search(ws: &Arc<Workspace>, widget_id: &str, name: &str, asked: Asked, entry: Entry) -> Result<Searched> {
    let query = asked.query.trim().to_owned();
    ensure!((1..=MAX_QUERY).contains(&query.chars().count()) && !query.chars().any(char::is_control),
        "invalid_input: a search is 1 to {MAX_QUERY} characters, with no control characters");
    let locale = asked.locale.unwrap_or_else(|| LOCALES[0].to_owned());
    ensure!(LOCALES.contains(&locale.as_str()), "invalid_input: a search's language is one of {}", LOCALES.join(", "));
    let (id, version) = (widget_id.to_owned(), asked.version);
    let (spec, limits) = ws.stored(move |store| {
        let db = store.db.read()?;
        store::widget(&db, &id)?.with_context(|| format!("not_found: no widget {id}"))?;
        let stored = store::version(&db, &id, version)?.with_context(|| format!("not_found: widget {id} has no version {version}"))?;
        Ok((spec::parse(&stored.spec)?, limits::get(&db)?))
    })
    .await?;
    let choice = spec.choices.get(name).with_context(|| format!("not_found: version {version} of widget {widget_id} has no list {name}"))?;
    let target = target(&spec, name)?;
    let read = chain::search(choice)?;
    let inputs: Inputs = [("query".to_owned(), Typed::Text(query)), ("locale".to_owned(), Typed::Text(locale))].into();
    let url = read.template.url(&inputs, &Values::new()).map_err(|fault| anyhow!("{}: the search could not be written", fault.code()))?;
    let reading = schedule::read_once(ws, widget_id, version, &read, url, &limits).await?;
    let candidates = candidates(choice, &reading.body);
    let at = chrono::Utc::now() + chrono::Duration::from_std(SEARCH_FOR)?;
    let found = Found {
        widget: widget_id.to_owned(),
        version,
        choice: name.to_owned(),
        entry,
        target: target.clone(),
        candidates: candidates.clone(),
        at: Instant::now(),
        busy: false,
        used: false,
        #[cfg(test)]
        older: Duration::ZERO,
    };
    Ok(Searched { search: ws.widgets.searches.record(found), expires_at: at.to_rfc3339(), candidates, target,
        interval_minutes: spec.interval_minutes })
}

/// The user adds the place they picked, as the confirmation showed it.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Add {
    pub(crate) search: String,
    pub(crate) candidate: usize,
    pub(crate) version: i64,
    pub(crate) send: BTreeMap<String, f64>,
    pub(crate) show: BTreeMap<String, Option<String>>,
    pub(crate) target: Target,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Added {
    pub(crate) added: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) item: Option<String>,
    /// Why it was not: the read's code (`http_500`, `view_items`,
    /// `rate_limited_429`, `rate_limited`, `cooldown`, `choices_changed`,
    /// …). Nothing changed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error: Option<String>,
    /// When it may be tried again: what its source asked, or the cooldown.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) retry_at: Option<String>,
    /// The list as kept now.
    pub(crate) list: Value,
}

/// Adds the place the user picked (`Searches::claim`). To a widget never
/// enabled it is kept for its trial, which reads it first (lead decision
/// 17130 §3), only while it is still not enabled (17196 §2); to an active
/// widget, under the version it reads, the new list is read once and kept
/// with that read only as it held (17139). Under another version, whose list
/// the version it reads has none of (no list, or one named otherwise), it
/// is kept for that version's trial alone, read by nothing before (lead
/// comment 17230, `keep_aside`). A paused widget takes none until it is
/// resumed.
pub(crate) async fn add(ws: &Arc<Workspace>, widget_id: &str, name: &str, asked: Add, entry: Entry) -> Result<Added> {
    let (id, list_name, version) = (widget_id.to_owned(), name.to_owned(), asked.version);
    let (widget, spec, aside, kept, limits, run_limits) = ws.stored(move |store| {
        let db = store.db.read()?;
        let widget = store::widget(&db, &id)?.with_context(|| format!("not_found: no widget {id}"))?;
        let stored = store::version(&db, &id, version)?.with_context(|| format!("not_found: widget {id} has no version {version}"))?;
        let spec = spec::parse(&stored.spec)?;
        // Another version than the one it reads, which reads no list of this name.
        let aside = match &widget.grant {
            Some(grant) if grant.version != version => !reads(&db, &id, grant.version, &list_name)?,
            _ => false,
        };
        Ok((widget, spec, aside, list(&db, &id, &list_name)?, limits::get(&db)?, limits::run_limits(&db)?))
    })
    .await?;
    let choice = spec.choices.get(name).with_context(|| format!("not_found: version {version} of widget {widget_id} has no list {name}"))?;
    if let Some(grant) = &widget.grant {
        ensure!(grant.version == version || aside, "version_conflict: widget {widget_id} reads version {}, which reads list {name} \
            too; a place is added for the version it reads", grant.version);
        ensure!(widget.state == State::Active, "not_active: widget {widget_id} is paused; resume it to add a place");
    }
    let used_for = use_of(&spec, name)?;
    ensure!(kept.items.is_empty() || kept.used_for == used_for, "choices_unconfirmed: widget {widget_id}'s list was confirmed for \
        another version's use; try and enable version {version} with it first");
    ensure!(kept.items.len() < choice.max, "limit: list {name} holds {} places at most; remove one first", choice.max);
    let pick = Pick { widget: widget_id, version, choice: name, entry, candidate: asked.candidate, send: &asked.send, show: &asked.show,
        target: &asked.target };
    let candidate = ws.widgets.searches.claim(&asked.search, &pick)?;
    let claimed = Claimed { searches: &ws.widgets.searches, id: asked.search.clone(), kept: false };
    ensure!(!kept.items.iter().any(|item| item.send == candidate.send), "choices_duplicate: that place is in the list already");
    let item = Item { id: format!("c-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]), send: candidate.send, show: candidate.show,
        added_at: crate::model::now() };
    let mut next = List { used_for, ..kept.clone() };
    next.items.push(item.clone());

    let Some(grant) = widget.grant.clone() else {
        let (id, name_kept, seen, written, epoch) = (widget_id.to_owned(), name.to_owned(), kept.revision, next.clone(), widget.epoch);
        ws.widgets.gap("choice").await;
        let kept = ws.stored(move |store| keep_unenabled(&*store.db.write()?, &id, &name_kept, epoch, seen, &written)).await?;
        let Some(now) = kept else {
            return unchanged(ws, widget_id, name, choice.max, "choices_changed".into(), None).await;
        };
        claimed.keep();
        return Ok(Added { added: true, item: Some(item.id), error: None, retry_at: None, list: now.view(choice.max) });
    };
    if aside {
        let (id, name_kept, seen, written, epoch, grant_id) =
            (widget_id.to_owned(), name.to_owned(), kept.revision, next.clone(), widget.epoch, grant.id.clone());
        ws.widgets.gap("choice").await;
        let kept = ws.stored(move |store| keep_aside(&*store.db.write()?, &id, &name_kept, &grant_id, epoch, version, seen, &written))
            .await?;
        let Some(now) = kept else {
            return unchanged(ws, widget_id, name, choice.max, "choices_changed".into(), None).await;
        };
        claimed.keep();
        return Ok(Added { added: true, item: Some(item.id), error: None, retry_at: None, list: now.view(choice.max) });
    }
    if let Some(wait) = ws.widgets.searches.attempt(widget_id, limits.cooldown()) {
        let at = chrono::Utc::now() + chrono::Duration::from_std(wait)?;
        return unchanged(ws, widget_id, name, choice.max, "cooldown".into(), Some(at.to_rfc3339())).await;
    }
    let (keys, reading, items) = (Keys::of(&ws.data_dir), widget.clone(), next.items.clone());
    let chain = ws.stored(move |store| authorize::refresh_with(&*store.db.read()?, &keys, &reading, Some(items.as_slice()))).await?;
    // The new list is the one the pick was made to, at its revision: a list changed since is not read (lead comment 17196 §1).
    if chain.chosen.as_ref().map(|chosen| chosen.revision) != Some(kept.revision) {
        return unchanged(ws, widget_id, name, choice.max, "choices_changed".into(), None).await;
    }
    // Not sent: its source asked to wait until then (schedule.rs `Gated`).
    let tried = match schedule::read_added(ws, widget_id, &grant, widget.epoch, &spec, &chain, &limits, &run_limits).await {
        Ok(tried) => tried,
        Err(error) => match error.downcast_ref::<schedule::Gated>() {
            Some(gated) => return unchanged(ws, widget_id, name, choice.max, "rate_limited".into(), Some(gated.0.to_rfc3339())).await,
            None => return Err(error),
        },
    };
    let good = tried.ok && tried.error.is_none() && !tried.stale;
    let Some(body) = tried.snapshot.clone().filter(|_| good) else {
        // Stopped before a step was sent: the widget, its grant or the list changed meanwhile.
        let error = if tried.stale { "choices_changed".into() } else { tried.error.unwrap_or_else(|| "offer_changed".into()) };
        return unchanged(ws, widget_id, name, choice.max, error, tried.retry_at).await;
    };
    let observed_at = tried.observed_at.unwrap_or_else(crate::model::now);
    let (id, name_kept, written) = (widget_id.to_owned(), name.to_owned(), next.clone());
    let (grant_id, epoch, seen) = (grant.id.clone(), widget.epoch, kept.revision);
    ws.widgets.gap("choice").await;
    let held = ws.stored(move |store| keep_read(&*store.db.write()?, &id, &name_kept, &grant_id, epoch, seen, &written, &observed_at, &body))
        .await?;
    let Some(now) = held else { return unchanged(ws, widget_id, name, choice.max, "choices_changed".into(), None).await };
    claimed.keep();
    schedule::announce(ws);
    Ok(Added { added: true, item: Some(item.id), error: None, retry_at: None, list: now.view(choice.max) })
}

/// An add that kept nothing (`error`, and when it may be tried again): the
/// list as kept now, which another change may have written while the add
/// read (lead comment 17154: what an answer names is what a read gives next).
async fn unchanged(ws: &Arc<Workspace>, widget_id: &str, name: &str, max: usize, error: String, retry_at: Option<String>)
    -> Result<Added> {
    let (id, name) = (widget_id.to_owned(), name.to_owned());
    let now = ws.stored(move |store| list(&*store.db.read()?, &id, &name)).await?;
    Ok(Added { added: false, item: None, error: Some(error), retry_at, list: now.view(max) })
}

/// Changes the list as `change` does to it, reading nothing: refused as
/// `choices_changed` when it changes nothing it may. The list the enabled
/// version reads, emptied, clears the widget's snapshot at once; another
/// version's (`keep_aside`) leaves it (lead comment 17230).
async fn change(ws: &Arc<Workspace>, widget_id: &str, name: &str, change: impl FnOnce(&List) -> Result<List> + Send + 'static)
    -> Result<Value> {
    let (id, name) = (widget_id.to_owned(), name.to_owned());
    let view = ws.stored(move |store| {
        let db = store.db.write()?;
        let widget = store::widget(&db, &id)?.with_context(|| format!("not_found: no widget {id}"))?;
        let max_of = |version: i64| -> Result<Option<usize>> {
            let stored = store::version(&db, &id, version)?.with_context(|| format!("not_found: widget {id} has no version {version}"))?;
            Ok(spec::parse(&stored.spec)?.choices.get(&name).map(|choice| choice.max))
        };
        // The enabled version's, when it reads this list; else the newest's, whose trial reads it.
        let read = widget.grant.as_ref().map(|grant| max_of(grant.version)).transpose()?.flatten();
        let max = match read {
            Some(max) => max,
            None => max_of(widget.latest_version)?.unwrap_or(spec::MAX_CHOSEN),
        };
        let kept = list(&db, &id, &name)?;
        ensure!(kept.revision > 0, "not_found: widget {id} has no list {name} kept");
        let next = change(&kept)?;
        let tx = db.unchecked_transaction()?;
        let written = write(&tx, &id, &name, kept.revision, &next)?
            .with_context(|| format!("choices_changed: widget {id}'s list changed meanwhile; read it again"))?;
        if written.items.is_empty() && read.is_some() {
            tx.execute("DELETE FROM widget_snapshots WHERE grant_id IN (SELECT grant_id FROM widgets WHERE id=?1)", [&id])?;
        }
        tx.commit()?;
        Ok(written.view(max))
    })
    .await?;
    schedule::announce(ws);
    Ok(view)
}

/// Removes item `item`: its values are given to no page from now on.
pub(crate) async fn remove(ws: &Arc<Workspace>, widget_id: &str, name: &str, item: String) -> Result<Value> {
    change(ws, widget_id, name, move |kept| {
        ensure!(kept.items.iter().any(|kept| kept.id == item), "not_found: the list has no item {item}");
        let mut next = kept.clone();
        next.items.retain(|kept| kept.id != item);
        if next.default.as_deref() == Some(item.as_str()) {
            next.default = None;
        }
        Ok(next)
    })
    .await
}

/// The items in the order `ids` gives, every one of them.
pub(crate) async fn order(ws: &Arc<Workspace>, widget_id: &str, name: &str, ids: Vec<String>) -> Result<Value> {
    change(ws, widget_id, name, move |kept| {
        let mut items = Vec::with_capacity(ids.len());
        for id in &ids {
            let item = kept.items.iter().find(|item| item.id == *id).filter(|_| !items.iter().any(|item: &Item| item.id == *id));
            items.push(item.cloned().context("choices_changed: an order names each item of the list once")?);
        }
        ensure!(items.len() == kept.items.len(), "choices_changed: an order names each item of the list once");
        Ok(List { items, ..kept.clone() })
    })
    .await
}

/// The item a page shows first on every device, or none.
pub(crate) async fn set_default(ws: &Arc<Workspace>, widget_id: &str, name: &str, item: Option<String>) -> Result<Value> {
    change(ws, widget_id, name, move |kept| {
        ensure!(item.as_ref().is_none_or(|item| kept.items.iter().any(|kept| kept.id == *item)),
            "not_found: the list has no item {}", item.as_deref().unwrap_or_default());
        Ok(List { default: item, ..kept.clone() })
    })
    .await
}
