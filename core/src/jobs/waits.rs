//! Waiting for a Job without a second waiter (YN-285, R-103).
//!
//! Core mails a Job's or a run's outcome to the Agent that submitted it, at
//! normal priority: the mail never enters a turn while it runs and starts the
//! Agent's next turn once it is idle (collaboration_runtime.rs). Two things
//! keep an Agent from waiting for that mail with a shell of its own:
//!
//! - `whenDone`: each job_submit and job_run_submit answer, a replayed one
//!   included, says who Core mails, when, and what to do meanwhile, from the
//!   record as it is now. It is part of the answer only; it sends nothing.
//! - [`Store::job_waits`]: what a Claude Agent's bridge needs to refuse a
//!   Bash or Monitor call that only waits for one of the Agent's own
//!   unfinished Jobs, before it starts (runtimes/claude/job-waits.mjs).
use crate::store::Store;
use anyhow::Result;
use serde_json::{json, Value};

/// A Job of these statuses has not ended: Core mails its Agent once it does
/// (store.rs `notify`), or, for a run's stage, as its run's mail says.
const UNFINISHED: [&str; 5] = ["queued", "waiting", "starting", "running", "cancelling"];
/// The most Jobs one Agent's bridge is told about: local_jobs admits at most
/// 200 queued or waiting at once (store.rs `new_job`), and running ones are
/// fewer than its budget holds.
const MAX_JOBS: usize = 256;
/// Declared files of one Job, artifacts and outputs together: a Job declares
/// at most 20 outputs (Submit::validate), and its artifacts are a few.
const MAX_FILES: usize = 64;

/// Who the mail goes to, as the caller reads it: `you` when the caller is
/// that Agent, else the Agent by its name and ID.
fn recipient(record: &Value, actor: Option<&str>) -> (String, bool) {
    let id = record["agentId"].as_str().or(record["agent"]["id"].as_str()).unwrap_or_default();
    if actor.is_some_and(|actor| actor == id) {
        return ("you".to_owned(), true);
    }
    (format!("Agent {} ({id})", record["agent"]["name"].as_str().unwrap_or(id)), false)
}

/// What happens in the meantime: the mail's way in, and, for its own
/// recipient, that nothing has to wait for it.
fn meanwhile(own: bool, who: &str, read: &str) -> String {
    if own {
        format!(
            "The mail does not enter a turn while it runs: it starts your next turn once you are idle, so nothing has to wait for it \
             (no Shell, Monitor, sleep or polling). With no other independent work now, end this turn; after the mail, read {read}."
        )
    } else {
        format!("The mail does not enter a turn while it runs: it starts {who}'s next turn once it is idle.")
    }
}

/// `whenDone` of a job_submit answer: a Job submitted on its own, never a
/// run's stage. From its status now, so a replay of a Job that has already
/// ended says that it did, and whether its mail was written, without
/// promising another.
pub(super) fn when_done_job(job: &Value, actor: Option<&str>) -> String {
    let id = job["id"].as_str().unwrap_or_default();
    let (who, own) = recipient(job, actor);
    let status = job["status"].as_str().unwrap_or("unknown");
    if !UNFINISHED.contains(&status) {
        let mailed = job["notifications"][status].is_string();
        return format!(
            "This Job already ended ({status}){}. Read job_get(jobId={id}); no other mail comes for this answer.",
            if mailed { format!(" and Core mailed {who} its outcome") } else { String::new() }
        );
    }
    if job["service"].is_object() {
        return format!("This service Job serves until it is stopped; if it ends, Core mails {who}. Its readiness is not mailed.");
    }
    format!(
        "When this Job ends (succeeded, failed, cancelled or another end), Core mails {who} its outcome. {}{}",
        meanwhile(own, &who, &format!("job_get(jobId={id}) and job_logs")),
        if own {
            " Steps that need its result can go to Core as one run instead (job_run_submit: stages with needs, waitForAnalysis, afterRuns)."
        } else {
            ""
        }
    )
}

/// `whenDone` of a job_run_submit answer, from the run's status now
/// (runs.rs `run_status`): which of its mails are still to come, or which
/// one it already sent and what it waits for.
pub(super) fn when_done_run(run: &Value, actor: Option<&str>) -> String {
    let id = run["id"].as_str().unwrap_or_default();
    let (who, own) = recipient(run, actor);
    let status = run["status"].as_str().unwrap_or("unknown");
    let read = format!("job_run_get(runId={id})");
    match status {
        "succeeded" | "cancelled" => format!(
            "This run already ended ({status}){}. Read {read}; no other mail comes for this answer.",
            if run["notifications"][status].is_string() { format!(" and Core mailed {who} its outcome") } else { String::new() }
        ),
        "waiting_analysis" => format!(
            "A stage of this run waits for an analysis decision: Core mailed {who} its gate. Read {read}, then decide with job_run_decide; \
             nothing that needs that stage starts before."
        ),
        "failed" | "unknown" | "checkpointed" => format!(
            "This run is stopped ({status}): nothing more of it starts on its own, and Core mailed {who} why. Read {read}; \
             retry a stage with job_run_retry or stop the run with job_run_cancel."
        ),
        "blocked" => format!(
            "This run holds at its cost soft limit: no new stage attempt starts. Read {read}; its stages that run now still mail {who} as they end."
        ),
        _ => format!(
            "Core mails {who} about this run: once when it succeeds or its cancellation completes, when a stage ends without success and \
             without a declared retry, when a waitForAnalysis stage waits for job_run_decide, and once if a run it waits for (afterRuns) \
             holds it. {}{}",
            meanwhile(own, &who, &read),
            if own { " Later steps that need this run can go to Core now: a run with afterRuns naming it." } else { "" }
        ),
    }
}

/// Whether a Job's files are where an Agent's own shell finds them by the
/// same path: on this Core's host (no executor, or This Mac on a macOS Core)
/// for an Agent of this host, on that SSH machine for an Agent there. Windows
/// on this PC keeps its files there (remote.rs WINDOWS_DOWNLOAD).
pub(super) fn files_reachable(job: &Value, agent_machine: Option<&str>) -> bool {
    let executor = &job["executor"];
    let on_host = executor.is_null() || executor["kind"] == super::remote::MAC;
    match agent_machine {
        None => on_host,
        Some(machine) => !on_host && executor["kind"] == "ssh" && executor["machineId"] == machine,
    }
}

impl Store {
    /// The Agent's own Jobs that have not ended and whose outcome Core mails
    /// it (`agentId` is the mail's recipient, store.rs `notify`), each with
    /// the declared files its shell could wait for: artifacts and outputs,
    /// joined to the Job's cwd, only where the Agent's shell reaches them by
    /// that path. A service Job is left out: it serves until stopped, and its
    /// readiness is not mailed. Logs are under the Job's own ID
    /// (`<data>/jobs/<id>`, host.rs `folder`), which the bridge matches.
    pub(crate) fn job_waits(&self, agent_id: &str) -> Result<Value> {
        let agent_machine = self.agent(agent_id)?.remote.map(|remote| remote.machine.id);
        let db = self.db.read()?;
        let mut statement = db.prepare(&format!(
            "SELECT data FROM local_jobs WHERE agent_id=?1 AND status IN ({}) ORDER BY seq LIMIT {MAX_JOBS}",
            UNFINISHED.map(|status| format!("'{status}'")).join(",")
        ))?;
        let rows = statement.query_map([agent_id], |row| row.get::<_, String>(0))?;
        let mut jobs = Vec::new();
        for row in rows {
            let job: Value = serde_json::from_str(&row?)?;
            if job["service"].is_object() {
                continue;
            }
            let mut files = Vec::new();
            let cwd = job["cwd"].as_str().filter(|cwd| cwd.starts_with('/'));
            if let (true, Some(cwd)) = (files_reachable(&job, agent_machine.as_deref()), cwd) {
                let declared = job["artifacts"].as_array().into_iter().flatten().filter_map(|a| a["path"].as_str())
                    .chain(job["outputs"].as_array().into_iter().flatten().filter_map(Value::as_str));
                for path in declared.take(MAX_FILES) {
                    files.push(format!("{}/{}", cwd.trim_end_matches('/'), path.trim_start_matches("./")));
                }
            }
            let has_files = !files.is_empty();
            let mut entry = json!({"id": job["id"], "name": job["name"], "status": job["status"], "files": files});
            if has_files {
                // A watch on this whole folder is no wait for this Job alone.
                entry["cwd"] = job["cwd"].clone();
            }
            if let Some(run) = job["run"]["id"].as_str() {
                entry["runId"] = json!(run);
                entry["stage"] = job["run"]["stage"].clone();
            }
            jobs.push(entry);
        }
        Ok(json!(jobs))
    }
}
