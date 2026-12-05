//! A subscription that asked for one mail per head (`notify: "head_settled"`,
//! YN-248 ⑤): instead of a mail per completed run, one mail once every run
//! seen on the watched commit has completed, listing them; again only when a
//! run seen later completes (each run is told once, in ci_notifications, as
//! a per-run mail records it). It also hears once when its PR's head moves
//! on, since the watch keeps its commit and goes quiet, and once when no run
//! has appeared NO_RUN_SECONDS after it subscribed. A subscription without
//! notify keeps its mail per run and hears neither.
use anyhow::Result;
use rusqlite::{params, Connection};
use serde_json::{json, Value};

/// notify's values: a mail per run (the default, as before) or per head.
pub(crate) const EACH_RUN: &str = "each_run";
pub(crate) const HEAD_SETTLED: &str = "head_settled";
/// How long a subscription per head waits for a first run before it says
/// none has come.
pub(crate) const NO_RUN_SECONDS: i64 = 600;
/// At most this many runs a mail per head lists by name.
const LISTED: usize = 20;

/// SQL on a subscription `s`: it is mailed per run.
pub(super) const PER_RUN: &str = "COALESCE(json_extract(s.data,'$.notify'),'each_run')='each_run'";
/// SQL on a subscription `s`: every run its watch has seen has completed
/// with a conclusion, and GitHub's list of them was whole.
pub(super) const SETTLED: &str = "NOT EXISTS(SELECT 1 FROM ci_watch_runs w2 JOIN ci_runs r2 ON r2.id=w2.run_id \
    WHERE w2.watch_id=s.watch_id AND (json_extract(r2.data,'$.rawStatus') IS NOT 'completed' OR json_type(r2.data,'$.conclusion') IS NOT 'text')) \
    AND EXISTS(SELECT 1 FROM ci_watches cw2 WHERE cw2.id=s.watch_id AND json_extract(cw2.data,'$.truncated') IS NOT 1)";

/// The live subscriptions per head of watch `id`, with `more` SQL on `s`.
fn subscriptions(db: &Connection, id: &str, more: &str) -> Result<Vec<(String, Value)>> {
    let mut q = db.prepare(&format!(
        "SELECT s.id,s.data FROM ci_subscriptions s WHERE s.watch_id=?1 AND s.active=1 AND s.expires>?2 \
         AND json_extract(s.data,'$.notify')='{HEAD_SETTLED}' AND EXISTS(SELECT 1 FROM ci_watches cw WHERE cw.id=s.watch_id AND cw.failures<8) {more}"
    ))?;
    let rows = q
        .query_map(params![id, chrono::Utc::now().timestamp()], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    rows.into_iter().map(|(sid, raw)| Ok((sid, serde_json::from_str(&raw)?))).collect()
}

/// What a mail says of `w`: "PR #7", "main push" or the run's own name.
fn label(w: &Value, run: Option<&Value>) -> String {
    match w["kind"].as_str() {
        Some("pull") => format!("PR #{}", w["number"]),
        Some("commit") => format!("{} {}", w["branch"].as_str().unwrap_or(""), w["event"].as_str().unwrap_or("")),
        _ => run.and_then(|r| r["name"].as_str()).unwrap_or("Workflow").to_owned(),
    }
}

/// Core's mail to `sub`'s Agent on its task: its message ID.
fn message(db: &Connection, sub: &Value, body: String, source: Value, metadata: Value) -> Result<String> {
    let id = uuid::Uuid::new_v4().to_string();
    crate::collaboration_store::insert_message(
        db,
        json!({"id":id,"seq":0,"sender":{"kind":"system","id":"core","name":"Yuzuno Core"},"recipient":sub["agent"],"body":body,
            "taskId":sub["taskId"],"replyTo":null,"threadId":id,"createdAt":crate::model::now(),"source":source,"priority":"normal",
            "metadata":metadata}),
    )?;
    Ok(id)
}

/// The one status of a settled head: failed if a run failed, else cancelled
/// if one was, else passed when each passed or was skipped.
fn overall(runs: &[&Value]) -> &'static str {
    let any = |status: &str| runs.iter().any(|r| r["status"] == status);
    if any("failed") {
        "failed"
    } else if any("cancelled") {
        "cancelled"
    } else if runs.iter().all(|r| matches!(r["status"].as_str(), Some("passed" | "skipped"))) {
        "passed"
    } else {
        "unknown"
    }
}

/// One mail to each subscription per head of watch `id` whose watched commit
/// has settled (SETTLED) with a run it was not yet told of: every run of the
/// commit, each by its newest attempt, and which are new. Each run it covers
/// is recorded in ci_notifications, as a per-run mail records its run.
/// Whether a mail was sent.
pub(super) fn settled(db: &Connection, id: &str) -> Result<bool> {
    let subs = subscriptions(db, id, &format!("AND {SETTLED} AND EXISTS(SELECT 1 FROM ci_watch_runs w JOIN ci_runs r ON r.id=w.run_id \
        WHERE w.watch_id=s.watch_id AND NOT EXISTS(SELECT 1 FROM ci_notifications n WHERE n.subscription_id=s.id AND n.run_id=r.id))"))?;
    if subs.is_empty() {
        return Ok(false);
    }
    let w = super::store::watch(db, id)?;
    let rows = db
        .prepare("SELECT r.id,r.data FROM ci_watch_runs w JOIN ci_runs r ON r.id=w.run_id WHERE w.watch_id=?1 ORDER BY r.seq")?
        .query_map([id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let runs: Vec<(String, Value)> = rows.into_iter().map(|(rid, raw)| Ok((rid, serde_json::from_str(&raw)?))).collect::<Result<_>>()?;
    // Each run by its newest attempt.
    let mut newest: Vec<&(String, Value)> = Vec::new();
    for run in &runs {
        match newest.iter().position(|(_, r)| r["runId"] == run.1["runId"]) {
            Some(i) if newest[i].1["attempt"].as_str().and_then(|a| a.parse::<u64>().ok())
                >= run.1["attempt"].as_str().and_then(|a| a.parse::<u64>().ok()) => {}
            Some(i) => newest[i] = run,
            None => newest.push(run),
        }
    }
    let shown: Vec<&Value> = newest.iter().map(|(_, r)| r).collect();
    let status = overall(&shown);
    let label = label(&w, shown.first().copied());
    let count = |status: &str| shown.iter().filter(|r| r["status"] == status).count();
    let tally: Vec<String> = ["passed", "failed", "cancelled", "skipped"].iter()
        .filter(|s| count(s) > 0).map(|s| format!("{} {s}", count(s))).collect();
    for (sid, sub) in subs {
        let told: Vec<String> = db
            .prepare("SELECT run_id FROM ci_notifications WHERE subscription_id=?1")?
            .query_map([&sid], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        let fresh: Vec<&str> = runs.iter().map(|(rid, _)| rid.as_str()).filter(|rid| !told.iter().any(|t| t == rid)).collect();
        let mut listed: Vec<String> = newest.iter().take(LISTED).map(|(rid, r)| {
            format!("{} {} ({}, run {} attempt {}{})", r["name"].as_str().unwrap_or("Workflow"), r["status"].as_str().unwrap_or("unknown"),
                r["conclusion"].as_str().unwrap_or("no conclusion"), r["runId"].as_str().unwrap_or("?"), r["attempt"].as_str().unwrap_or("?"),
                if fresh.contains(&rid.as_str()) && !told.is_empty() { ", new" } else { "" })
        }).collect();
        if newest.len() > LISTED {
            listed.push(format!("and {} more (ci_list)", newest.len() - LISTED));
        }
        let again = if told.is_empty() { "" } else { " Runs on it were told before; those marked new were not." };
        let body = format!(
            "GitHub Actions {label}: every run seen on commit {} has completed: {status} ({}). {}.{again} Watched for {}. A run that starts on this commit later is mailed the same way once every run on it has completed again. Read ci_get(runKey=github:{}:<run>:<attempt>) for a run's jobs and steps. This result does not mean PR merge, review approval, or task completion.",
            w["expectedSha"].as_str().unwrap_or(""), tally.join(", "), listed.join("; "), sub["taskRef"].as_str().unwrap_or(""),
            w["repositoryId"]);
        let detail: Vec<Value> = shown.iter().map(|r| json!({"runId":r["runId"],"attempt":r["attempt"],"name":r["name"],
            "status":r["status"],"conclusion":r["conclusion"],"url":r["url"]})).collect();
        let mail = message(db, &sub, body, json!({"subscriptionId":sid,"ciHeadSettled":true}),
            json!({"kind":"ci","name":format!("{label} · CI on its commit"),"status":status,"notify":HEAD_SETTLED,"repositoryId":w["repositoryId"],
                "headSha":w["expectedSha"],"expectedSha":w["expectedSha"],"prNumber":if w["kind"]=="pull"{w["number"].clone()}else{Value::Null},
                "branch":w["branch"],"event":w["event"],"taskId":sub["taskId"],"url":w["url"],"runs":detail}))?;
        for rid in fresh {
            db.execute("INSERT OR IGNORE INTO ci_notifications(subscription_id,run_id,message_id) VALUES(?1,?2,?3)", params![sid, rid, mail])?;
        }
    }
    Ok(true)
}

/// After an observation of `w`: once to each subscription per head, its
/// PR's head moved on from the watched commit (older_commit), or no run has
/// appeared on it NO_RUN_SECONDS after it subscribed.
pub(super) fn observed(db: &Connection, w: &Value) -> Result<()> {
    let id = w["id"].as_str().unwrap_or_default();
    let watched = w["expectedSha"].as_str().unwrap_or("");
    if w["kind"] == "pull" && w["state"] == "older_commit" {
        let head = w["currentHeadSha"].as_str().unwrap_or("");
        for (sid, sub) in subscriptions(db, id, "AND json_type(s.data,'$.headNoticeId') IS NULL")? {
            let body = format!(
                "GitHub Actions: PR #{} in {} has a new head {head}. This subscription for {} watches {watched}, and its runs are still told when they complete; \
                 to wait for CI on the new head, call ci_subscribe again with expectedSha {head}. This is what GitHub reported, not a CI result.",
                w["number"], w["repository"].as_str().unwrap_or(""), sub["taskRef"].as_str().unwrap_or(""));
            let mail = message(db, &sub, body, json!({"subscriptionId":sid,"ciHeadChanged":true}),
                json!({"kind":"ci","name":format!("PR #{} · new head", w["number"]),"status":"head_changed","repositoryId":w["repositoryId"],
                    "expectedSha":watched,"currentHeadSha":head,"prNumber":w["number"],"taskId":sub["taskId"],"url":w["url"]}))?;
            db.execute("UPDATE ci_subscriptions SET data=json_set(data,'$.headNoticeId',?2) WHERE id=?1", params![sid, mail])?;
        }
    }
    let waiting = matches!(w["state"].as_str(), Some("watching" | "waiting_for_run")) && w["kind"] != "run";
    let runs: i64 = db.query_row("SELECT COUNT(*) FROM ci_watch_runs WHERE watch_id=?1", [id], |r| r.get(0))?;
    if !waiting || runs > 0 {
        return Ok(());
    }
    let now = chrono::Utc::now();
    for (sid, sub) in subscriptions(db, id, "AND json_type(s.data,'$.noRunYetNoticeId') IS NULL")? {
        let since = sub["createdAt"].as_str().and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok());
        if since.is_none_or(|at| (now - at.with_timezone(&chrono::Utc)).num_seconds() < NO_RUN_SECONDS) {
            continue;
        }
        let label = label(w, None);
        let body = format!(
            "GitHub Actions {label}: no run on commit {watched} has appeared in the {} minutes since this subscription for {} (last read {}). \
             GitHub may start none for it: no workflow for this event or these paths, Actions turned off, or a run waiting for approval. \
             Core keeps watching and tells its runs if they come. This is what Core observed, not a CI result.",
            NO_RUN_SECONDS / 60, sub["taskRef"].as_str().unwrap_or(""), w["observedAt"].as_str().unwrap_or("never"));
        let mail = message(db, &sub, body, json!({"subscriptionId":sid,"ciNoRunYet":true}),
            json!({"kind":"ci","name":format!("{label} · no run yet"),"status":"no_run_yet","repositoryId":w["repositoryId"],
                "expectedSha":watched,"prNumber":if w["kind"]=="pull"{w["number"].clone()}else{Value::Null},"branch":w["branch"],
                "event":w["event"],"taskId":sub["taskId"],"url":w["url"]}))?;
        db.execute("UPDATE ci_subscriptions SET data=json_set(data,'$.noRunYetNoticeId',?2) WHERE id=?1", params![sid, mail])?;
    }
    Ok(())
}
