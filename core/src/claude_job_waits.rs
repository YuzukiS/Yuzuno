//! Each Claude Agent's bridge is told its own unfinished Jobs (YN-285), so
//! that its PreToolUse hook can refuse a Bash or Monitor call that only waits
//! for one of them, before anything starts (runtimes/claude/job-waits.mjs).
//!
//! The list follows the Jobs' own lifecycle, never a poll: any Job change
//! (`jobs::changed`) marks it, and the next collaboration round reads each
//! connected Claude Agent's Jobs again (`Store::job_waits`) and sends a
//! bridge its list only when that changed since what its runtime was last
//! sent. Two moments do not wait for that round, since the model's next call
//! may already wait for a Job: `job_submit` and `job_run_submit` send their
//! Agent's list before they answer, and a runtime that becomes ready (started,
//! or taken up again) is sent its list before any prompt reaches it.
//! Each list replaces the one before. Lists are read and numbered one at a
//! time, and a bridge keeps only a newer `version` of the same Core run
//! (`coreRun`), so lists that overtake each other leave the newest, and a
//! bridge that outlives a Core takes the next Core's lists. A bridge from before this (`Unknown
//! operation`), or one started without the hook, is not sent another for
//! that runtime: it has no list, so it refuses nothing.
use crate::claude::Bridge;
use crate::workspace::Workspace;
use serde_json::json;
use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex,
};
use std::time::Duration;
use tokio::task::JoinHandle;

/// How long a round or a submit waits for the bridges to take their lists.
/// A bridge takes one at once; one that does not answer by then is left to
/// its own request, and the round goes on (mail after it included).
const ANSWER_WAIT: Duration = Duration::from_secs(2);

/// What one runtime of an Agent was last sent.
#[derive(Clone, Debug, PartialEq)]
enum Sent {
    /// This list, as sent.
    Jobs(String),
    /// Its bridge takes no list.
    Unsupported,
}

pub(crate) struct JobWaits {
    /// Set by a Job change, or a list a bridge did not take; taken by the round.
    dirty: AtomicBool,
    /// This Core run, sent with each list: a bridge that outlives a Core (a
    /// remote host, a session kept across an update) takes the next Core's
    /// lists, whose versions start again, in place of the last one's.
    run: String,
    /// Orders this run's lists: a bridge keeps only a newer one of a run.
    version: AtomicU64,
    /// By Agent: its runtime's generation and what that runtime was sent.
    sent: Mutex<HashMap<String, (u64, Sent)>>,
    /// Held while a list is read and numbered: a newer number is a newer read.
    reading: tokio::sync::Mutex<()>,
}

impl Default for JobWaits {
    fn default() -> Self {
        // A Core that starts (an update's included) reads them all once.
        Self {
            dirty: AtomicBool::new(true),
            run: uuid::Uuid::new_v4().to_string(),
            version: AtomicU64::new(0),
            sent: Mutex::default(),
            reading: Default::default(),
        }
    }
}

impl JobWaits {
    /// Some Agent's Jobs, or its runtime, changed: read them again.
    pub(crate) fn mark(&self) {
        self.dirty.store(true, Ordering::Release);
    }
}

/// A bridge that takes no list from this runtime: one from before this, one
/// whose session has no hook for it (no Workspace MCP, or read only, which
/// refuses its shell already), or one that refused this Core's list as
/// invalid, which a later round would send again unchanged.
fn unsupported(error: &anyhow::Error) -> bool {
    let text = format!("{error:#}");
    if text.contains("Invalid Job wait list") {
        eprintln!("Claude Job waits: {text}");
    }
    ["Unknown operation", "Job wait guard is not available", "Invalid Job wait list"].iter().any(|known| text.contains(known))
}

impl Workspace {
    /// One collaboration round's part: each connected Claude Agent's list,
    /// sent where it changed. Waits at most ANSWER_WAIT for the answers, so
    /// that a Job's end reaches the bridge before the mail this round
    /// delivers about it.
    pub(crate) async fn sync_claude_job_waits(self: &Arc<Self>) {
        if !self.claude_job_waits.dirty.swap(false, Ordering::AcqRel) {
            return;
        }
        let runtimes: Vec<_> = self.claudes.lock().unwrap().iter()
            .map(|(id, connection)| (id.clone(), connection.generation, connection.bridge.clone()))
            .collect();
        // A runtime that is gone was sent nothing its next one keeps.
        self.claude_job_waits.sent.lock().unwrap()
            .retain(|id, (generation, _)| runtimes.iter().any(|(agent, current, _)| agent == id && current == generation));
        let mut sends = Vec::new();
        for (agent, generation, bridge) in runtimes {
            sends.extend(self.send_claude_job_waits(agent, generation, bridge).await);
        }
        answered(sends).await;
    }

    /// One Agent's list, sent before its `job_submit` or `job_run_submit`
    /// answers and before a ready runtime's first prompt; nothing for an
    /// Agent with no Claude runtime.
    pub(crate) async fn sync_claude_job_waits_of(self: &Arc<Self>, agent: &str) {
        let runtime = self.claudes.lock().unwrap().get(agent).map(|c| (c.generation, c.bridge.clone()));
        let Some((generation, bridge)) = runtime else { return };
        answered(self.send_claude_job_waits(agent.to_owned(), generation, bridge).await.into_iter().collect()).await;
    }

    /// Reads one runtime's list and sends it when it is not what that runtime
    /// was last sent; the send, which records how its bridge answered.
    async fn send_claude_job_waits(self: &Arc<Self>, agent: String, generation: u64, bridge: Arc<Bridge>) -> Option<JoinHandle<()>> {
        let reading = self.claude_job_waits.reading.lock().await;
        let read = agent.clone();
        let jobs = match self.stored(move |store| store.job_waits(&read)).await {
            Ok(jobs) => jobs,
            Err(error) => {
                eprintln!("Claude Job waits of {agent}: {error:#}");
                return None;
            }
        };
        let list = Sent::Jobs(jobs.to_string());
        {
            let mut sent = self.claude_job_waits.sent.lock().unwrap();
            if sent.get(&agent).is_some_and(|(g, s)| *g == generation && (*s == list || *s == Sent::Unsupported)) {
                return None;
            }
            sent.insert(agent.clone(), (generation, list.clone()));
        }
        let version = self.claude_job_waits.version.fetch_add(1, Ordering::Relaxed) + 1;
        drop(reading);
        let command = json!({"op":"job_waits","coreRun":self.claude_job_waits.run,"version":version,"jobs":jobs});
        let ws = Arc::downgrade(self);
        Some(tokio::spawn(async move {
            let answer = bridge.request(command).await;
            let (Err(error), Some(ws)) = (answer, ws.upgrade()) else { return };
            let mut sent = ws.claude_job_waits.sent.lock().unwrap();
            // Only for what this request sent: a newer list is its own.
            if sent.get(&agent).is_some_and(|(g, s)| *g == generation && *s == list) {
                if unsupported(&error) {
                    sent.insert(agent, (generation, Sent::Unsupported));
                } else {
                    // Not taken (a runtime still starting or held for an
                    // update, an answer lost): sent again in a later round.
                    sent.remove(&agent);
                    ws.claude_job_waits.mark();
                }
            }
        }))
    }
}

/// Waits at most ANSWER_WAIT for these sends; each goes on by itself after.
async fn answered(sends: Vec<JoinHandle<()>>) {
    let _ = tokio::time::timeout(ANSWER_WAIT, async {
        for send in sends {
            let _ = send.await;
        }
    })
    .await;
}

#[cfg(test)]
#[path = "claude_job_waits_tests.rs"]
mod tests;
