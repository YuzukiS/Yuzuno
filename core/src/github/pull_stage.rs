//! YN-274 (R-88): what a request's card says of delivering an open pull
//! request its task links, read from Core's own records, so the card's
//! delivery line is Yuzuno's and no Agent writes CI or review states by hand.
//! Each fact belongs to the head Core last read: that head's checks only
//! (a state observed for another commit says nothing of it), the newest
//! review of that head on the task (a review of an earlier head is no review
//! of this one), and the PR's newest merge entry on the task. When Core read
//! the PR, and whether that read is old or failed, is said beside them, as
//! the GitHub links say it (store.rs `decorate`). Nothing here asks GitHub.
use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

/// The newest review of one head of a link on a task (pr_reviews_task reads the task's rows): a round still fetching
/// its fixed revision has only the head it was asked for (review 9b623af4, as store.rs `pr_rounds_with_heads`).
const HEAD_REVIEW: &str = "SELECT data FROM pr_reviews WHERE task_id=?1 AND link_id=?2 \
    AND COALESCE(json_extract(data,'$.headSha'),json_extract(data,'$.requestedHeadSha'))=?3 ORDER BY rowid DESC LIMIT 1";
/// Whether the link has a review on the task at all.
const ANY_REVIEW: &str = "SELECT 1 FROM pr_reviews WHERE task_id=?1 AND link_id=?2 LIMIT 1";
/// The PR's newest merge entry on the task (merge_entries_task), and its repository's queue.
const MERGE_ENTRY: &str = "SELECT data FROM merge_entries WHERE task_id=?1 AND repository_id=?2 AND number=?3 ORDER BY rowid DESC LIMIT 1";
const MERGE_QUEUE: &str = "SELECT data FROM merge_repositories WHERE repository_id=?1";

/// `value` without its null fields.
fn present(mut value: Value) -> Value {
    if let Some(map) = value.as_object_mut() {
        map.retain(|_, v| !v.is_null());
    }
    value
}

/// The checks of `head` as Core last read them with the PR (client.rs `checks_summary`): their one state, whether
/// GitHub's lists were whole, when they were read, and by name those failed, cancelled or still running, with how
/// many passed (success or neutral). Null when Core read none for this head.
fn checks(ci: &Value, head: &str) -> Value {
    if ci["headSha"].as_str() != Some(head) {
        return Value::Null;
    }
    let all = ci["checks"].as_array().map(Vec::as_slice).unwrap_or_default();
    let named = |state: &str| -> Vec<Value> { all.iter().filter(|c| c["state"] == state).map(|c| c["name"].clone()).collect() };
    let passed = all.iter().filter(|c| matches!(c["state"].as_str(), Some("success" | "neutral"))).count();
    present(json!({"state": ci["state"], "complete": ci["complete"], "observedAt": ci["observedAt"],
        "failed": named("failure"), "cancelled": named("cancelled"), "pending": named("pending"), "passed": passed}))
}

/// A review as the card says it: its round, status and conclusion, and its findings still standing by priority
/// (an incremental round lists only those, its settled ones apart).
fn review(r: &Value) -> Value {
    let mut findings = serde_json::Map::new();
    for finding in r["findings"].as_array().into_iter().flatten() {
        let key = format!("P{}", finding["priority"].as_i64().unwrap_or(-1));
        let count = findings.get(&key).and_then(Value::as_i64).unwrap_or(0) + 1;
        findings.insert(key, json!(count));
    }
    // A round a review order chose that ended without a report (YN-291):
    // the class and code of its last attempt's failure, for what to do next.
    let last = r["attempts"].as_array().and_then(|a| a.last()).unwrap_or(&Value::Null);
    let stopped = if matches!(r["status"].as_str(), Some("failed" | "unknown")) && last["failure"]["class"].is_string() {
        json!({"class": last["failure"]["class"], "code": last["failure"]["code"]})
    } else {
        Value::Null
    };
    present(json!({"reviewId": r["id"], "round": r["round"], "status": r["status"], "conclusion": r["conclusion"],
        "findings": findings, "finishedAt": r["finishedAt"], "stopped": stopped}))
}

/// What Core knows of delivering the PR of `link` (a GitHub link of task `task`, its internal id, as
/// store.rs `task_links` gives it), for a PR that is neither merged nor closed:
/// - `headSha`, `observedAt`: the head Core last read and when (not GitHub's updated_at); `stale` and `readFailed`
///   as the links say them: the read is older than the links' bound, or the last refresh failed (`lastAttemptAt`);
/// - `checks`: that head's checks (`checks` above), null when none was read for it;
/// - `review`: the newest review of that head on this task, null with none; `earlierReview`: the task has reviews
///   of this PR, none of this head;
/// - `mergeQueue`: its newest merge entry on this task, with what holds it now, null with none.
pub(crate) fn delivery(db: &Connection, task: &str, link: &Value) -> Result<Value> {
    let snapshot = &link["snapshot"];
    let head = snapshot["headSha"].as_str().filter(|sha| !sha.is_empty());
    let link_id = link["id"].as_str().unwrap_or_default();
    let (checks, review, earlier) = match head {
        Some(head) => {
            let raw: Option<String> = db.query_row(HEAD_REVIEW, params![task, link_id, head], |r| r.get(0)).optional()?;
            let review = raw.map(|raw| serde_json::from_str::<Value>(&raw)).transpose()?.map(|r| self::review(&r));
            let earlier = review.is_none() && db.query_row(ANY_REVIEW, params![task, link_id], |_| Ok(())).optional()?.is_some();
            (self::checks(&snapshot["ci"], head), review, earlier)
        }
        None => (Value::Null, None, false),
    };
    let entry: Option<String> = db
        .query_row(MERGE_ENTRY, params![task, link["repositoryId"].as_i64(), link["number"].as_i64()], |r| r.get(0))
        .optional()?;
    let merge = match entry {
        None => Value::Null,
        Some(raw) => {
            let e: Value = serde_json::from_str(&raw)?;
            let queue: Option<String> = db.query_row(MERGE_QUEUE, [e["repositoryId"].as_i64()], |r| r.get(0)).optional()?;
            let queue = queue.map(|raw| serde_json::from_str::<Value>(&raw)).transpose()?.unwrap_or_else(|| json!({}));
            present(json!({"state": e["state"], "reason": e["reason"], "blocker": crate::merge_queue::store::blocker(&e, &queue)}))
        }
    };
    let failed = !link["error"].is_null();
    Ok(json!({
        "headSha": head, "observedAt": snapshot["observedAt"], "stale": link["stale"].as_bool().unwrap_or(false),
        "readFailed": failed, "lastAttemptAt": if failed { link["lastAttemptAt"].clone() } else { Value::Null },
        "checks": checks, "review": review, "earlierReview": earlier, "mergeQueue": merge,
    }))
}

/// Whether a CI watch's change on PR `number` of repository `repo` calls for reading the PR again (YN-274): a task
/// links it, and it has not merged, which GitHub cannot undo (YN-193).
pub(crate) fn reread(db: &Connection, repo: i64, number: u64) -> Result<bool> {
    Ok(db
        .query_row(
            "SELECT 1 FROM github_objects o WHERE o.id=?1 AND json_extract(o.data,'$.snapshot.state') IS NOT 'merged'
             AND EXISTS(SELECT 1 FROM github_task_links l WHERE l.object_id=o.id)",
            [format!("{repo}:pull:{number}")],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

#[cfg(test)]
#[path = "pull_stage_tests.rs"]
mod tests;
