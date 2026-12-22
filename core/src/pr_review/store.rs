//! Review runs are independent records, never task transitions or Agent rewrites.
use crate::{model::now, store::Store};
use anyhow::{ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

/// What a review's ended mail authorizes, as its sentence.
pub(crate) const GRANTS: &str = "It authorizes no merge, rework or other round.";

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS pr_reviews (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES collaboration_tasks(id),
      link_id TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL, report TEXT);
      CREATE INDEX IF NOT EXISTS pr_reviews_task ON pr_reviews(task_id);
      CREATE UNIQUE INDEX IF NOT EXISTS pr_reviews_active ON pr_reviews(task_id,link_id)
      WHERE status IN ('preparing','running');
      CREATE UNIQUE INDEX IF NOT EXISTS pr_reviews_open ON pr_reviews(task_id,link_id)
      WHERE status IN ('queued','preparing','running');",
    )?;
    super::evidence::migrate(db)
}

/// Why a new round of this exact base/head can't be complete: the latest
/// completed round of it under this coverage policy recorded a scope (only
/// such records count, never older or unknown ones) whose unsupported,
/// too-large or policy-excluded paths no round of the same candidate can
/// cover. The same base also means the same policy file.
fn known_unreviewable(tx: &Connection, task: &str, link: &str, base: &str, head: &str) -> Result<Option<String>> {
    let mut q = tx.prepare("SELECT data FROM pr_reviews WHERE task_id=?1 AND link_id=?2 AND status='completed' ORDER BY rowid DESC")?;
    let rows = q.query_map(params![task, link], |r| r.get::<_, String>(0))?;
    for row in rows {
        let run: Value = serde_json::from_str(&row?)?;
        if run["baseSha"] != base || run["headSha"] != head {
            continue;
        }
        let scope = &run["scope"];
        if run["coveragePolicyVersion"] != super::source::COVERAGE_VERSION
            || run["actualHarness"].is_null()
            || scope["version"].is_null()
            || scope["baseSha"] != base
            || scope["headSha"] != head
        {
            return Ok(None);
        }
        let gaps = super::source::scope::permanent_gaps(scope);
        if gaps.is_empty() {
            return Ok(None);
        }
        let named: Vec<_> = gaps
            .iter()
            .take(10)
            .map(|g| format!("{} ({}{})", g["path"].as_str().unwrap_or_default(), g["state"].as_str().unwrap_or_default(),
                g["reason"].as_str().map(|r| format!(", {r}")).unwrap_or_default()))
            .collect();
        return Ok(Some(format!(
            "Round {} ({}) of this exact base and head already found {} changed path{} no review of it can cover under the base's scope policy: {}{}. Another round would end incomplete for the same reason, so none was started. Report the gap and any independent evidence to whoever decides, or pass acknowledgeUnreviewable: true to review the other paths anyway. That only acknowledges these paths stay unreviewed: it is not an approval, doesn't lift any round limit and doesn't change how the result is judged.",
            run["round"], run["id"].as_str().unwrap_or_default(), gaps.len(), if gaps.len() == 1 { "" } else { "s" },
            named.join(", "), if gaps.len() > 10 { ", …" } else { "" }
        )));
    }
    Ok(None)
}

/// One PR's rounds across tasks, in the order they were created, except
/// `except`. Only a failed or unknown round's record can show that it
/// reached no verdict, and a cancelled one's that it was cancelled in the
/// queue before it started (round_limit.rs); any other is read as its status.
fn pr_rounds(tx: &Connection, repository: Option<i64>, number: Option<i64>, except: Option<&str>) -> Result<Vec<Value>> {
    Ok(pr_rounds_with_heads(tx, repository, number, except)?.into_iter().map(|(round, _)| round).collect())
}

/// `pr_rounds`, each with the head it reviewed: its resolved head, else the
/// head it asked for. Read in the same query, so the two stay in step.
fn pr_rounds_with_heads(tx: &Connection, repository: Option<i64>, number: Option<i64>, except: Option<&str>) -> Result<Vec<(Value, Option<String>)>> {
    let mut q = tx.prepare(
        "SELECT id,status,CASE WHEN status IN ('failed','unknown','cancelled') THEN data END,
                COALESCE(json_extract(data,'$.headSha'),json_extract(data,'$.requestedHeadSha')) FROM pr_reviews
           WHERE json_extract(data,'$.repositoryId')=?1 AND json_extract(data,'$.number')=?2 AND id IS NOT ?3 ORDER BY rowid",
    )?;
    let rows = q.query_map(params![repository, number, except], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?, r.get::<_, Option<String>>(3)?))
    })?;
    rows.map(|row| {
        let (id, status, data, head) = row?;
        let round = match data {
            Some(data) => serde_json::from_str(&data)?,
            None => json!({"id":id,"status":status}),
        };
        Ok((round, head))
    })
    .collect()
}

/// Whether a stored review counts toward its PR's started rounds, judged
/// with the PR's other rounds in the order they were created
/// (round_limit.rs). An id it can't find counts (YN-12 S4).
pub(crate) fn counts_toward_limit(tx: &Connection, review: &str) -> Result<bool> {
    let pr: Option<(Option<i64>, Option<i64>)> = tx
        .query_row(
            "SELECT json_extract(data,'$.repositoryId'),json_extract(data,'$.number') FROM pr_reviews WHERE id=?1",
            [review],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((repository, number)) = pr else {
        return Ok(true);
    };
    let rounds = pr_rounds(tx, repository, number, None)?;
    let counts = super::round_limit::counts(&rounds);
    Ok(rounds.iter().zip(counts).find(|(round, _)| round["id"] == review).is_none_or(|(_, counts)| counts))
}

/// The first round of this PR, across tasks and however it was started, that
/// counts toward its started rounds and reviewed `head`: its id and status
/// (YN-12 S4). A round that never resolved or asked for a head isn't at any.
pub(crate) fn counted_at_head(tx: &Connection, repository: Option<i64>, number: Option<i64>, head: &str) -> Result<Option<(String, String)>> {
    let rows = pr_rounds_with_heads(tx, repository, number, None)?;
    let rounds: Vec<Value> = rows.iter().map(|(round, _)| round.clone()).collect();
    let counts = super::round_limit::counts(&rounds);
    Ok(rows.iter().zip(counts).find_map(|((round, at), counts)| {
        (counts && at.as_deref().is_some_and(|at| at.eq_ignore_ascii_case(head))).then(|| {
            (round["id"].as_str().unwrap_or_default().to_owned(), round["status"].as_str().unwrap_or("unknown").to_owned())
        })
    }))
}

/// Started review rounds of one PR, any kind and a continuation included,
/// across tasks. Re-exported for the delivery flow's precheck.
pub(crate) use super::continuation::MAX_STARTED_ROUNDS;

/// Started review rounds of one PR across tasks (round_limit.rs), and how
/// many more ended without a report and don't count. A full round, an
/// incremental round, a continuation and a delivery round all count here.
pub(crate) fn started_rounds(tx: &Connection, linked: &Value) -> Result<(i64, usize)> {
    let rounds = pr_rounds(tx, linked["repositoryId"].as_i64(), linked["number"].as_i64(), None)?;
    let counts = super::round_limit::counts(&rounds);
    let started = counts.iter().filter(|c| **c).count() as i64;
    let uncounted = rounds
        .iter()
        .zip(&counts)
        .filter(|(r, c)| !**c && matches!(super::round_limit::ending(r), super::round_limit::Ending::NoReport { .. }))
        .count();
    Ok((started, uncounted))
}

/// The refusal's note on rounds that ended without a report.
pub(crate) fn uncounted_note(uncounted: usize) -> String {
    match uncounted {
        0 => String::new(),
        1 => " 1 more ended without a report and doesn't count.".into(),
        n => format!(" {n} more ended without a report and don't count."),
    }
}

/// The one refusal every path that counts this PR's started rounds shares.
/// The `round_limit:` prefix lets the delivery flow recognize it when a
/// round it authorized loses the race at startup (delivery/store.rs).
pub(crate) fn round_limit_refusal(started: i64, uncounted: usize, what: &str) -> String {
    format!(
        "round_limit: This PR already has {started} review rounds that started or may have started, across tasks; {what} would be one more than the {} it may use.{}",
        super::continuation::MAX_STARTED_ROUNDS,
        uncounted_note(uncounted)
    )
}

/// Who gets a copy of the end of a round, `data`, besides its own recipient
/// (YN-12 S2): the notification recipient of its task's active dispatch,
/// when an Agent started it that is that dispatch's executor. Read once, as
/// the round ends, so a dispatch made again to the same executor copies its
/// own dispatcher, and one made to another executor copies no one. None when
/// the copy would reach the same Agent as the original (both resolved as
/// Core's mail is, `executor_archive::delivered_to`: a released executor's
/// mail goes to its dispatcher), when the dispatcher started the round
/// itself, and for a review the task's delivery flow registered: the flow's
/// own mail tells its owner and recipient.
fn dispatcher_copy(tx: &Connection, data: &Value) -> Result<Option<crate::collaboration_store::TaskActor>> {
    let requester = &data["requestedBy"];
    let (Some(requester), Some(original), Some(task), Some(review)) = (
        requester["id"].as_str().filter(|_| requester["kind"] == "agent"),
        data["notificationRecipient"]["id"].as_str(),
        data["taskId"].as_str(),
        data["id"].as_str(),
    ) else {
        return Ok(None);
    };
    let Some(dispatch) = crate::collaboration_store::load_task(tx, task)?
        .dispatch
        .filter(|d| d.active && d.executor.kind == "agent" && d.executor.id == requester)
    else {
        return Ok(None);
    };
    let Some(to) = dispatch.notification_recipient.filter(|to| to.kind == "agent" && to.id != requester) else {
        return Ok(None);
    };
    use crate::executor_archive::delivered_to;
    if delivered_to(tx, &to.id)? == delivered_to(tx, original)? || crate::delivery::store::registers_review(tx, task, review)? {
        return Ok(None);
    }
    Ok(Some(to))
}

impl Store {
    /// Both review slots are taken (YN-192): `id`, just created, waits for
    /// one, and says how many rounds wait ahead of it.
    pub(crate) fn queue_pr_review(&self, id: &str) -> Result<Value> {
        let mut db = self.db.write()?;
        let tx = db.transaction()?;
        let data: String = tx.query_row("SELECT data FROM pr_reviews WHERE id=?1 AND status='preparing'", [id], |r| r.get(0))?;
        let ahead: i64 = tx.query_row("SELECT COUNT(*) FROM pr_reviews WHERE status='queued'", [], |r| r.get(0))?;
        let mut run: Value = serde_json::from_str(&data)?;
        run["status"] = json!("queued");
        run["phase"] = json!(match ahead {
            0 => "Waiting for a review slot: both are in use".to_owned(),
            1 => "Waiting for a review slot: both are in use, 1 round ahead".to_owned(),
            n => format!("Waiting for a review slot: both are in use, {n} rounds ahead"),
        });
        run["queue"] = json!({"ahead":ahead,"since":now()});
        tx.execute("UPDATE pr_reviews SET status='queued',data=?2 WHERE id=?1 AND status='preparing'", params![id, run.to_string()])?;
        tx.commit()?;
        Ok(run)
    }

    /// A queued round's slot is free: it is preparing now, as a round that
    /// found a slot at once; None when it ended meanwhile.
    pub(crate) fn dequeue_pr_review(&self, id: &str) -> Result<Option<Value>> {
        let mut db = self.db.write()?;
        let tx = db.transaction()?;
        let data: Option<String> = tx.query_row("SELECT data FROM pr_reviews WHERE id=?1 AND status='queued'", [id], |r| r.get(0)).optional()?;
        let Some(data) = data else { return Ok(None) };
        let mut run: Value = serde_json::from_str(&data)?;
        run["status"] = json!("preparing");
        run["phase"] = json!("Fetching fixed PR revision");
        run["queue"]["startedAt"] = json!(now());
        tx.execute("UPDATE pr_reviews SET status='preparing',data=?2 WHERE id=?1 AND status='queued'", params![id, run.to_string()])?;
        tx.commit()?;
        Ok(Some(run))
    }

    /// A queued round cancelled before it started: it ends cancelled, read
    /// nothing, and counts toward no round limit; true when it did. Read and
    /// written in one write, only while it is still queued: one that left the
    /// queue and started meanwhile is left as it is (YN-192, Lead seq 15511).
    pub(crate) fn cancel_queued_pr_review(&self, id: &str) -> Result<QueuedCancel> {
        let mut db = self.db.write()?;
        let tx = db.transaction()?;
        let data: Option<String> = tx
            .query_row("SELECT data FROM pr_reviews WHERE id=?1 AND status='queued'", [id], |r| r.get(0)).optional()?;
        let Some(data) = data else { return Ok(QueuedCancel::NoLongerQueued) };
        if !save_in(&tx, &cancelled_in_queue(serde_json::from_str(&data)?), None, true)? {
            return Ok(QueuedCancel::NoLongerQueued);
        }
        tx.commit()?;
        Ok(QueuedCancel::Cancelled)
    }

    /// The rounds that wait for a review slot, oldest first.
    pub(crate) fn queued_pr_reviews(&self) -> Result<Vec<String>> {
        let db = self.db.read()?;
        let mut query = db.prepare("SELECT id FROM pr_reviews WHERE status='queued' ORDER BY rowid")?;
        let ids = query.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<Vec<String>>>()?;
        Ok(ids)
    }

    pub(crate) fn recover_pr_reviews(&self) -> Result<()> {
        let pending = {
            let db = self.db.read()?;
            let mut q =
                db.prepare("SELECT data FROM pr_reviews WHERE status IN ('preparing','running')")?;
            let values = q
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            values
        };
        for raw in pending {
            let mut run: Value = serde_json::from_str(&raw)?;
            // Its native run had completed and shut down, and its report was
            // stored first: only the check after the review was interrupted.
            if run["ledger"]["nativeCompletion"] == "confirmed" && run["conclusion"].is_string() {
                run["status"] = json!("completed");
                if run["scope"].is_object() {
                    run["scope"]["checkAfterReview"] = json!("interrupted");
                }
                run["finishedAt"] = json!(now());
                run["phase"] = json!("completed");
                self.save_pr_review(&run, None)?;
                continue;
            }
            run["status"] = json!("unknown");
            run["conclusion"] = json!("unknown");
            run["error"] = json!("Core restarted before review completion was confirmed");
            super::policy::execution_reason(&mut run, "execution_unconfirmed");
            run["finishedAt"] = json!(now());
            // A review order's round: its last attempt ends with it, and
            // nobody takes it after a restart (YN-291).
            super::takeover::end(&mut run, "", false, Some("restart"));
            self.save_pr_review(&run, None)?;
        }
        Ok(())
    }
    pub(crate) fn previous_pr_review(
        &self,
        actor: Option<&str>,
        input: &super::Start,
    ) -> Result<Option<Value>> {
        let mut db = self.db.write()?;
        let tx = db.transaction()?;
        let answer = previous(self, &tx, actor, input)?;
        tx.commit()?;
        Ok(answer)
    }
    #[cfg(test)]
    pub(crate) fn create_pr_review(
        &self,
        actor: Option<&str>,
        input: &super::Start,
        id: &str,
    ) -> Result<(Value, bool)> {
        self.create_pr_review_with(actor, input, id, None)
    }
    /// A new round, with its reviewer `choice` when a review order chose it
    /// (route.rs); without one, the task's fixed reviewer, as before.
    pub(crate) fn create_pr_review_with(
        &self,
        actor: Option<&str>,
        input: &super::Start,
        id: &str,
        choice: Option<&super::route::Choice>,
    ) -> Result<(Value, bool)> {
        let mut db = self.db.write()?;
        let tx = db.transaction()?;
        if let Some(run) = previous(self, &tx, actor, input)? {
            return Ok((run, false));
        }
        let (author, source) = crate::collaboration_store::actor_context(self, &tx, actor)?;
        let task = crate::collaboration_store::task_key(&tx, &input.task_id)?.0;
        let link = &input.link_id;
        let linked = crate::github::store::task_links(&tx, &task)?
            .into_iter()
            .find(|v| v["id"] == link.as_str())
            .context("PR is no longer linked to this task")?;
        ensure!(
            linked["kind"] == "pull",
            "Only pull requests can be reviewed"
        );
        let count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM pr_reviews WHERE task_id=?1",
            [&task],
            |r| r.get(0),
        )?;
        ensure!(
            count < 1000,
            "This task has reached its review history limit"
        );
        let busy: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM pr_reviews WHERE task_id=?1 AND link_id=?2 AND status IN ('queued','preparing','running'))", params![task,link], |r| r.get(0))?;
        ensure!(!busy, "A review for this PR is already running");
        // Before a new paid round exists: an earlier completed round of this
        // exact candidate already found paths no round can cover.
        if input.acknowledge_unreviewable != Some(true) {
            let base = input.base_sha.as_deref().or(linked["snapshot"]["baseSha"].as_str());
            let head = input.head_sha.as_deref().or(linked["snapshot"]["headSha"].as_str());
            if let (Some(base), Some(head)) = (base, head) {
                if let Some(message) = known_unreviewable(&tx, &task, link, base, head)? {
                    anyhow::bail!(message);
                }
            }
        }
        // An incremental round relies on one completed full round of this PR
        // at another head, admitted from its stored record, and counts toward
        // the PR's started rounds shared with continuations. A full round is
        // bounded by the same count (YN-12 S1): only the user or the task's
        // current active dispatcher, explicitly, may start one beyond it.
        let (started, uncounted) = started_rounds(&tx, &linked)?;
        // This task's reviewer, fixed now: its fixed reviewer as before, or
        // what its review order chose before this transaction (YN-291).
        let (settings, config) = reviewer(&tx, &task, choice)?;
        let mut beyond = None;
        let incremental = match input.previous_review_id.as_deref() {
            None => {
                let flag = input.beyond_round_limit == Some(true);
                // The option belongs to one full round, and only to the user
                // or the agent that made the task's current active dispatch.
                // It is validated even below the limit, so an executor or an
                // inactive dispatcher is never silently accepted.
                let allowed = if actor.is_none() {
                    true
                } else {
                    crate::collaboration_store::load_task(&tx, &task)?
                        .dispatch
                        .is_some_and(|d| {
                            d.active
                                && d.requested_by.kind == "agent"
                                && Some(d.requested_by.id.as_str()) == actor
                        })
                };
                ensure!(
                    !flag || allowed,
                    "beyondRoundLimit is only for the agent that dispatched this task's active dispatch, or the user. No review was started."
                );
                if started >= super::continuation::MAX_STARTED_ROUNDS {
                    if flag || actor.is_none() {
                        beyond = Some(started);
                    } else {
                        anyhow::bail!(
                            "{} Report the result to whoever decides: the active dispatcher (beyondRoundLimit: true) or the user can start one more. No review was started.",
                            round_limit_refusal(started, uncounted, "a full round")
                        );
                    }
                }
                None
            }
            Some(earlier) => {
                ensure!(
                    input.beyond_round_limit != Some(true),
                    "beyondRoundLimit applies only to a full round. No review was started."
                );
                let stored: Option<String> = tx
                    .query_row("SELECT data FROM pr_reviews WHERE id=?1 AND task_id=?2 AND link_id=?3", params![earlier, task, link], |r| r.get(0))
                    .optional()?;
                let previous: Value = serde_json::from_str(&stored.context("No review with this previousReviewId belongs to this task's PR")?)?;
                let head = input.head_sha.as_deref().or(linked["snapshot"]["headSha"].as_str());
                super::incremental::admit(&previous, head, &serde_json::to_value(&settings)?).map_err(|refusal| anyhow::anyhow!("{refusal} No review was started."))?;
                ensure!(
                    started < super::continuation::MAX_STARTED_ROUNDS,
                    "{} Report the result to whoever decides. No review was started.",
                    round_limit_refusal(started, uncounted, "an incremental round")
                );
                Some(previous)
            }
        };
        let round: i64 = tx.query_row(
            "SELECT COUNT(*)+1 FROM pr_reviews WHERE task_id=?1 AND link_id=?2",
            params![task, link],
            |r| r.get(0),
        )?;
        ensure!(
            actor.is_none()
                || input
                    .notify_agent_id
                    .as_deref()
                    .is_none_or(|id| Some(id) == actor),
            "MCP review results are sent to the requesting Agent"
        );
        let recipient = input
            .notify_agent_id
            .as_deref()
            .or(actor)
            .map(|id| crate::collaboration_store::agent_actor(self, &tx, id))
            .transpose()?;
        crate::delivery::store::attach_review(&tx,&task,link,input.base_sha.as_deref(),input.head_sha.as_deref(),&config,&input.request_id,id)?;
        let mut data = json!({"requestId":input.request_id,"notificationRecipient":recipient,"requestedHarness":settings.harness,"actualHarness":null,"reviewId":id,"round":round,"requestedBy":author,"source":source,"id":id,"taskId":task,"linkId":link,"repository":linked["repository"],"repositoryId":linked["repositoryId"],"number":linked["number"],"url":linked["url"],"status":"preparing","phase":"Fetching fixed PR revision","requestedModel":settings.model,"actualModel":null,"requestedBaseSha":input.base_sha,"requestedHeadSha":input.head_sha,"baseSha":null,"headSha":null,"mergeBaseSha":null,"createdAt":now(),"finishedAt":null,"conclusion":"unknown","findings":[],"error":null,"policyVersion":super::policy::VERSION,"coveragePolicyVersion":super::source::COVERAGE_VERSION,"reasonCodes":[],"acknowledgedUnreviewable":input.acknowledge_unreviewable == Some(true),"ledger":{"version":super::continuation::LEDGER_VERSION}});
        let mut body = format!("Requested code review round {round} · {id}.");
        if let Some(choice) = choice {
            chosen_by_order(&mut data, &mut body, choice);
        }
        if let Some(previous) = &incremental {
            data["kind"] = json!("incremental");
            data["previousReviewId"] = previous["id"].clone();
            data["incremental"] = super::incremental::record(previous);
            // Under a fixed reviewer it keeps the Codex account an order's
            // round fixed, which its attempt confirms (YN-291).
            if let Some(account) = choice.is_none().then(|| super::route::followed_account(previous)).flatten() {
                data["parentAccount"] = account;
            }
            body = format!("Requested code review round {round} · {id}: an incremental review of a new head after round {}, reading what changed since, with its own budget and cost.", previous["round"]);
        }
        if let Some(started_before) = beyond {
            data["beyondRoundLimit"] = json!({"startedBefore":started_before,"by":author});
            body.push_str(&format!(
                " It is beyond this PR's {} started rounds, started by {}.",
                super::continuation::MAX_STARTED_ROUNDS,
                author.name.as_str()
            ));
        }
        tx.execute("INSERT INTO pr_reviews(id,task_id,link_id,status,data) VALUES(?1,?2,?3,'preparing',?4)", params![id,task,link,data.to_string()])?;
        let mut payload = serde_json::to_value(input)?;
        payload["taskId"] = json!(task);
        tx.execute("INSERT INTO collaboration_requests(actor,operation,request_id,input_json,response_json) VALUES(?1,'review_start',?2,?3,?4)",params![actor_key(actor),input.request_id,payload.to_string(),json!({"reviewId":id}).to_string()])?;
        crate::collaboration_store::activity(
            &tx,
            &task,
            "comment",
            &author,
            &source,
            json!({"body":format!("{body} Review execution and task acceptance remain separate."),"reviewId":id}),
        )?;
        tx.commit()?;
        Ok((data, true))
    }

    pub(crate) fn previous_pr_review_continuation(
        &self,
        actor: Option<&str>,
        input: &super::continuation::Continue,
    ) -> Result<Option<Value>> {
        let db = self.db.read()?;
        previous_continuation(self, &db, actor, input)
    }
    /// A continuation exists only once its parent is admitted from its own
    /// stored record, in the same transaction that reserves the budget, so
    /// two requests can never both reserve it. Returns the child, the
    /// parent it continues, and whether it was created now.
    #[cfg(test)]
    pub(crate) fn create_pr_review_continuation(
        &self,
        actor: Option<&str>,
        input: &super::continuation::Continue,
        id: &str,
    ) -> Result<(Value, Option<Value>, bool)> {
        self.create_pr_review_continuation_with(actor, input, id, None)
    }
    pub(crate) fn create_pr_review_continuation_with(
        &self,
        actor: Option<&str>,
        input: &super::continuation::Continue,
        id: &str,
        choice: Option<&super::route::Choice>,
    ) -> Result<(Value, Option<Value>, bool)> {
        let mut db = self.db.write()?;
        let tx = db.transaction()?;
        if let Some(run) = previous_continuation(self, &tx, actor, input)? {
            return Ok((run, None, false));
        }
        let (author, source) = crate::collaboration_store::actor_context(self, &tx, actor)?;
        let task = crate::collaboration_store::task_key(&tx, &input.task_id)?.0;
        let stored: Option<(String, String)> = tx
            .query_row("SELECT link_id,data FROM pr_reviews WHERE id=?1 AND task_id=?2", params![input.review_id, task], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        let (link, parent) = stored.context("No review with this reviewId belongs to this task")?;
        let parent: Value = serde_json::from_str(&parent)?;
        let linked = crate::github::store::task_links(&tx, &task)?
            .into_iter()
            .find(|v| v["id"] == link.as_str())
            .context("PR is no longer linked to this task")?;
        let busy: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM pr_reviews WHERE task_id=?1 AND link_id=?2 AND status IN ('queued','preparing','running'))", params![task,link], |r| r.get(0))?;
        ensure!(!busy, "A review for this PR is already running");
        // One continuation per parent. Only a child that provably started no
        // model (it failed before its native start was recorded) leaves it.
        let used: Option<String> = tx
            .query_row("SELECT data FROM pr_reviews WHERE task_id=?1 AND json_extract(data,'$.parentReviewId')=?2 AND NOT (status='failed' AND json_extract(data,'$.nativeStartedAt') IS NULL) ORDER BY rowid LIMIT 1", params![task, input.review_id], |r| r.get(0))
            .optional()?;
        if let Some(used) = used {
            let used: Value = serde_json::from_str(&used)?;
            anyhow::bail!(
                "Round {} already has continuation round {} ({}, {}); a review chain gets at most one, and its budget isn't refilled. Report the result to whoever decides; a new full round needs their authorization.",
                parent["round"], used["round"], used["id"].as_str().unwrap_or_default(), used["status"].as_str().unwrap_or("unknown")
            );
        }
        let (settings, config) = reviewer(&tx, &task, choice)?;
        let admitted = super::continuation::admit(&parent, input, &serde_json::to_value(&settings)?).map_err(|refusal| anyhow::anyhow!("{refusal} No continuation was started."))?;
        // At most two started rounds of this PR, the continuation included,
        // whichever task they belong to. A round counts unless its record
        // shows it reached no verdict (round_limit.rs): it started nothing,
        // or its harness failed before any report; every other one, older
        // history and unknown ones included, counts.
        let (started, uncounted) = started_rounds(&tx, &linked)?;
        ensure!(
            started < super::continuation::MAX_STARTED_ROUNDS,
            "{} Report the result to whoever decides. No continuation was started.",
            round_limit_refusal(started, uncounted, "a continuation")
        );
        let count: i64 = tx.query_row("SELECT COUNT(*) FROM pr_reviews WHERE task_id=?1", [&task], |r| r.get(0))?;
        ensure!(count < 1000, "This task has reached its review history limit");
        let round: i64 = tx.query_row("SELECT COUNT(*)+1 FROM pr_reviews WHERE task_id=?1 AND link_id=?2", params![task, link], |r| r.get(0))?;
        let recipient = actor
            .map(|id| crate::collaboration_store::agent_actor(self, &tx, id))
            .transpose()?;
        // Under a delivery of this exact candidate the continuation can be
        // only its current attempt's review, never an extra one.
        crate::delivery::store::attach_review(&tx, &task, &link, Some(&input.base_sha), Some(&input.head_sha), &config, &input.request_id, id).map_err(|error| {
            if error.to_string() == "Registered review already exists" {
                anyhow::anyhow!("This candidate's delivery round already has its review, and under a delivery a head gets one counted round: a continuation of it isn't one of the delivery's attempts, and delivery_continue won't authorize one. Report the result to whoever decides. No continuation was started.")
            } else {
                error
            }
        })?;
        let mut data = json!({"requestId":input.request_id,"notificationRecipient":recipient,"requestedHarness":settings.harness,"actualHarness":null,"reviewId":id,"round":round,"requestedBy":author,"source":source,"id":id,"taskId":task,"linkId":link,"repository":linked["repository"],"repositoryId":linked["repositoryId"],"number":linked["number"],"url":linked["url"],"status":"preparing","phase":"Fetching fixed PR revision","requestedModel":settings.model,"actualModel":null,"requestedBaseSha":input.base_sha,"requestedHeadSha":input.head_sha,"baseSha":null,"headSha":null,"mergeBaseSha":null,"createdAt":now(),"finishedAt":null,"conclusion":"unknown","findings":[],"error":null,"policyVersion":super::policy::VERSION,"coveragePolicyVersion":super::source::COVERAGE_VERSION,"reasonCodes":[],"acknowledgedUnreviewable":input.acknowledge_unreviewable == Some(true),"ledger":{"version":super::continuation::LEDGER_VERSION},
            "kind":"continuation","parentReviewId":parent["id"],"continuation":super::continuation::record(&parent, &admitted)});
        let mut chosen = String::new();
        if let Some(choice) = choice {
            chosen_by_order(&mut data, &mut chosen, choice);
        } else if let Some(account) = super::route::followed_account(&parent) {
            data["parentAccount"] = account;
        }
        tx.execute("INSERT INTO pr_reviews(id,task_id,link_id,status,data) VALUES(?1,?2,?3,'preparing',?4)", params![id, task, link, data.to_string()])?;
        let mut payload = serde_json::to_value(input)?;
        payload["taskId"] = json!(task);
        tx.execute("INSERT INTO collaboration_requests(actor,operation,request_id,input_json,response_json) VALUES(?1,'review_continue',?2,?3,?4)", params![actor_key(actor), input.request_id, payload.to_string(), json!({"reviewId":id}).to_string()])?;
        let targets = admitted["targets"].as_array().map_or(0, Vec::len);
        crate::collaboration_store::activity(
            &tx,
            &task,
            "comment",
            &author,
            &source,
            json!({"body":format!("Requested code review round {round} · {id}: a continuation of round {} for {targets} unread path{}, within that round's remaining budget. It is a new reviewer run with its own cost.{chosen} Review execution and task acceptance remain separate.", parent["round"], if targets == 1 { "" } else { "s" }),"reviewId":id}),
        )?;
        tx.commit()?;
        Ok((data, Some(parent), true))
    }

    /// A line of a round's task written by Core while the round runs: its
    /// takeover (takeover.rs).
    pub(crate) fn pr_review_note(&self, task: &str, review: &str, body: &str) -> Result<()> {
        let db = self.db.write()?;
        let actor = crate::collaboration_store::TaskActor { kind: "system".into(), id: "core".into(), name: "Yuzuno Core".into() };
        crate::collaboration_store::activity(&db, task, "comment", &actor, &Value::Null, json!({"body": body, "reviewId": review}))?;
        Ok(())
    }

    pub(crate) fn save_pr_review(&self, data: &Value, report: Option<&str>) -> Result<()> {
        let mut db = self.db.write()?;
        let tx = db.transaction()?;
        ensure!(save_in(&tx, data, report, false)?, "Review has already ended");
        tx.commit()?;
        Ok(())
    }

    /// As `cancel_queued_pr_review` writes it, from a record `run` read
    /// earlier: for the test that replays a cancel racing its round's start.
    #[cfg(test)]
    pub(crate) fn end_queued_from(&self, run: &Value) -> Result<bool> {
        let mut db = self.db.write()?;
        let tx = db.transaction()?;
        let ended = save_in(&tx, run, None, true)?;
        if ended {
            tx.commit()?;
        }
        Ok(ended)
    }
}

/// `run` saved in `tx`, with the mail and the task line its end sends:
/// false when no row took it (YN-192: `only_queued`, a round no longer
/// queued, which left the queue and started, is left as it is).
fn save_in(tx: &Connection, data: &Value, report: Option<&str>, only_queued: bool) -> Result<bool> {
    {
        let status = data["status"].as_str().context("Review status missing")?;
        let id = data["id"].as_str().context("Review id missing")?;
        let mut stored_data = data.clone();
        let notification_id = if !matches!(status, "preparing" | "running")
            && data["notificationRecipient"]["id"].is_string()
        {
            Some(uuid::Uuid::new_v4().to_string())
        } else {
            None
        };
        stored_data["notificationId"] = json!(notification_id);
        // A terminal run is immutable. A retry always gets a new record.
        // A round that ended without a report records, as it ends, whether it
        // counts toward its PR's started rounds and why (round_limit.rs).
        if !matches!(status, "preparing" | "running") {
            let others = pr_rounds(tx, data["repositoryId"].as_i64(), data["number"].as_i64(), Some(id))?;
            if let Some(stamp) = super::round_limit::stamp(data, &others) {
                stored_data["roundLimit"] = stamp;
            }
        }
        let round_limit = stored_data["roundLimit"]["why"].as_str().map(|why| format!(" {why}")).unwrap_or_default();
        // The dispatcher's copy of an executor's own round, named on the
        // record before it is written (review_get shows it).
        let copy = match notification_id {
            Some(_) => dispatcher_copy(tx, data)?.map(|to| (uuid::Uuid::new_v4().to_string(), to)),
            None => None,
        };
        if let Some((copy_id, to)) = &copy {
            stored_data["dispatcherCopy"] = json!({"messageId":copy_id,"recipient":to});
        }
        // Ending only a preparing or running round makes it end once, so
        // there is one original and at most one copy.
        let from = if only_queued { "('queued')" } else { "('queued','preparing','running')" };
        let n = tx.execute(&format!("UPDATE pr_reviews SET status=?2,data=?3,report=COALESCE(?4,report) WHERE id=?1 AND status IN {from}"),
            params![id,status,stored_data.to_string(),report])?;
        if n != 1 {
            return Ok(false);
        }
        if !matches!(status, "preparing" | "running") {
            let actor = crate::collaboration_store::TaskActor {
                kind: "system".into(),
                id: "core".into(),
                name: "Yuzuno Core".into(),
            };
            if let Some(message_id) = notification_id {
                let task = data["taskId"].as_str().context("Missing review task")?;
                let public_task =
                    crate::collaboration_store::task_number(tx, &crate::collaboration_store::task_key(tx, task)?.0)?;
                let mut body = format!("Code review {} has ended: {status}. Model conclusion: {}. Task {public_task}; PR {}. Fixed base {}, head {}, merge base {}. Read the retained report with review_get(taskId={public_task}, reviewId={id}). {GRANTS}{}", data["round"], data["conclusion"].as_str().unwrap_or("unknown"), data["url"].as_str().unwrap_or("unknown"), data["baseSha"].as_str().unwrap_or("not resolved"), data["headSha"].as_str().unwrap_or("not resolved"), data["mergeBaseSha"].as_str().unwrap_or("not resolved"), data["error"].as_str().map(|e|format!(" Error: {e}")).unwrap_or_default());
                if data["kind"] == "continuation" {
                    body.push_str(&format!(" It continued round {} within what that round left of its budget, as a new reviewer run; its coverage and conclusion are over both rounds.", data["continuation"]["parentRound"]));
                }
                if data["kind"] == "incremental" {
                    body.push_str(&format!(" It reviewed a new head after round {}, reading what changed since; that round's findings stay unless this one shows them fixed ({} settled).", data["incremental"]["previousRound"], data["settledFindings"].as_array().map_or(0, Vec::len)));
                }
                if let Some(codes) = data["reasonCodes"].as_array().filter(|codes| !codes.is_empty()) {
                    body.push_str(&format!(" Review reasons: {}.", codes.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", ")));
                }
                if let Some(attempts) = data["attempts"].as_array().filter(|a| a.len() > 1) {
                    let first = &attempts[0];
                    body.push_str(&format!(" Attempt 1 by {} stopped before any source was read ({} {}); attempt {} by {} took the round.",
                        first["label"].as_str().or(first["candidateId"].as_str()).unwrap_or("?"), first["failure"]["class"].as_str().unwrap_or("?"),
                        first["failure"]["code"].as_str().unwrap_or("?"), attempts.len(),
                        attempts[attempts.len() - 1]["label"].as_str().or(attempts[attempts.len() - 1]["candidateId"].as_str()).unwrap_or("?")));
                }
                body.push_str(&round_limit);
                // Typed so the mailbox notice reads "PR #n · Code review: …"
                // rather than a bare System notice (mailbox_notice.rs).
                let pr = data["url"]
                    .as_str()
                    .and_then(|url| url.split_once("/pull/"))
                    .map(|(_, rest)| rest.split('/').next().unwrap_or(rest))
                    .filter(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
                    .map(|n| format!("PR #{n}"));
                let metadata = json!({"kind":"review","reviewId":id,"status":status,"conclusion":data["conclusion"],"policyVersion":data["policyVersion"],"reasonCodes":data["reasonCodes"],"name":pr});
                crate::collaboration_store::insert_message(
                    tx,
                    json!({"id":message_id,"seq":0,"sender":actor,"recipient":data["notificationRecipient"],"body":body,"taskId":task,"replyTo":null,"threadId":message_id,"createdAt":now(),"source":{"reviewId":id},"priority":"normal","reviewId":id,
                        "metadata":metadata}),
                )?;
                if let Some((copy_id, to)) = copy {
                    let requester = &data["requestedBy"];
                    let body = format!(
                        "Copy for you as the dispatcher of {public_task}: {} started this round and was sent the result as well; the next step is its own, under your dispatch.\n\n{body}",
                        requester["name"].as_str().or(requester["id"].as_str()).unwrap_or("its executor")
                    );
                    let mut metadata = metadata;
                    metadata["copyFor"] = json!("dispatcher");
                    metadata["requester"] = requester["id"].clone();
                    crate::collaboration_store::insert_message(
                        tx,
                        json!({"id":copy_id,"seq":0,"sender":actor,"recipient":to,"body":body,"taskId":task,"replyTo":null,"threadId":copy_id,"createdAt":now(),"source":{"reviewId":id},"priority":"normal","reviewId":id,
                            "metadata":metadata}),
                    )?;
                }
            }
            crate::collaboration_store::activity(
                tx,
                data["taskId"].as_str().context("Missing task")?,
                "comment",
                &actor,
                &Value::Null,
                json!({"body":format!("Code review round {} · {}: {}. Model conclusion: {}. Open PR reviews for the fixed revision, findings and original report.{}{round_limit}",data["round"],id,status,data["conclusion"].as_str().unwrap_or("unknown"),data["error"].as_str().map(|s|format!(" {s}")).unwrap_or_default()),"reviewId":id}),
            )?;
        }
        Ok(true)
    }
}

/// What `cancel_queued_pr_review` did: ended the round, or found it no
/// longer queued (it started, or ended, meanwhile) and wrote nothing.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum QueuedCancel {
    Cancelled,
    NoLongerQueued,
}

/// What a queued round cancelled before it started records.
pub(super) fn cancelled_in_queue(mut run: Value) -> Value {
    run["status"] = json!("cancelled");
    run["conclusion"] = json!("unknown");
    run["error"] = json!("Cancelled while it waited for a review slot; it never started");
    super::policy::execution_reason(&mut run, "execution_cancelled");
    run["roundLimit"] = json!({"counts":false,"read":"nothing",
        "why":"It was cancelled while it waited for a review slot and never started, so it doesn't count toward this PR's two started rounds."});
    run["finishedAt"] = json!(now());
    run["phase"] = json!("cancelled");
    run
}

impl Store {
    pub(crate) fn list_pr_reviews(&self, task: &str, before: Option<i64>) -> Result<Value> {
        self.pr_reviews_page(task, before, false)
    }

    /// Agent discovery reads compact rows; the GUI keeps its original records.
    pub(crate) fn list_pr_review_summaries(&self, task: &str, before: Option<i64>) -> Result<Value> {
        self.pr_reviews_page(task, before, true)
    }

    fn pr_reviews_page(&self, task: &str, before: Option<i64>, compact: bool) -> Result<Value> {
        let db = self.db.read()?;
        let task = crate::collaboration_store::task_key(&db, task)?.0;
        let links = crate::github::store::task_links(&db, &task)?;
        let mut q = db.prepare("SELECT rowid,data FROM pr_reviews WHERE task_id=?1 AND rowid<?2 ORDER BY rowid DESC LIMIT 21")?;
        let rows = q.query_map(params![task, before.unwrap_or(i64::MAX)], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })?;
        let mut records = Vec::new();
        for row in rows {
            let (seq, raw) = row?;
            let mut data: Value = serde_json::from_str(&raw)?;
            data["cursor"] = json!(seq);
            data["outdated"] = links
                .iter()
                .find(|l| l["id"] == data["linkId"])
                .map_or(Value::Null, |link| outdated(&data, &link["snapshot"]));
            data["countsTowardLimit"] = super::round_limit::counts_toward_limit(&data);
            if compact {
                // Do not read or attach per-path evidence only to discard it.
                data = super::mcp::list_row(&data);
            } else {
                super::evidence::attach(&db, &task, &mut data)?;
            }
            records.push(data);
        }
        let has_more = records.len() > 20;
        records.truncate(20);
        // What a new review of this task would use, and where it comes from (T-190).
        let settings = match super::settings::resolve_spec(&db, &task)? {
            super::settings::Spec::Fixed(settings, source) => super::settings::sourced(settings, source)?,
            order => order.delivery_value()?,
        };
        let mut page = json!({"settings":settings,"reviews":records,"hasMore":has_more,"nextBefore":records.last().map(|r|r["cursor"].clone())});
        if compact {
            page["more"] = json!(super::mcp::LIST_MORE);
        }
        Ok(page)
    }

    /// One page of every review in the Workspace, newest first, for the Jobs
    /// list. It can be limited to one task, or to the reviews an Agent itself
    /// requested (its recorded `requestedBy`, never a recipient or assignee).
    /// `involving` is a conversation's own reviews, for its work dock (T-25):
    /// those its Agent requested, those sent to it, and those on a task
    /// assigned to it, so a developer sees the rounds a Lead starts on its PR.
    /// A link to one review reads just that row, however old.
    /// Rows are summaries: the report, findings and source evidence stay with
    /// the task and are read only when opened there. `outdated` comes from
    /// the page's own task links, read once per task on the page.
    pub(crate) fn index_pr_reviews(
        &self,
        agent: Option<&str>,
        involving: Option<&str>,
        task: Option<&str>,
        review: Option<&str>,
        before: Option<i64>,
    ) -> Result<Value> {
        let db = self.db.read()?;
        let task = task
            .map(|task| crate::collaboration_store::task_key(&db, task).map(|key| key.0))
            .transpose()?;
        let mut q = db.prepare(
            "SELECT r.rowid, r.data, json_extract(t.data,'$.title') FROM pr_reviews r
             JOIN collaboration_tasks t ON t.id=r.task_id
             WHERE r.rowid<?1 AND (?2 IS NULL OR r.task_id=?2)
               AND (?3 IS NULL OR (json_extract(r.data,'$.requestedBy.kind')='agent'
                                   AND json_extract(r.data,'$.requestedBy.id')=?3))
               AND (?4 IS NULL OR r.id=?4)
               AND (?5 IS NULL OR (json_extract(r.data,'$.requestedBy.kind')='agent'
                                   AND json_extract(r.data,'$.requestedBy.id')=?5)
                    OR json_extract(r.data,'$.notificationRecipient.id')=?5
                    OR json_extract(t.data,'$.assigneeAgentId')=?5)
             ORDER BY r.rowid DESC LIMIT 21",
        )?;
        let rows = q
            .query_map(
                params![before.unwrap_or(i64::MAX), task, agent, review, involving],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                    ))
                },
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let has_more = rows.len() > 20;
        let mut links = std::collections::HashMap::<String, Vec<Value>>::new();
        let mut reviews = Vec::new();
        for (cursor, raw, title) in rows.into_iter().take(20) {
            let data: Value = serde_json::from_str(&raw)?;
            let task_id = data["taskId"].as_str().unwrap_or_default().to_owned();
            if !links.contains_key(&task_id) {
                let read = crate::github::store::task_links(&db, &task_id)?;
                links.insert(task_id.clone(), read);
            }
            let outdated = links[&task_id]
                .iter()
                .find(|l| l["id"] == data["linkId"])
                .map_or(Value::Null, |link| outdated(&data, &link["snapshot"]));
            let mut row = super::mcp::index_row(&data);
            row.insert("taskRef".into(), json!(crate::collaboration_store::task_number(&db, &task_id)?));
            row.insert("taskTitle".into(), json!(title));
            row.insert(
                "findingsCount".into(),
                json!(data["findings"].as_array().map_or(0, Vec::len)),
            );
            row.insert("outdated".into(), outdated);
            row.insert("cursor".into(), json!(cursor));
            reviews.push(Value::Object(row));
        }
        Ok(json!({
            "reviews": reviews,
            "hasMore": has_more,
            "nextBefore": reviews.last().map(|r| r["cursor"].clone()),
        }))
    }

    pub(crate) fn pr_review_report(&self, task: &str, id: &str) -> Result<Value> {
        let db = self.db.read()?;
        let task = crate::collaboration_store::task_key(&db, task)?.0;
        let (cursor, data, report): (i64, String, Option<String>) = db.query_row(
            "SELECT rowid,data,report FROM pr_reviews WHERE id=?1 AND task_id=?2",
            params![id, task],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        let mut data: Value = serde_json::from_str(&data)?;
        data["cursor"] = json!(cursor);
        data["rawReport"] = json!(report);
        data["outdated"] = crate::github::store::task_links(&db, &task)?
            .iter()
            .find(|l| l["id"] == data["linkId"])
            .map_or(Value::Null, |l| outdated(&data, &l["snapshot"]));
        data["countsTowardLimit"] = super::round_limit::counts_toward_limit(&data);
        super::evidence::attach(&db, &task, &mut data)?;
        Ok(data)
    }
}

/// The reviewer a round being created gets, and what a delivery of it
/// compares (YN-291): under a fixed reviewer, that reviewer as before;
/// under a review order, the reviewer `choice` holds, chosen from this same
/// order version before this transaction. A change between the two refuses
/// the round before it exists.
fn reviewer(tx: &Connection, task: &str, choice: Option<&super::route::Choice>) -> Result<(super::settings::Settings, Value)> {
    use super::settings::Spec;
    let spec = super::settings::resolve_spec(tx, task)?;
    let changed = "This task's review settings changed while the round was being set up; start again with the same requestId. No review was started.";
    match (&spec, choice) {
        (Spec::Fixed(settings, _), None) => Ok((settings.clone(), serde_json::to_value(settings)?)),
        (Spec::Order(order, source), Some(choice)) => {
            ensure!(choice.route["orderVersion"] == order.version && choice.route["source"] == *source, changed);
            let settings = super::settings::Settings { harness: choice.chosen.harness.clone(), model: choice.chosen.model.clone() };
            Ok((settings, spec.delivery_value()?))
        }
        _ => anyhow::bail!(changed),
    }
}

/// A round whose reviewer its review order chose keeps the route and its
/// first attempt, and its task line names the reviewer.
fn chosen_by_order(data: &mut Value, body: &mut String, choice: &super::route::Choice) {
    data["reviewRoute"] = choice.route.clone();
    data["attempts"] = json!([choice.chosen.attempt(1)]);
    let name = choice.chosen.candidate["label"].as_str().or(choice.chosen.candidate["id"].as_str()).unwrap_or("?").to_owned();
    body.push_str(&format!(" Reviewer: {name} ({}, {}), from the {} review order.", choice.chosen.harness, choice.chosen.model,
        choice.route["source"].as_str().unwrap_or("workspace")));
}

/// Whether a round no longer reads the PR as its link last saw it: its fixed
/// base or head differs. A merged or closed PR's base moves on by the merge
/// itself, or no longer matters, so there only the head says (YN-193): the
/// round of the head that merged is not outdated.
pub(super) fn outdated(run: &Value, snapshot: &Value) -> Value {
    let finished = matches!(snapshot["state"].as_str(), Some("merged" | "closed"));
    match (
        run["baseSha"].as_str(),
        run["headSha"].as_str(),
        snapshot["baseSha"].as_str(),
        snapshot["headSha"].as_str(),
    ) {
        (_, Some(h), _, Some(nh)) if finished => json!(h != nh),
        (Some(b), Some(h), Some(nb), Some(nh)) => json!(b != nb || h != nh),
        _ => Value::Null,
    }
}

fn actor_key(actor: Option<&str>) -> String {
    actor
        .map(|a| format!("agent:{a}"))
        .unwrap_or_else(|| "user".into())
}
/// The same requestId returns the same continuation and never starts
/// another model; another payload under it is refused.
fn previous_continuation(
    store: &Store,
    db: &Connection,
    actor: Option<&str>,
    input: &super::continuation::Continue,
) -> Result<Option<Value>> {
    crate::collaboration_store::actor_context(store, db, actor)?;
    let task = crate::collaboration_store::task_key(db, &input.task_id)?.0;
    let mut expected = serde_json::to_value(input)?;
    expected["taskId"] = json!(task);
    let receipt: Option<(String, String)> = db.query_row("SELECT input_json,response_json FROM collaboration_requests WHERE actor=?1 AND operation='review_continue' AND request_id=?2", params![actor_key(actor), input.request_id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
    let Some((payload, response)) = receipt else {
        return Ok(None);
    };
    ensure!(
        serde_json::from_str::<Value>(&payload)? == expected,
        "idempotency_conflict: requestId already has a different continuation payload"
    );
    let response: Value = serde_json::from_str(&response)?;
    let raw: String = db.query_row("SELECT data FROM pr_reviews WHERE id=?1", [response["reviewId"].as_str().context("Invalid review receipt")?], |r| r.get(0))?;
    Ok(Some(serde_json::from_str(&raw)?))
}
fn previous(
    store: &Store,
    db: &Connection,
    actor: Option<&str>,
    input: &super::Start,
) -> Result<Option<Value>> {
    crate::collaboration_store::actor_context(store, db, actor)?;
    let task = crate::collaboration_store::task_key(db, &input.task_id)?.0;
    let mut expected = serde_json::to_value(input)?;
    expected["taskId"] = json!(task);
    let receipt: Option<(String,String)> = db.query_row("SELECT input_json,response_json FROM collaboration_requests WHERE actor=?1 AND operation='review_start' AND request_id=?2",params![actor_key(actor),input.request_id],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
    let Some((payload, response)) = receipt else {
        // A delivery request that was replaced has no round to return and
        // never gets one: refused before any candidate is matched (YN-12 S4).
        crate::delivery::store::refuse_replaced_request(db, &task, &input.request_id)?;
        let registered = crate::delivery::store::registered_review(db,&task,&input.link_id,input.base_sha.as_deref(),input.head_sha.as_deref())?;
        if let Some(run) = &registered {
            db.execute("INSERT INTO collaboration_requests(actor,operation,request_id,input_json,response_json) VALUES(?1,'review_start',?2,?3,?4)",params![actor_key(actor),input.request_id,expected.to_string(),json!({"reviewId":run["id"]}).to_string()])?;
        }
        return Ok(registered);
    };
    ensure!(
        serde_json::from_str::<Value>(&payload)? == expected,
        "idempotency_conflict: requestId already has a different review payload"
    );
    let response: Value = serde_json::from_str(&response)?;
    let raw: String = db.query_row(
        "SELECT data FROM pr_reviews WHERE id=?1",
        [response["reviewId"]
            .as_str()
            .context("Invalid review receipt")?],
        |r| r.get(0),
    )?;
    Ok(Some(serde_json::from_str(&raw)?))
}
