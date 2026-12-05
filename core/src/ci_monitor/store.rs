use super::archive::{self, Place};
use super::{ACTIVE_SECONDS, DONE_SECONDS, MONITOR_SECONDS, Observed, Subscribe};
use crate::{
    collaboration_store as collaboration, github::client::Repository, model::now, store::Store,
};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

// Monitoring is current local state, separate from GitHub's last run fact.
// Match any subscriber: another Agent can still be keeping this run fresh.
const RUN_WATCHED: &str = "EXISTS(SELECT 1 FROM ci_watch_runs wr JOIN ci_watches cw ON cw.id=wr.watch_id JOIN ci_subscriptions cs ON cs.watch_id=cw.id WHERE wr.run_id=r.id AND cw.failures<8 AND cs.active=1 AND cs.expires>strftime('%s','now'))";

/// How many other attempts a failure mail lists, and how many of the newest
/// recorded failures of the same workflow it looks through (YN-196): a short
/// mail, and a bounded read inside the mail's transaction.
const SAME_LISTED: usize = 5;
const SAME_SCANNED: i64 = 200;
/// How many failed attempts' failed jobs and steps are kept for that note:
/// the newest, the oldest giving way to a new one (R-39). The note reads the
/// newest SAME_SCANNED of a workflow, so older ones are only its spare.
const FAILURES_KEPT: i64 = 10000;
/// The most runs one observation records: GitHub's list of a head as Core
/// reads it (10 pages of 100) and the 10 unfinished attempts it reads again.
pub(super) const OBSERVED_RUNS: usize = 1010;

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS ci_watches(id TEXT PRIMARY KEY, next_poll INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS ci_subscriptions(id TEXT PRIMARY KEY,watch_id TEXT NOT NULL REFERENCES ci_watches(id),agent_id TEXT NOT NULL,task_id TEXT NOT NULL REFERENCES collaboration_tasks(id),active INTEGER NOT NULL,expires INTEGER NOT NULL,data TEXT NOT NULL,UNIQUE(watch_id,agent_id,task_id));
        CREATE INDEX IF NOT EXISTS ci_subscriptions_scope ON ci_subscriptions(agent_id,task_id,active);
        CREATE INDEX IF NOT EXISTS ci_subscriptions_watch ON ci_subscriptions(watch_id,active,expires);
        CREATE INDEX IF NOT EXISTS ci_subscriptions_task ON ci_subscriptions(task_id);
        CREATE INDEX IF NOT EXISTS ci_watches_due ON ci_watches(next_poll);
        CREATE TABLE IF NOT EXISTS ci_runs(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS ci_watch_runs(watch_id TEXT NOT NULL REFERENCES ci_watches(id),run_id TEXT NOT NULL REFERENCES ci_runs(id),PRIMARY KEY(watch_id,run_id));
        CREATE TABLE IF NOT EXISTS ci_notifications(subscription_id TEXT NOT NULL REFERENCES ci_subscriptions(id),run_id TEXT NOT NULL REFERENCES ci_runs(id),message_id TEXT NOT NULL,PRIMARY KEY(subscription_id,run_id));
        CREATE TABLE IF NOT EXISTS ci_cache(endpoint TEXT PRIMARY KEY,data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS ci_control(id INTEGER PRIMARY KEY CHECK(id=1),cooldown INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS ci_run_failures(run_id TEXT PRIMARY KEY,repository_id TEXT NOT NULL,workflow_id TEXT NOT NULL,data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS ci_run_failures_workflow ON ci_run_failures(repository_id,workflow_id);")?;
    super::lifecycle::migrate(db)?;
    super::admission::migrate(db)?;
    archive::migrate(db)?;
    Ok(())
}
fn cooldown(db: &Connection) -> Result<i64> {
    Ok(db
        .query_row("SELECT cooldown FROM ci_control WHERE id=1", [], |r| {
            r.get(0)
        })
        .optional()?
        .unwrap_or(0))
}
fn actor_key(actor: Option<&str>) -> String {
    actor
        .map(|s| format!("agent:{s}"))
        .unwrap_or_else(|| "user".into())
}
/// A watch as a reader sees it, but for when it was last tried, when GitHub
/// last answered and when it is due again: every observation moves those.
fn untimed(w: &Value) -> Value {
    let mut w = w.clone();
    if let Some(fields) = w.as_object_mut() {
        for key in ["lastAttemptAt", "observedAt", "nextPollAt"] {
            fields.remove(key);
        }
    }
    w
}
pub(super) fn watch(db: &Connection, id: &str) -> Result<Value> {
    watch_in(db, id, Place::Main)
}
fn watch_in(db: &Connection, id: &str, place: Place) -> Result<Value> {
    let raw: String = db
        .query_row(&format!("SELECT data FROM {} WHERE id=?1", place.watches()), [id], |r| {
            r.get(0)
        })
        .context("CI watch not found")?;
    Ok(serde_json::from_str(&raw)?)
}
/// A subscription as readers see it, from the main tables or the archive
/// (R-39), which says so with archived: true.
pub(crate) fn subscription(db: &Connection, id: &str) -> Result<Value> {
    let place = archive::subscription_place(db, id)?.context("CI subscription not found")?;
    let (raw, active, expires): (String, bool, i64) = db.query_row(
        &format!("SELECT data,active,expires FROM {} WHERE id=?1", place.subscriptions()),
        [id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let mut v: Value = serde_json::from_str(&raw)?;
    v["active"] = json!(active && expires > chrono::Utc::now().timestamp());
    v["interests"] = super::lifecycle::interests(db, id, place)?;
    v["watch"] = watch_in(db, v["watchId"].as_str().context("Missing CI watch")?, place)?;
    if place == Place::Archive {
        v["archived"] = json!(true);
    }
    Ok(v)
}
/// The request as its caller sent it, which is what is kept and what a retry
/// of its requestId is compared with: a head named by a prefix stays that
/// prefix, though the watch holds the full head (YN-69 S5).
fn as_sent(input: &Subscribe) -> Result<Value> {
    let mut v = serde_json::to_value(input)?;
    if let Some(sha) = &input.sent_sha {
        v["expectedSha"] = json!(sha);
    }
    Ok(v)
}
fn previous(db: &Connection, actor: Option<&str>, input: &Subscribe) -> Result<Option<Value>> {
    let row: Option<(String,String)> = db.query_row("SELECT input_json,response_json FROM collaboration_requests WHERE actor=?1 AND operation='ci_subscribe' AND request_id=?2",params![actor_key(actor),input.request_id],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
    let Some((old, response)) = row else {
        return Ok(None);
    };
    ensure!(
        serde_json::from_str::<Value>(&old)? == as_sent(input)?,
        "idempotency_conflict: requestId already names a different CI subscription"
    );
    let response: Value = serde_json::from_str(&response)?;
    Ok(Some(subscription(
        db,
        response["subscriptionId"]
            .as_str()
            .context("Invalid CI receipt")?,
    )?))
}
/// While a commit watch has no run yet: every 30 s for ten minutes after it
/// was created or last asked for (a new request renews it), then every two
/// minutes, and after an hour every ten minutes, so a commit no workflow runs
/// for is not read at the active pace for days.
fn waiting_seconds(db: &Connection, w: &Value) -> Result<i64> {
    let newest: Option<String> = db.query_row(
        "SELECT MAX(json_extract(i.data,'$.openedAt')) FROM ci_interests i JOIN ci_subscriptions s ON s.id=i.subscription_id WHERE s.watch_id=?1 AND i.active=1",
        [w["id"].as_str()],
        |r| r.get(0),
    )?;
    let at = |v: Option<&str>| {
        v.and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|t| t.timestamp())
    };
    let since = at(w["createdAt"].as_str()).max(at(newest.as_deref()));
    let age = since.map_or(0, |t| chrono::Utc::now().timestamp() - t);
    Ok(match age {
        ..600 => ACTIVE_SECONDS,
        600..3600 => 120,
        _ => 600,
    })
}
fn notify(db: &Connection, watch_id: &str) -> Result<bool> {
    // A subscription per head (YN-248 ⑤) is told in head::settled.
    let mut q = db.prepare(&format!("SELECT s.id,s.data,r.id,r.data FROM ci_subscriptions s JOIN ci_watch_runs w ON w.watch_id=s.watch_id JOIN ci_runs r ON r.id=w.run_id LEFT JOIN ci_notifications n ON n.subscription_id=s.id AND n.run_id=r.id WHERE {} AND s.watch_id=?1 AND s.active=1 AND s.expires>?2 AND EXISTS(SELECT 1 FROM ci_watches cw WHERE cw.id=s.watch_id AND cw.failures<8) AND json_extract(r.data,'$.rawStatus')='completed' AND json_type(r.data,'$.conclusion')='text' AND n.message_id IS NULL LIMIT 100", super::head::PER_RUN))?;
    let rows = q
        .query_map(params![watch_id, chrono::Utc::now().timestamp()], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let sent = !rows.is_empty();
    let w = watch(db, watch_id)?;
    for (sid, sub, rid, raw) in rows {
        let sub: Value = serde_json::from_str(&sub)?;
        let run: Value = serde_json::from_str(&raw)?;
        let id = uuid::Uuid::new_v4().to_string();
        let label = if w["kind"] == "pull" {
            format!(
                "PR #{} · {}",
                w["number"],
                run["name"].as_str().unwrap_or("Workflow")
            )
        } else if w["kind"] == "commit" {
            format!(
                "{} {} · {}",
                w["branch"].as_str().unwrap_or(""),
                w["event"].as_str().unwrap_or(""),
                run["name"].as_str().unwrap_or("Workflow")
            )
        } else {
            run["name"].as_str().unwrap_or("Workflow").to_owned()
        };
        let same = if run["status"] == "failed" { same_failures(db, &rid)? } else { Vec::new() };
        let body = format!(
            "GitHub Actions {label}: {} ({}). Run {}, attempt {}, commit {}. Watched commit {} for {}. {} Read ci_get(runKey={rid}) for jobs/steps and native logs/artifacts links.{} This result does not mean PR merge, review approval, or task completion.",
            run["status"].as_str().unwrap_or("unknown"),
            run["conclusion"].as_str().unwrap_or("unknown conclusion"),
            run["runId"].as_str().unwrap(),
            run["attempt"].as_str().unwrap(),
            run["headSha"].as_str().unwrap(),
            w["expectedSha"].as_str().unwrap(),
            sub["taskRef"].as_str().unwrap(),
            run["url"].as_str().unwrap(),
            same_text(&same)
        );
        collaboration::insert_message(
            db,
            json!({"id":id,"seq":0,"sender":{"kind":"system","id":"core","name":"Yuzuno Core"},"recipient":sub["agent"],"body":body,"taskId":sub["taskId"],"replyTo":null,"threadId":id,"createdAt":now(),"source":{"ciRunKey":rid,"subscriptionId":sid},"priority":"normal","metadata":{"kind":"ci","name":label,"status":run["status"],"repositoryId":run["repositoryId"],"runId":run["runId"],"attempt":run["attempt"],"headSha":run["headSha"],"expectedSha":w["expectedSha"],"prNumber":if w["kind"]=="pull"{w["number"].clone()}else{Value::Null},"branch":w["branch"],"event":w["event"],"taskId":sub["taskId"],"conclusion":run["conclusion"],"url":run["url"],"sameFailure":same}}),
        )?;
        db.execute(
            "INSERT INTO ci_notifications(subscription_id,run_id,message_id) VALUES(?1,?2,?3)",
            params![sid, rid, id],
        )?;
    }
    let settled = super::head::settled(db, watch_id)?;
    Ok(sent || settled)
}

/// Other attempts of this run's workflow (same repository and workflow), the
/// most recently recorded first, that failed at a job and step of the same
/// names (YN-196): at most SAME_LISTED, from the SAME_SCANNED most recently
/// recorded failed attempts. Only runs Core observed count, and the same names
/// do not prove the same bug.
fn same_failures(db: &Connection, rid: &str) -> Result<Vec<Value>> {
    let mine: Option<(String, String, String)> = db
        .query_row(
            "SELECT repository_id,workflow_id,data FROM ci_run_failures WHERE run_id=?1",
            [rid],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((repository, workflow, mine)) = mine else {
        return Ok(Vec::new());
    };
    let mine: Vec<Value> = serde_json::from_str(&mine)?;
    // An attempt's run may be archived (R-39).
    let mut q = db.prepare("SELECT f.run_id,f.data,COALESCE((SELECT data FROM ci_runs WHERE id=f.run_id),(SELECT data FROM ci_runs_archive WHERE id=f.run_id)) FROM ci_run_failures f WHERE f.repository_id=?1 AND f.workflow_id=?2 AND f.run_id<>?3 ORDER BY f.rowid DESC LIMIT ?4")?;
    let rows = q
        .query_map(params![repository, workflow, rid, SAME_SCANNED], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let mut same = Vec::new();
    for (key, failed, run) in rows {
        let Some(run) = run else { continue };
        let failed: Vec<Value> = serde_json::from_str(&failed)?;
        let Some(hit) = failed.iter().find(|f| {
            mine.iter().any(|m| m["key"] == f["key"] && m["step"] == f["step"])
        }) else {
            continue;
        };
        let run: Value = serde_json::from_str(&run)?;
        same.push(json!({"runKey":key,"runId":run["runId"],"attempt":run["attempt"],"branch":run["branch"],"event":run["event"],"at":run["updatedAt"],"job":hit["job"],"step":hit["step"]}));
        if same.len() == SAME_LISTED {
            break;
        }
    }
    Ok(same)
}

/// The mail's sentence about `same_failures`, empty when there are none.
fn same_text(same: &[Value]) -> String {
    if same.is_empty() {
        return String::new();
    }
    let runs: Vec<String> = same
        .iter()
        .map(|s| {
            format!(
                "run {} attempt {} ({} {}, {}) {} > {}",
                s["runId"].as_str().unwrap_or("?"),
                s["attempt"].as_str().unwrap_or("?"),
                s["branch"].as_str().unwrap_or("?"),
                s["event"].as_str().unwrap_or("?"),
                s["at"].as_str().unwrap_or("?"),
                s["job"].as_str().unwrap_or(""),
                s["step"].as_str().filter(|v| !v.is_empty()).unwrap_or("no failed step")
            )
        })
        .collect();
    format!(
        " The same job and step also failed in {} other recent run(s) Core observed: {}. Read them before a rerun: this may be a flaky test or a red main.",
        same.len(),
        runs.join("; ")
    )
}

impl Store {
    /// Whether Core already recorded where this failed attempt failed (YN-196).
    pub(super) fn ci_failures_known(&self, run_key: &str) -> Result<bool> {
        let db = self.db.read()?;
        Ok(db
            .query_row("SELECT 1 FROM ci_run_failures WHERE run_id=?1", [run_key], |_| Ok(()))
            .optional()?
            .is_some())
    }
    /// Records where a failed attempt failed: its failed jobs and steps (at most
    /// 20), maybe none. The newest FAILURES_KEPT are kept: a new record takes
    /// the place of the oldest ones, which only the note ever read (R-39).
    pub(super) fn ci_record_failures(&self, run: &Value, failed: &[Value]) -> Result<()> {
        let mut db = self.db.write()?;
        let tx = db.transaction()?;
        let added = tx.execute(
            "INSERT OR IGNORE INTO ci_run_failures(run_id,repository_id,workflow_id,data) VALUES(?1,?2,?3,?4)",
            params![
                run["id"].as_str().context("Missing run key")?,
                run["repositoryId"].to_string(),
                run["workflowId"].to_string(),
                Value::from(failed.to_vec()).to_string()
            ],
        )?;
        if added > 0 {
            tx.execute(
                "DELETE FROM ci_run_failures WHERE rowid IN (SELECT rowid FROM ci_run_failures ORDER BY rowid DESC LIMIT -1 OFFSET ?1)",
                [FAILURES_KEPT],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
    /// Bounded recovery of committed terminal facts lacking notification receipts.
    /// This also drains large first-subscription batches without holding one huge
    /// mailbox transaction. It runs independently of the next remote poll time.
    pub(super) fn ci_flush_notifications(&self) -> Result<bool> {
        let mut db = self.db.write()?;
        let tx = db.transaction()?;
        let before = tx.total_changes();
        // A subscription per head is due only once its head has settled (YN-248
        // ⑤): one whose runs still run holds no other watch's mail back.
        let id: Option<String> = tx.query_row(&format!("SELECT s.watch_id FROM ci_subscriptions s JOIN ci_watch_runs w ON w.watch_id=s.watch_id JOIN ci_runs r ON r.id=w.run_id WHERE ({} OR {}) AND s.active=1 AND s.expires>?1 AND EXISTS(SELECT 1 FROM ci_watches cw WHERE cw.id=s.watch_id AND cw.failures<8) AND json_extract(r.data,'$.rawStatus')='completed' AND json_type(r.data,'$.conclusion')='text' AND NOT EXISTS(SELECT 1 FROM ci_notifications n WHERE n.subscription_id=s.id AND n.run_id=r.id) LIMIT 1", super::head::PER_RUN, super::head::SETTLED), [chrono::Utc::now().timestamp()], |r| r.get(0)).optional()?;
        let sent = if let Some(id) = id {
            notify(&tx, &id)?
        } else {
            false
        };
        // Also recover lifecycle cleanup after a restart, even with no due run.
        super::lifecycle::reconcile(&tx, None)?;
        let changed = tx.total_changes() > before;
        tx.commit()?;
        Ok(sent || changed)
    }
    pub(super) fn ci_previous(
        &self,
        actor: Option<&str>,
        input: &Subscribe,
    ) -> Result<Option<Value>> {
        let db = self.db.read()?;
        collaboration::actor_context(self, &db, actor)?;
        previous(&db, actor, input)
    }
    pub(crate) fn ci_subscribe(
        &self,
        actor: Option<&str>,
        input: Subscribe,
        repo: Repository,
        kind: &str,
        number: u64,
    ) -> Result<Value> {
        ensure!(
            input.notify.as_deref().is_none_or(|n| n == super::head::EACH_RUN || n == super::head::HEAD_SETTLED),
            "invalid_input: notify is each_run or head_settled"
        );
        let mut db = self.db.write()?;
        let tx = db.transaction()?;
        if let Some(v) = previous(&tx, actor, &input)? {
            return Ok(v);
        }
        // Reclaim terminal interests before applying the distinct-watch cap.
        super::lifecycle::reconcile(&tx, None)?;
        let (_, source) = collaboration::actor_context(self, &tx, actor)?;
        let agent_id = actor
            .or(input.agent_id.as_deref())
            .context("Choose an Agent to receive CI results")?;
        ensure!(
            actor.is_none() || input.agent_id.as_deref().is_none_or(|id| id == agent_id),
            "An Agent can subscribe only for itself"
        );
        let agent = self
            .brief_in(&tx, agent_id)?
            .context("Agent not found")?
            .agent;
        // Core alone reads GitHub and writes the mailbox, so an SSH Agent is watched
        // like a local one; only a closed Agent cannot receive results.
        ensure!(agent.closed_at.is_none(), "Choose an open Agent");
        let recipient = collaboration::agent_actor(self, &tx, agent_id)?;
        let (task, _) = collaboration::task_key(&tx, &input.task_id)?;
        let reference = collaboration::task_number(&tx, &task)?;
        let archived: Option<String> = tx.query_row(
            "SELECT json_extract(data,'$.archivedAt') FROM collaboration_tasks WHERE id=?1",
            [&task],
            |r| r.get(0),
        )?;
        ensure!(
            archived.is_none(),
            "Archived tasks cannot accept new CI subscriptions"
        );
        let owner = super::lifecycle::owner(&tx, actor, &task, &input, true)?;
        let closed: bool = tx.query_row("SELECT json_extract(data,'$.status') IN ('done','cancelled') FROM collaboration_tasks WHERE id=?1", [&task], |r| r.get(0))?;
        ensure!(
            !closed || kind != "pull",
            "Reopen the task to watch a PR candidate; a specific run or commit may still be subscribed for post-merge verification"
        );
        // A commit watch is its exact target: commit, branch and event.
        let wid = if kind == "commit" {
            format!(
                "{}:commit:{}:{}:{}",
                repo.id,
                input.event.as_deref().context("Missing event")?,
                input.branch.as_deref().context("Missing branch")?,
                input.expected_sha
            )
        } else {
            format!("{}:{kind}:{number}:{}", repo.id, input.expected_sha)
        };
        // An archived target comes back whole before anything is asked of it,
        // its receipts with it (R-39).
        archive::restore_watch(&tx, &wid)?;
        let epoch = chrono::Utc::now().timestamp();
        let mine: Option<(String, bool)> = tx
            .query_row(
                "SELECT id,active=1 AND expires>?4 FROM ci_subscriptions WHERE watch_id=?1 AND agent_id=?2 AND task_id=?3",
                params![wid, agent_id, task, epoch],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        // Only what is monitored now counts (R-39). A refusal is said on the
        // task in its own write, as the refused one is rolled back.
        if let Some(reason) = super::admission::refusal(&tx, &wid, mine.as_ref().is_some_and(|m| m.1), epoch)? {
            drop(tx);
            super::admission::notice(&mut db, &task, &wid, &recipient, &input.url, &input.expected_sha, &reason)?;
            anyhow::bail!(reason);
        }
        let mut w = json!({"id":wid,"repositoryId":repo.id,"repository":repo.full_name,"kind":kind,"number":number,"url":input.url,"expectedSha":input.expected_sha,"currentHeadSha":input.expected_sha,"state":"watching","error":null,"observedAt":null,"lastAttemptAt":null,"createdAt":now()});
        if kind == "commit" {
            w["branch"] = json!(input.branch);
            w["event"] = json!(input.event);
            w["state"] = json!("waiting_for_run");
            w["excludedRuns"] = json!(0);
        }
        tx.execute("INSERT INTO ci_watches(id,next_poll,data) VALUES(?1,0,?2) ON CONFLICT(id) DO UPDATE SET next_poll=MIN(next_poll,?3),failures=0",params![wid,w.to_string(),epoch+30])?;
        super::admission::admitted(&tx, &task, &wid, agent_id)?;
        let id = mine.as_ref().map_or_else(|| uuid::Uuid::new_v4().to_string(), |m| m.0.clone());
        let expires = chrono::Utc::now() + chrono::Duration::seconds(MONITOR_SECONDS);
        let mut sub = json!({"id":id,"watchId":wid,"agentId":agent_id,"agent":recipient,"taskId":task,"taskRef":reference,"source":source,"createdAt":now(),"expiresAt":expires.to_rfc3339(),"active":true});
        if let Some(notify) = &input.notify {
            sub["notify"] = json!(notify);
        }
        // A renewal of a subscription still active, in the notify it has,
        // keeps when it began and the notices it gave (headNoticeId,
        // noRunYetNoticeId): a new head is told once, and no_run_yet ten
        // minutes after it began, however often it is renewed (Lead 13363).
        // One that changes notify starts that choice afresh, as before, and
        // so does one ended or expired.
        if let Some((sid, true)) = &mine {
            let raw: String = tx.query_row("SELECT data FROM ci_subscriptions WHERE id=?1", [sid], |r| r.get(0))?;
            let old: Value = serde_json::from_str(&raw)?;
            let had = old["notify"].as_str().unwrap_or(super::head::EACH_RUN);
            if input.notify.as_deref().is_none_or(|notify| notify == had) {
                for field in ["createdAt", "headNoticeId", "noRunYetNoticeId"] {
                    if !old[field].is_null() {
                        sub[field] = old[field].clone();
                    }
                }
            }
        }
        // A renewal without notify (Core's delivery sends none) keeps the
        // subscription's choice (YN-248 ⑤).
        tx.execute(&format!("INSERT INTO ci_subscriptions(rowid,id,watch_id,agent_id,task_id,active,expires,data) VALUES({},?1,?2,?3,?4,1,?5,?6) ON CONFLICT(id) DO UPDATE SET active=1,expires=excluded.expires,\
            data=CASE WHEN json_type(excluded.data,'$.notify') IS NULL AND json_type(ci_subscriptions.data,'$.notify') IS NOT NULL \
            THEN json_set(excluded.data,'$.notify',json_extract(ci_subscriptions.data,'$.notify')) ELSE excluded.data END", archive::NEXT_SUBSCRIPTION),params![id,wid,agent_id,task,expires.timestamp(),sub.to_string()])?;
        tx.execute("INSERT INTO collaboration_requests(actor,operation,request_id,input_json,response_json) VALUES(?1,'ci_subscribe',?2,?3,?4)",params![actor_key(actor),input.request_id,as_sent(&input)?.to_string(),json!({"subscriptionId":id}).to_string()])?;
        super::lifecycle::register(
            &tx,
            &id,
            &owner,
            &actor_key(actor),
            &input.request_id,
            expires.timestamp(),
        )?;
        // Existing facts are shared; a new subscriber still receives its terminal result once.
        notify(&tx, &wid)?;
        let result = subscription(&tx, &id)?;
        tx.commit()?;
        Ok(result)
    }
    pub(crate) fn ci_unsubscribe(&self, actor: Option<&str>, id: &str) -> Result<Value> {
        let mut db = self.db.write()?;
        let tx = db.transaction()?;
        let sub = subscription(&tx, id)?;
        ensure!(
            actor.is_none_or(|a| sub["agentId"] == a),
            "An Agent can stop only its own subscription"
        );
        super::lifecycle::backfill(&tx)?;
        super::lifecycle::stop_subscription(&tx, id)?;
        let sub = subscription(&tx, id)?;
        tx.commit()?;
        Ok(sub)
    }
    /// Every subscription in scope, ended ones too, on the first page.
    pub(crate) fn ci_list(
        &self,
        agent: Option<&str>,
        task: Option<&str>,
        before: Option<i64>,
    ) -> Result<Value> {
        self.ci_list_scoped(agent, task, before, true)
    }
    /// Subscriptions do not page with runs, so they come on the first page
    /// only (no `before`): the active ones, or `all` the newest 200 with
    /// ended ones (YN-193: every page repeated 200 of them).
    pub(crate) fn ci_list_scoped(
        &self,
        agent: Option<&str>,
        task: Option<&str>,
        before: Option<i64>,
        all: bool,
    ) -> Result<Value> {
        let db = self.db.read()?;
        let task = task
            .map(|t| collaboration::task_key(&db, t).map(|v| v.0))
            .transpose()?;
        let mut ids: Vec<(String, i64)> = Vec::new();
        // Archived ones (R-39) ended long ago: none is active.
        let places: &[Place] = match (before, all) {
            (Some(_), _) => &[],
            (None, false) => &[Place::Main],
            (None, true) => &[Place::Main, Place::Archive],
        };
        for place in places {
            let mut q = db.prepare(&format!(
                "SELECT id,{order} FROM {table} WHERE (?1 IS NULL OR agent_id=?1) AND (?2 IS NULL OR task_id=?2) AND (?3 OR (active=1 AND expires>?4)) ORDER BY {order} DESC LIMIT 201",
                order = place.order(),
                table = place.subscriptions()
            ))?;
            ids.extend(
                q.query_map(params![agent, task, all, chrono::Utc::now().timestamp()], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<std::result::Result<Vec<_>, _>>()?,
            );
        }
        ids.sort_by(|a, b| b.1.cmp(&a.1));
        let ids: Vec<String> = ids.into_iter().take(201).map(|i| i.0).collect();
        let more = ids.len() > 200;
        let subscriptions = ids
            .iter()
            .take(200)
            .map(|id| subscription(&db, id))
            .collect::<Result<Vec<_>>>()?;
        // How many in scope are active, listed or not: the list holds the
        // newest 200, so a reader can tell whether every active one is on it.
        let active: i64 = db.query_row(
            "SELECT COUNT(*) FROM ci_subscriptions WHERE (?1 IS NULL OR agent_id=?1) AND (?2 IS NULL OR task_id=?2) AND active=1 AND expires>?3",
            params![agent, task, chrono::Utc::now().timestamp()],
            |r| r.get(0),
        )?;
        // The runs of the main tables' subscriptions and of archived ones,
        // through links of either place (a watch moves over several passes)
        // to runs of either place. A main link names a main run.
        let scope = "(?1 IS NULL OR s.agent_id=?1) AND (?2 IS NULL OR s.task_id=?2) AND (?3 IS NULL OR r.seq<?3) ORDER BY r.seq DESC LIMIT 51";
        let mut rows: Vec<(i64, String, bool)> = Vec::new();
        for (links, subs, runs) in [
            ("ci_watch_runs", "ci_subscriptions", "ci_runs"),
            ("ci_watch_runs", "ci_subscriptions_archive", "ci_runs"),
            ("ci_watch_runs_archive", "ci_subscriptions", "ci_runs"),
            ("ci_watch_runs_archive", "ci_subscriptions", "ci_runs_archive"),
            ("ci_watch_runs_archive", "ci_subscriptions_archive", "ci_runs"),
            ("ci_watch_runs_archive", "ci_subscriptions_archive", "ci_runs_archive"),
        ] {
            // An archived run is watched by no one.
            let watched = if runs == "ci_runs" { RUN_WATCHED } else { "0" };
            let sql = format!("SELECT DISTINCT r.seq,r.data,{watched} FROM {runs} r JOIN {links} w ON w.run_id=r.id JOIN {subs} s ON s.watch_id=w.watch_id WHERE {scope}");
            let mut q = db.prepare(&sql)?;
            rows.extend(
                q.query_map(params![agent, task, before], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                    .collect::<std::result::Result<Vec<_>, _>>()?,
            );
        }
        rows.sort_by(|a, b| b.0.cmp(&a.0));
        rows.dedup_by_key(|r| r.0);
        let mut runs = rows
            .into_iter()
            .take(51)
            .map(|(seq, raw, watched)| {
                let mut v: Value = serde_json::from_str(&raw)?;
                v["cursor"] = json!(seq);
                v["runWatched"] = json!(watched);
                Ok(v)
            })
            .collect::<Result<Vec<_>>>()?;
        let has_more = runs.len() > 50;
        runs.truncate(50);
        let cooldown = cooldown(&db)?;
        let cooldown = (cooldown > chrono::Utc::now().timestamp()).then(|| super::stamp(cooldown));
        // The queue's own follow-up of main's push CI (YN-97), read-only: the
        // conversation's GitHub Actions dock shows this as the releaser's wait
        // beside the runs its subscriptions hold.
        let merge_queue = super::live::queue_waits(&db, agent, task.as_deref(), chrono::Utc::now().timestamp())?
            .into_iter()
            .map(|wait| wait.item)
            .collect::<Vec<_>>();
        Ok(
            json!({"nextBefore":if has_more{runs.last().map(|v|v["cursor"].clone())}else{None},"runs":runs,"mergeQueue":merge_queue,"hasMore":has_more,"subscriptions":subscriptions,"subscriptionsTruncated":more,"activeSubscriptionCount":active,"cooldownUntil":cooldown,"source":"github_actions"}),
        )
    }
    /// The watches a manual refresh may check, most overdue first: those
    /// behind `run` (whoever subscribed), or else those behind the view. A
    /// stopped or expired subscription is not renewed and a watch paused after
    /// repeated failures is not resumed; both are only counted.
    pub(super) fn ci_refresh_targets(
        &self,
        agent: Option<&str>,
        task: Option<&str>,
        run: Option<&str>,
        limit: usize,
    ) -> Result<Value> {
        let db = self.db.read()?;
        let task = task
            .map(|t| collaboration::task_key(&db, t).map(|v| v.0))
            .transpose()?;
        if let Some(run) = run {
            archive::run(&db, run)?.context("Actions run not found; subscribe to its PR or run first")?;
        }
        let mut q = db.prepare("SELECT w.id,w.failures,?1 IS NOT NULL AS linked FROM ci_watches w WHERE (?1 IS NULL OR EXISTS(SELECT 1 FROM ci_watch_runs r WHERE r.watch_id=w.id AND r.run_id=?1)) AND EXISTS(SELECT 1 FROM ci_subscriptions s WHERE s.watch_id=w.id AND s.active=1 AND s.expires>?2 AND (?1 IS NOT NULL OR ((?3 IS NULL OR s.agent_id=?3) AND (?4 IS NULL OR s.task_id=?4)))) ORDER BY w.next_poll,w.id")?;
        let rows = q
            .query_map(
                params![run, chrono::Utc::now().timestamp(), agent, task],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, bool>(2)?,
                    ))
                },
            )?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let paused = rows.iter().filter(|r| r.1 >= 8).count();
        let mut watches = Vec::new();
        for (id, _, linked) in rows.iter().filter(|r| r.1 < 8).take(limit) {
            let mut w = watch(&db, id)?;
            w["linked"] = json!(linked);
            watches.push(w);
        }
        let more = rows.len() - paused - watches.len();
        let run_watched = run.map(|_| watches.iter().any(|w| w["linked"] == true));
        Ok(json!({"watches":watches,"paused":paused,"more":more,"runWatched":run_watched}))
    }
    pub(super) fn ci_run(&self, id: &str) -> Result<Value> {
        let db = self.db.read()?;
        let main: Option<(String, bool)> = db
            .query_row(
                &format!("SELECT r.data,{RUN_WATCHED} FROM ci_runs r WHERE r.id=?1"),
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        // An archived run is watched by no one (R-39).
        let (raw, watched) = match main {
            Some(found) => found,
            None => (
                archive::run(&db, id)?.context("Actions run not found; subscribe to its PR or run first")?.0,
                false,
            ),
        };
        let mut run: Value = serde_json::from_str(&raw)?;
        run["runWatched"] = json!(watched);
        Ok(run)
    }
    /// A manual one-off read must not create runs, link watches, reset failure
    /// counts, reschedule, renew subscriptions or emit completion mail.
    pub(super) fn ci_refresh_run(&self, run: Value) -> Result<bool> {
        let db = self.db.write()?;
        let id = run["id"].as_str().context("Missing run key")?;
        let (raw, archived) = archive::run(&db, id)?.context("Actions run not found")?;
        let old: Value = serde_json::from_str(&raw)?;
        ensure!(
            ["id", "repositoryId", "runId", "attempt", "headSha"]
                .into_iter()
                .all(|field| old[field] == run[field]),
            "Historical attempt identity or commit changed"
        );
        // Another observation (for example the former watch's list endpoint)
        // can be newer than this exact endpoint's shared conditional cache.
        let at = |v: &Value| {
            v["observedAt"]
                .as_str()
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                .map(|t| t.timestamp())
        };
        if at(&old) > at(&run)
            || (at(&old) == at(&run)
                && old["rawStatus"] == "completed"
                && run["rawStatus"] != "completed")
        {
            return Ok(false);
        }
        let changed =
            old["rawStatus"] != run["rawStatus"] || old["conclusion"] != run["conclusion"];
        db.execute(
            &format!("UPDATE {} SET data=?2 WHERE id=?1", if archived { "ci_runs_archive" } else { "ci_runs" }),
            params![id, run.to_string()],
        )?;
        Ok(changed)
    }
    /// When the next watch is due, no sooner than the shared cooldown ends.
    pub(super) fn ci_next_due(&self) -> Result<Option<i64>> {
        let db = self.db.read()?;
        let due: Option<i64> = db.query_row("SELECT MIN(next_poll) FROM ci_watches w WHERE failures<8 AND EXISTS(SELECT 1 FROM ci_subscriptions s WHERE s.watch_id=w.id AND s.active=1 AND s.expires>?1)", [chrono::Utc::now().timestamp()], |r| r.get(0))?;
        let cooldown = cooldown(&db)?;
        Ok(due.map(|due| due.max(cooldown)))
    }
    pub(super) fn ci_cooldown_until(&self) -> Result<i64> {
        let db = self.db.read()?;
        cooldown(&db)
    }
    pub(super) fn ci_due(&self) -> Result<Option<Value>> {
        let db = self.db.write()?;
        let epoch = chrono::Utc::now().timestamp();
        if cooldown(&db)? > epoch {
            return Ok(None);
        }
        let id:Option<String>=db.query_row("SELECT id FROM ci_watches w WHERE next_poll<=?1 AND failures<8 AND EXISTS(SELECT 1 FROM ci_subscriptions s WHERE s.watch_id=w.id AND s.active=1 AND s.expires>?1) ORDER BY next_poll,id LIMIT 1",[epoch],|r|r.get(0)).optional()?;
        let Some(id) = id else { return Ok(None) };
        db.execute(
            "UPDATE ci_watches SET next_poll=?2 WHERE id=?1",
            params![id, epoch + 60],
        )?;
        Ok(Some(watch(&db, &id)?))
    }
    /// Records an observation of watch `id`. Answers whether it changed what
    /// a reader sees (YN-198): a run new or changed, the watch in anything
    /// but when it was tried, answered and is due again, or a row its notices
    /// and lifecycle wrote. Most observations see what the last one saw.
    pub(crate) fn ci_observe(&self, id: &str, result: Result<Observed, String>) -> Result<bool> {
        let mut db = self.db.write()?;
        let tx = db.transaction()?;
        let mut w = watch(&tx, id)?;
        let before = untimed(&w);
        let mut runs_changed = false;
        let mut failures: i64 =
            tx.query_row("SELECT failures FROM ci_watches WHERE id=?1", [id], |r| {
                r.get(0)
            })?;
        w["lastAttemptAt"] = json!(now());
        let delay = match result {
            Ok(Observed {
                runs,
                head,
                pr,
                truncated,
                checked,
                excluded,
                ..
            }) => {
                ensure!(runs.len() <= OBSERVED_RUNS, "CI run observation exceeded its bound");
                // Whether this observation saw anything new: a run or attempt
                // not seen before, or a changed status or conclusion.
                let mut changed = false;
                for run in &runs {
                    ensure!(
                        run["repositoryId"] == w["repositoryId"]
                            && run["headSha"] == w["expectedSha"]
                            && (w["kind"] != "commit"
                                || (run["branch"] == w["branch"] && run["event"] == w["event"])),
                        "CI observation does not match watched repository/commit"
                    );
                    let rid = run["id"].as_str().context("Missing run key")?;
                    // A run an archived watch saw comes back first (R-39).
                    archive::restore_run(&tx, rid)?;
                    let previous: Option<String> = tx
                        .query_row("SELECT data FROM ci_runs WHERE id=?1", [rid], |r| r.get(0))
                        .optional()?;
                    // A new attempt of a live watch is always recorded: how many
                    // runs were recorded before never keeps it out (R-39).
                    if previous.is_none() {
                        changed = true;
                    }
                    if let Some(previous) = previous {
                        let previous: Value = serde_json::from_str(&previous)?;
                        if previous["rawStatus"] != run["rawStatus"]
                            || previous["conclusion"] != run["conclusion"]
                        {
                            changed = true;
                            // A visible detail refresh must revalidate the old jobs snapshot
                            // when its run changes state. Keep the body and ETag for 304.
                            let prefix = format!(
                                "repos/{}/actions/runs/{}/attempts/{}/jobs?",
                                run["repository"].as_str().unwrap(),
                                run["runId"].as_str().unwrap(),
                                run["attempt"].as_str().unwrap()
                            );
                            tx.execute("UPDATE ci_cache SET data=json_set(data,'$.fetchedAt',0) WHERE substr(endpoint,1,length(?1))=?1", [prefix])?;
                        }
                    }
                    tx.execute("INSERT INTO ci_runs(id,data) VALUES(?1,?2) ON CONFLICT(id) DO UPDATE SET data=excluded.data",params![rid,run.to_string()])?;
                    tx.execute(
                        "INSERT OR IGNORE INTO ci_watch_runs(watch_id,run_id) VALUES(?1,?2)",
                        params![id, rid],
                    )?;
                }
                w["currentPr"] = json!(pr);
                if let Some(head) = head {
                    w["currentHeadSha"] = json!(head);
                }
                // A commit watch says whether any of its runs exists yet.
                let linked: i64 = tx.query_row(
                    "SELECT COUNT(*) FROM ci_watch_runs WHERE watch_id=?1",
                    [id],
                    |r| r.get(0),
                )?;
                w["state"] = json!(if w["currentHeadSha"] != w["expectedSha"] {
                    "older_commit"
                } else if w["kind"] == "commit" && linked == 0 {
                    "waiting_for_run"
                } else if w["kind"] == "pull" && linked == 0 && super::lifecycle::conflicting(&w["currentPr"]) {
                    // No run will come for this head (YN-193).
                    "conflicting"
                } else {
                    "watching"
                });
                if w["kind"] == "commit" {
                    w["excludedRuns"] = json!(excluded);
                    // The quiet window behind a verification: since when
                    // complete, successful observations have seen nothing
                    // new. A change, a recovery after failed reads or a cut
                    // list starts it again.
                    if truncated {
                        w["quietSince"] = Value::Null;
                    } else if changed || failures > 0 || w["quietSince"].is_null() {
                        w["quietSince"] = json!(super::stamp(checked));
                    }
                }
                // When GitHub answered, not when this was written down.
                w["observedAt"] = json!(super::stamp(checked));
                w["error"] = Value::Null;
                w["truncated"] = json!(truncated);
                failures = 0;
                runs_changed = changed;
                // A conflicting head waits for the conflict to be resolved
                // as a commit waits for its first run: read less often.
                if w["state"] == "waiting_for_run" || w["state"] == "conflicting" {
                    waiting_seconds(&tx, &w)?
                } else if !runs.is_empty() && runs.iter().all(|r| r["rawStatus"] == "completed") {
                    DONE_SECONDS
                } else if w["state"] == "older_commit" && runs.iter().all(|r| r["rawStatus"] == "completed") {
                    // The PR moved on to a newer head and nothing of this
                    // one runs: no new CI comes for it (YN-193).
                    DONE_SECONDS
                } else {
                    ACTIVE_SECONDS
                }
            }
            Err(error) => {
                failures += 1;
                if w["kind"] == "commit" {
                    // Kept after a later success, for the expiry notice.
                    w["quietSince"] = Value::Null;
                    w["failedReads"] = json!(w["failedReads"].as_i64().unwrap_or(0) + 1);
                    w["lastFailedRead"] = json!({"at":now(),"error":error.clone()});
                }
                w["error"] = json!(error);
                w["state"] = json!(if failures >= 8 {
                    "needs_attention"
                } else {
                    "retrying"
                });
                (60_i64 * 2_i64.pow(failures.min(6) as u32)).min(3600)
            }
        };
        let due = chrono::Utc::now().timestamp() + delay;
        w["nextPollAt"] = json!(
            chrono::DateTime::from_timestamp(due, 0)
                .unwrap()
                .to_rfc3339()
        );
        tx.execute(
            "UPDATE ci_watches SET next_poll=?2,failures=?3,data=?4 WHERE id=?1",
            params![id, due, failures, w.to_string()],
        )?;
        let written = tx.total_changes();
        notify(&tx, id)?;
        if w["state"] == "conflicting" {
            super::lifecycle::conflict_notice(&tx, &w)?;
        }
        // A subscription per head hears of a new head or of no run (YN-248 ⑤).
        super::head::observed(&tx, &w)?;
        super::lifecycle::reconcile(&tx, None)?;
        let followed = tx.total_changes() != written;
        tx.commit()?;
        Ok(runs_changed || followed || untimed(&w) != before)
    }
    pub(super) fn ci_unfinished(&self, id: &str) -> Result<Vec<Value>> {
        let db = self.db.read()?;
        let mut q=db.prepare("SELECT r.data FROM ci_runs r JOIN ci_watch_runs w ON w.run_id=r.id WHERE w.watch_id=?1 AND (json_extract(r.data,'$.rawStatus') IS NOT 'completed' OR json_type(r.data,'$.conclusion') IS NOT 'text') ORDER BY r.seq DESC LIMIT 10")?;
        let rows = q
            .query_map([id], |r| r.get::<_, String>(0))?
            .map(|r| Ok(serde_json::from_str(&r?)?))
            .collect();
        rows
    }
    pub(super) fn ci_cache(&self, endpoint: &str) -> Result<(Option<Value>, i64)> {
        let db = self.db.read()?;
        let raw: Option<String> = db
            .query_row(
                "SELECT data FROM ci_cache WHERE endpoint=?1",
                [endpoint],
                |r| r.get(0),
            )
            .optional()?;
        Ok((
            raw.map(|r| serde_json::from_str(&r)).transpose()?,
            cooldown(&db)?,
        ))
    }
    pub(super) fn ci_cooldown(&self, until: i64) -> Result<()> {
        self.db.write()?.execute("INSERT INTO ci_control(id,cooldown) VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET cooldown=MAX(cooldown,excluded.cooldown)",[until])?;
        Ok(())
    }
    pub(super) fn ci_save_cache(&self, endpoint: &str, value: Value) -> Result<()> {
        let db = self.db.write()?;
        db.execute("INSERT INTO ci_cache(endpoint,data) VALUES(?1,?2) ON CONFLICT(endpoint) DO UPDATE SET data=excluded.data",params![endpoint,value.to_string()])?;
        db.execute("DELETE FROM ci_cache WHERE endpoint IN (SELECT endpoint FROM ci_cache ORDER BY json_extract(data,'$.fetchedAt') DESC LIMIT -1 OFFSET 256)",[])?;
        Ok(())
    }
}
