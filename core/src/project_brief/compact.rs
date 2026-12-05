//! The compact Home representation and its conditional repeat read. Keep only
//! panel digests for recent snapshots. A restart or an evicted token causes
//! a full compact response; no panel content is shared between workspaces.
use super::*;
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, VecDeque};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

#[derive(Default)]
pub(crate) struct HomeSnapshots(Mutex<VecDeque<(String, BTreeMap<String, String>)>>);

fn digest(value: &impl serde::Serialize) -> Result<String> {
    let mut hash = Sha256::new();
    serde_json::to_writer(&mut hash, value)?;
    Ok(format!("{:x}", hash.finalize()))
}

pub(super) fn read(store: &Store, pins: &[(String, String)], since: Option<&str>) -> Result<Value> {
    let workspace = store.workspace_id()?;
    let mut data = home::build_with(store, home::History::Compact(pins))?;
    let mut versions = BTreeMap::new();
    for panel in data["projects"].as_array().context("Home panels")? {
        let id = panel["project"]["id"].as_str().context("Home project id")?;
        versions.insert(id.to_owned(), digest(panel)?);
    }
    let token = digest(&(&workspace, &versions, &data["order"], &data["needsYou"]))?;
    let mut snapshots = store.home_snapshots.0.lock();
    let base = since.and_then(|since| snapshots.iter().find(|(known, _)| known == since));
    data["base"] = json!(base.map(|(token, _)| token));
    if let Some((_, previous)) = base {
        data["projects"].as_array_mut().unwrap().retain(|panel| {
            let id = panel["project"]["id"].as_str().unwrap();
            versions.get(id) != previous.get(id)
        });
    }
    // Keep multiple concurrent readers' bases, including devices with
    // different pins, without retaining a record per client or per poll.
    if !snapshots.iter().any(|(known, _)| known == &token) {
        snapshots.push_back((token.clone(), versions));
        if snapshots.len() > 16 {
            snapshots.pop_front();
        }
    }
    data["token"] = json!(token);
    data["workspaceId"] = json!(workspace);
    Ok(data)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Page {
    pub key: Option<String>,
    pub version: Option<i64>,
    pub section_id: Option<i64>,
    pub tasks: Option<String>,
    #[serde(default)]
    pub bound: bool,
    pub cursor: Option<String>,
    pub limit: Option<usize>,
}

#[derive(serde::Deserialize, serde::Serialize)]
struct Cursor {
    scope: String,
    at: String,
    seq: i64,
}

pub(super) fn page(store: &Store, workspace: &str, project: &str, query: &Page) -> Result<Value> {
    let scope = digest(&(workspace, project, &query.key, query.version, query.section_id, query.bound, &query.tasks))?;
    let cursor = query.cursor.as_ref().map(|raw| -> Result<Cursor> {
        ensure!(raw.len() <= 512, "invalid_input: history cursor is too long");
        let decoded = URL_SAFE_NO_PAD.decode(raw).context("invalid_input: malformed history cursor")?;
        let cursor: Cursor = serde_json::from_slice(&decoded).context("invalid_input: malformed history cursor")?;
        ensure!(cursor.scope == scope, "invalid_input: history cursor belongs to another view");
        Ok(cursor)
    }).transpose()?;
    let before = cursor.as_ref().map(|cursor| (cursor.at.as_str(), cursor.seq));
    let limit = query.limit.unwrap_or(30);
    ensure!((1..=home::ENTRIES_AT_ONCE).contains(&limit), "invalid_input: history page limit must be 1 to 50");
    ensure!(query.key.as_deref().is_none_or(update::valid_key) && (query.key.is_some() || (query.version.is_none() && query.section_id.is_none())),
        "invalid_input: use a section key, optionally with its identity and version");
    let tasks: Vec<&str> = query.tasks.as_deref().map_or_else(Vec::new, |list| list.split(',').collect());
    ensure!((tasks.is_empty() || query.bound) && tasks.len() <= home::ENTRIES_AT_ONCE && tasks.iter().all(|s| !s.is_empty() && s.len() <= 64),
        "invalid_input: up to fifty task keys require a bound history page");
    let mut next = None;
    let mut shown_tasks = std::collections::HashSet::new();
    let mut entries = home::read_history(store, project, true, |db| {
        let mut ids = Vec::new();
        for key in &tasks {
            if let Some((id, _)) = crate::collaboration_store::find_task_key(db, key)? {
                shown_tasks.insert(crate::collaboration_store::task_number(db, &id)?);
                ids.push(id);
            }
        }
        // An explicit filter matching no tasks must not become an unfiltered page.
        if !tasks.is_empty() && ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut rows = sections::history_page(db, project, query, &ids, before, limit + 1)?;
        if rows.len() > limit {
            rows.truncate(limit);
            let last = rows.last().unwrap();
            let cursor = Cursor { scope, at: last.history_at.clone().context("missing history date")?, seq: last.seq };
            next = Some(URL_SAFE_NO_PAD.encode(serde_json::to_vec(&cursor)?));
        }
        Ok(rows)
    })?;
    if query.bound {
        // A gate may use any historical alias and is resolved by Cards::binding
        // when the entry is shown. A page of unmatched candidates can be empty
        // and still have a next cursor.
        entries.retain(|entry| entry["card"]["task"]["id"].as_str().is_some_and(|id| tasks.is_empty() || shown_tasks.contains(id)));
    }
    Ok(json!({"workspaceId":workspace,"entries":entries,"nextCursor":next}))
}
