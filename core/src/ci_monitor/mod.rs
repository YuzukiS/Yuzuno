//! Explicit, bounded GitHub Actions monitoring. This is a remote Jobs source,
//! never an executor, local resource reservation, or task-completion mechanism.
mod admission;
pub(crate) mod archive;
mod client;
mod live;
pub(crate) mod lifecycle;
mod head;
pub(crate) mod store;
#[cfg(test)]
mod tests;
use crate::{server::ApiError, workspace::Workspace};
use anyhow::{Context, Result, bail, ensure};
use axum::{
    Json, Router,
    extract::{Path, Query, State as AppState},
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    sync::{Arc, OnceLock},
    time::Duration,
};
use tokio::sync::{Mutex, Notify};

/// Unfinished runs are checked every 30 seconds and finished ones every five
/// minutes. This is the product's choice, not a GitHub rule: GitHub's
/// x-poll-interval, Retry-After and rate-limit reset still come first.
pub(super) const ACTIVE_SECONDS: i64 = 30;
/// What a CI mail is not, as its last sentence.
pub(crate) const NOT_A_VERDICT: &str = "Not a merge, review approval or task completion.";
pub(super) const DONE_SECONDS: i64 = 300;
/// How long one subscription monitors: seven days from its request, which a
/// new request renews (the product's choice).
pub(super) const MONITOR_SECONDS: i64 = 7 * 86400;
/// A scheduled check reuses run reads younger than this, which watches of one
/// PR share. It stays below ACTIVE_SECONDS, so a due watch reads anew.
const SHARED_SECONDS: i64 = 25;
/// A manual refresh reuses a check finished this recently, or after it was
/// asked for, so repeated clicks and other windows do not ask GitHub again.
const RECENT_SECONDS: i64 = 10;
/// One manual refresh checks at most this many watches, one at a time.
const REFRESH_WATCHES: usize = 5;

/// The monitor's GitHub read for other Core checks (the merge queue): the
/// same ETag cache and the same shared cooldown, revalidated on every call,
/// GitHub's X-Poll-Interval included (the monitor's own polling keeps it).
pub(crate) async fn shared_read(ws: &Arc<Workspace>, endpoint: String) -> Result<Value> {
    Ok(client::revalidate(ws, endpoint).await?["value"].clone())
}
/// Page `page` of a shared read, and the next page's endpoint when GitHub
/// names one (same endpoint and filters only).
pub(crate) async fn shared_page(ws: &Arc<Workspace>, endpoint: String, page: u64) -> Result<(Value, Option<String>)> {
    let cached = client::revalidate(ws, endpoint.clone()).await?;
    let next = client::next_page(cached["link"].as_str().unwrap_or(""), &endpoint, page)?;
    Ok((cached["value"].clone(), next))
}
/// When shared GitHub reads may start again, in epoch seconds.
pub(crate) fn read_cooldown(store: &crate::store::Store) -> Result<i64> {
    store.ci_cooldown_until()
}

#[derive(Default)]
pub(crate) struct State {
    started: OnceLock<()>,
    gate: Mutex<()>,
    wake: Arc<Notify>,
    // Short, bounded reuse of failed one-off reads, including auth/network
    // failures which have no successful body in the shared ETag cache.
    run_failures: Mutex<std::collections::HashMap<String, (i64, String)>>,
    /// The history sweep (R-39): the cursor of its next pass (0: none under
    /// way) and when the next sweep may start.
    archive: Mutex<(i64, i64)>,
}
/// One observation of a watch. `checked` is when GitHub answered the oldest
/// run read behind it (a 304 counts as an answer); `wait` is when GitHub's
/// own poll interval allows the next read.
pub(crate) struct Observed {
    pub(crate) runs: Vec<Value>,
    pub(crate) head: Option<String>,
    pub(crate) pr: Option<Value>,
    pub(crate) truncated: bool,
    pub(crate) checked: i64,
    pub(crate) wait: i64,
    /// Runs GitHub listed for a commit watch that are not its target (another
    /// branch, event or repository): left out, only counted.
    pub(crate) excluded: u64,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Subscribe {
    request_id: String,
    task_id: String,
    agent_id: Option<String>,
    url: String,
    /// A full SHA, or for a PR or run its first 7 or more hexadecimal
    /// characters, or left out (empty) for a commit URL: resolved to the
    /// full SHA Core read before anything is stored (YN-69 S5).
    #[serde(default)]
    expected_sha: String,
    /// A commit URL's target: GitHub's exact head branch and event. Required
    /// for a commit URL, refused for a PR or run URL. Absent fields keep old
    /// receipts byte-identical for requestId replay.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    event: Option<String>,
    /// Mail per run (each_run, the default) or per head (head_settled,
    /// YN-248 ⑤, head.rs). Absent keeps old receipts byte-identical, and a
    /// renewal without it keeps the subscription's choice.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    notify: Option<String>,
    /// The prefix the request named its PR's or run's head by, once Core has
    /// resolved it to the full head: a lost-reply retry is compared with the
    /// request as sent (see store::as_sent). Never read from a request.
    #[serde(skip)]
    sent_sha: Option<String>,
}
impl Subscribe {
    /// Watch the full head Core read, keeping the prefix the caller sent.
    fn resolve(&mut self, head: String) {
        if self.expected_sha != head {
            self.sent_sha = Some(std::mem::replace(&mut self.expected_sha, head));
        }
    }
}
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct List {
    agent_id: Option<String>,
    task_id: Option<String>,
    before: Option<i64>,
    /// "active" (the default) or "all": which subscriptions the first page
    /// lists (YN-193). The GUI's page asks for all.
    #[serde(default)]
    subscriptions: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Reference {
    run_key: String,
    #[serde(default = "first")]
    page: u64,
}
fn first() -> u64 {
    1
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Stop {
    subscription_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Refresh {
    agent_id: Option<String>,
    task_id: Option<String>,
    run_key: Option<String>,
    /// The run's jobs pages on screen, read again from the first.
    #[serde(default = "first")]
    pages: u64,
}

pub(crate) fn router() -> Router<Arc<Workspace>> {
    Router::new()
        .route("/api/ci", get(list).post(subscribe))
        .route("/api/ci/live", get(live_counts))
        .route("/api/ci/refresh", post(refresh_now))
        .route("/api/ci/{id}", get(report))
        .route("/api/ci/subscriptions/{id}/stop", post(stop))
}
async fn live_counts(
    AppState(ws): AppState<Arc<Workspace>>,
) -> Result<Json<Value>, ApiError> {
    // Read local monitoring facts only; this endpoint never starts a monitor
    // or asks GitHub to refresh. The existing monitor publishes Jobs changes.
    Ok(Json(ws.stored(|s| s.live_ci_counts()).await?))
}
async fn refresh_now(
    AppState(ws): AppState<Arc<Workspace>>,
    Json(input): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(call(ws, None, "ci_refresh".into(), input).await?))
}
async fn list(
    AppState(ws): AppState<Arc<Workspace>>,
    Query(q): Query<List>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        call(
            ws,
            None,
            "ci_list".into(),
            json!({"agentId":q.agent_id,"taskId":q.task_id,"before":q.before,"subscriptions":q.subscriptions.as_deref().unwrap_or("all")}),
        )
        .await?,
    ))
}
async fn subscribe(
    AppState(ws): AppState<Arc<Workspace>>,
    Json(input): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(call(ws, None, "ci_subscribe".into(), input).await?))
}
#[derive(Deserialize)]
struct Page {
    #[serde(default = "first")]
    page: u64,
}
async fn report(
    AppState(ws): AppState<Arc<Workspace>>,
    Path(id): Path<String>,
    Query(p): Query<Page>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        call(
            ws,
            None,
            "ci_get".into(),
            json!({"runKey":id,"page":p.page}),
        )
        .await?,
    ))
}
async fn stop(
    AppState(ws): AppState<Arc<Workspace>>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        call(
            ws,
            None,
            "ci_unsubscribe".into(),
            json!({"subscriptionId":id}),
        )
        .await?,
    ))
}

pub async fn call(
    ws: Arc<Workspace>,
    actor: Option<String>,
    operation: String,
    input: Value,
) -> Result<Value> {
    let identity = actor.clone();
    ws.stored(move |s| s.collaboration_call(identity.as_deref(), "projects_list", json!({})))
        .await?;
    let _admission = if operation == "ci_subscribe" {
        ws.admission.enter_work()?
    } else {
        ws.admission.enter_completion()?
    };
    ws.start_ci_monitor();
    match operation.as_str() {
        "ci_list" => {
            let q: List = serde_json::from_value(input)?;
            let all = match q.subscriptions.as_deref() {
                None | Some("active") => false,
                Some("all") => true,
                Some(_) => bail!("subscriptions must be active or all"),
            };
            ws.stored(move |s| s.ci_list_scoped(q.agent_id.as_deref(), q.task_id.as_deref(), q.before, all))
                .await
        }
        "ci_unsubscribe" => {
            let q: Stop = serde_json::from_value(input)?;
            let v = ws
                .stored(move |s| s.ci_unsubscribe(actor.as_deref(), &q.subscription_id))
                .await?;
            changed(&ws);
            Ok(v)
        }
        "ci_subscribe" => {
            let mut q: Subscribe = serde_json::from_value(input)?;
            ensure!(
                !q.request_id.trim().is_empty() && q.request_id.len() <= 128,
                "requestId must contain 1–128 bytes"
            );
            q.expected_sha = q.expected_sha.to_ascii_lowercase();
            q.url = q.url.trim().to_owned();
            let commit = client::commit(&q.url)?;
            // A commit URL names its commit; a PR's or a run's is a full SHA
            // or its first 7 or more hexadecimal characters, which Core
            // matches against the head it reads below (YN-69 S5).
            if !(commit.is_some() && q.expected_sha.is_empty()) {
                ensure!(
                    (7..=40).contains(&q.expected_sha.len()) && q.expected_sha.bytes().all(|b| b.is_ascii_hexdigit()),
                    "{}",
                    expected_problem(&q.expected_sha)
                );
            }
            let (repo_name, kind, number) = match commit {
                Some((repo, sha)) => {
                    ensure!(
                        sha.starts_with(&q.expected_sha),
                        "expectedSha must be the commit the URL names"
                    );
                    q.expected_sha = sha;
                    let branch = q.branch.as_deref().context(
                        "A commit watch needs branch: GitHub's exact head branch of the runs to watch, such as main",
                    )?;
                    ensure!(
                        client::branch(branch),
                        "branch must be an exact branch name of letters, digits, '.', '_', '-' and '/'"
                    );
                    let event = q.event.as_deref().context(
                        "A commit watch needs event: GitHub's exact event of the runs to watch, such as push",
                    )?;
                    ensure!(
                        client::event(event),
                        "event must be an exact GitHub event name, such as push"
                    );
                    (repo, "commit", 0)
                }
                None => {
                    ensure!(
                        q.branch.is_none() && q.event.is_none(),
                        "branch and event apply only to a commit URL"
                    );
                    client::target(&q.url)?
                }
            };
            let prior = q.clone();
            let author = actor.clone();
            if let Some(v) = ws
                .stored(move |s| s.ci_previous(author.as_deref(), &prior))
                .await?
            {
                return Ok(v);
            }
            let _gate = tokio::time::timeout(Duration::from_secs(2), ws.ci.gate.lock())
                .await
                .context("busy: CI reads are busy; retry shortly")?;
            let _slot = tokio::time::timeout(Duration::from_secs(2), ws.github.slots.acquire())
                .await
                .context("busy: GitHub reads are busy; retry shortly")??;
            let operation = async {
                let mut q = q;
                let repo = client::read(&ws, format!("repos/{repo_name}"), 300).await?;
                let id = repo["value"]["id"]
                    .as_i64()
                    .filter(|v| *v > 0)
                    .context("Missing repository identity")?;
                let name = crate::github::client::parse(
                    repo["value"]["full_name"]
                        .as_str()
                        .context("Missing repository name")?,
                    false,
                )?
                .repo;
                let endpoint = match kind {
                    "pull" => format!("repos/{name}/pulls/{number}"),
                    // The commit object only (not its files), to confirm it is
                    // in this repository; it may have no run yet.
                    "commit" => format!("repos/{name}/git/commits/{}", q.expected_sha),
                    _ => format!("repos/{name}/actions/runs/{number}"),
                };
                // A new subscription is explicit about its expected commit. A stale
                // PR cache may not silently subscribe to a newer/older head.
                let raw = client::read(&ws, endpoint, 0).await?;
                if kind == "pull" {
                    ensure!(
                        raw["value"]["number"].as_u64() == Some(number)
                            && raw["value"]["base"]["repo"]["id"].as_i64() == Some(id),
                        "PR identity changed"
                    );
                    let head = raw["value"]["head"]["sha"].as_str().unwrap_or_default().to_ascii_lowercase();
                    ensure!(
                        client::sha(&head) && head.starts_with(&q.expected_sha),
                        "PR head changed: the PR head is {head}, not {}; choose its actual commit before subscribing",
                        q.expected_sha
                    );
                    q.resolve(head);
                } else if kind == "commit" {
                    ensure!(
                        raw["value"]["sha"] == q.expected_sha,
                        "The commit is not in this repository"
                    );
                } else {
                    let r = client::run(&raw["value"], id, &name)?;
                    let head = r["headSha"].as_str().unwrap_or_default().to_ascii_lowercase();
                    ensure!(
                        r["runId"] == number.to_string() && client::sha(&head) && head.starts_with(&q.expected_sha),
                        "Run does not match the expected commit"
                    );
                    q.resolve(head);
                }
                ws.stored(move |s| {
                    s.ci_subscribe(
                        actor.as_deref(),
                        q,
                        crate::github::client::Repository {
                            id,
                            full_name: name,
                        },
                        kind,
                        number,
                    )
                })
                .await
            };
            let value = tokio::time::timeout(Duration::from_secs(30), operation)
                .await
                .context("timeout: CI subscription lookup timed out")??;
            changed(&ws);
            ws.ci.wake.notify_one();
            Ok(value)
        }
        "ci_get" => {
            let q: Reference = serde_json::from_value(input)?;
            ensure!(
                (1..=10).contains(&q.page),
                "Jobs page must be 1–10 (100 jobs each); use the native run link for larger workflows"
            );
            let key = q.run_key;
            let run = ws.stored(move |s| s.ci_run(&key)).await?;
            let mut response = json!({"run":run,"details":null,"error":null});
            let result = async {
                let _gate = tokio::time::timeout(Duration::from_secs(2), ws.ci.gate.lock())
                    .await
                    .context("busy: CI reads are busy; retry shortly")?;
                let _slot = tokio::time::timeout(Duration::from_secs(2), ws.github.slots.acquire())
                    .await
                    .context("busy: GitHub reads are busy; retry shortly")??;
                Ok::<_, anyhow::Error>(details(&ws, &run, q.page, SHARED_SECONDS).await?.0)
            }
            .await;
            match result {
                Ok(details) => response["details"] = details,
                Err(e) => response["error"] = json!(e.to_string()),
            }
            Ok(response)
        }
        "ci_refresh" => {
            let q: Refresh = serde_json::from_value(input)?;
            ensure!(
                (1..=10).contains(&q.pages),
                "Jobs pages must be 1–10 (100 jobs each); use the native run link for larger workflows"
            );
            refresh(&ws, q).await
        }
        _ => bail!("Unknown CI operation"),
    }
}
fn stamp(epoch: i64) -> String {
    chrono::DateTime::from_timestamp(epoch, 0)
        .unwrap_or_default()
        .to_rfc3339()
}
/// The jobs a failed attempt failed in, from its first jobs page, each with
/// its first step that did not succeed (YN-196). `key` is the job's name
/// without a trailing parenthesis, so the shards of one matrix job, such as
/// "Web UI (… 1/2)" and "(… 2/2)", compare as one; `job` keeps the full name.
fn failed_steps(jobs: &Value) -> Vec<Value> {
    let mut found = Vec::new();
    for job in jobs["jobs"].as_array().into_iter().flatten() {
        if !matches!(job["conclusion"].as_str(), Some("failure" | "timed_out")) {
            continue;
        }
        let name = job["name"].as_str().unwrap_or("");
        let key = match name.rfind(" (") {
            Some(at) if name.ends_with(')') => &name[..at],
            _ => name,
        };
        let step = job["steps"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|s| matches!(s["conclusion"].as_str(), Some("failure" | "timed_out" | "cancelled")))
            .and_then(|s| s["name"].as_str())
            .unwrap_or("");
        found.push(json!({"job":name,"key":key,"step":step}));
        if found.len() == 20 {
            break;
        }
    }
    found
}
/// Records where each newly failed attempt failed, so that its mail can name
/// other recent attempts that failed at the same job and step (YN-196). It
/// asks GitHub for the attempt's first jobs page (`fresh_jobs`) for at most
/// FAILURE_READS attempts per observation, and records it only once every
/// job on it has finished. A failed read (a cooldown, a rate limit, a network
/// error) or a page with an unfinished job records nothing, so a later
/// observation reads it again; the mail of that observation has no note, and
/// the observation itself never fails.
async fn record_failures(ws: &Arc<Workspace>, runs: &[Value]) {
    let mut reads = 0;
    for run in runs {
        if run["status"] != "failed" || run["rawStatus"] != "completed" || reads == FAILURE_READS {
            continue;
        }
        let key = run["id"].as_str().unwrap_or_default().to_owned();
        if !matches!(ws.stored(move |s| s.ci_failures_known(&key)).await, Ok(false)) {
            continue;
        }
        reads += 1;
        let Ok(jobs) = fresh_jobs(ws, run).await else {
            continue;
        };
        let Some(failed) = terminal_failures(&jobs) else {
            continue;
        };
        let run = run.clone();
        let _ = ws.stored(move |s| s.ci_record_failures(&run, &failed)).await;
    }
}
/// Newly failed attempts whose first jobs page one observation asks for (one
/// request each, a page of up to 100 jobs): a head runs a few workflows, and
/// each request goes through the shared cache's ETag and cooldowns.
const FAILURE_READS: usize = 5;
/// An attempt's first jobs page as GitHub has it now. Always asked again (an
/// unchanged page costs a 304), because a page cached while the attempt still
/// ran stays valid for a while and its jobs had not failed yet; this runs
/// before the observation that saw the failure clears that cache.
async fn fresh_jobs(ws: &Arc<Workspace>, run: &Value) -> Result<Value> {
    let endpoint = format!(
        "repos/{}/actions/runs/{}/attempts/{}/jobs?per_page=100&page=1",
        run["repository"].as_str().context("Missing repository")?,
        run["runId"].as_str().context("Missing run ID")?,
        run["attempt"].as_str().context("Missing attempt")?
    );
    let read = client::revalidate(ws, endpoint.clone()).await?;
    let next = client::next_page(read["link"].as_str().unwrap_or(""), &endpoint, 1)?.is_some();
    client::jobs(&read["value"], run, 1, next)
}
/// The failed jobs of a page whose every job has finished, or None while one
/// has not: such a page cannot yet say where the attempt failed.
fn terminal_failures(jobs: &Value) -> Option<Vec<Value>> {
    let all = jobs["jobs"].as_array()?;
    all.iter()
        .all(|job| job["rawStatus"] == "completed")
        .then(|| failed_steps(jobs))
}
/// One bounded jobs/steps page of a run, and the cached read behind it.
async fn details(ws: &Arc<Workspace>, run: &Value, page: u64, ttl: i64) -> Result<(Value, Value)> {
    let endpoint = format!(
        "repos/{}/actions/runs/{}/attempts/{}/jobs?per_page=100&page={}",
        run["repository"].as_str().unwrap(),
        run["runId"].as_str().unwrap(),
        run["attempt"].as_str().unwrap(),
        page
    );
    let cached = client::read(ws, endpoint.clone(), ttl).await?;
    let next = client::next_page(cached["link"].as_str().unwrap_or(""), &endpoint, page)?.is_some();
    let mut jobs = client::jobs(&cached["value"], run, page, next)?;
    jobs["observedAt"] = json!(stamp(cached["fetchedAt"].as_i64().unwrap_or(0)));
    jobs["pageLimitReached"] = json!(next && page == 10);
    Ok((jobs, cached))
}

/// Asks GitHub now about the watches behind one run or one view, and about
/// that run's jobs pages on screen. It skips Yuzuno's own cache period but
/// never GitHub's poll interval, Retry-After, rate-limit reset or the shared
/// cooldown. Requests are serial under the CI gate, and whatever GitHub
/// answered since this was asked (or just before) is reused, so a second
/// window or click waiting here gets the first one's answer.
///
/// A known run without an active watch gets one exact-attempt read instead.
/// It never subscribes, renews or resumes a watch, or changes remote CI.
/// A failure leaves the last observation and the schedule as they were.
async fn refresh(ws: &Arc<Workspace>, q: Refresh) -> Result<Value> {
    let asked = chrono::Utc::now().timestamp();
    let Refresh {
        agent_id: agent,
        task_id: task,
        run_key,
        pages: wanted,
    } = q;
    let _gate = tokio::time::timeout(Duration::from_secs(30), ws.ci.gate.lock())
        .await
        .context("busy: CI reads are busy; retry shortly")?;
    let key = run_key.clone();
    let targets = ws
        .stored(move |s| {
            s.ci_refresh_targets(
                agent.as_deref(),
                task.as_deref(),
                key.as_deref(),
                REFRESH_WATCHES,
            )
        })
        .await?;
    let watches = targets["watches"].as_array().cloned().unwrap_or_default();
    let mut response = json!({"status":"nothing","checkedAt":null,"retryAt":null,"error":null,"watches":[],"paused":targets["paused"],"more":targets["more"],"runWatched":targets["runWatched"],"run":null,"details":null});
    if watches.is_empty() && run_key.is_none() {
        return Ok(response);
    }
    let ttl = move || chrono::Utc::now().timestamp() - asked + RECENT_SECONDS;
    let mut outcomes = Vec::new();
    let (mut checked, mut wait) = (i64::MAX, 0_i64);
    let mut observed = false;
    let mut run_changed = false;
    if watches.is_empty() {
        let key = run_key.clone().unwrap();
        let recent_error = {
            let mut failed = ws.ci.run_failures.lock().await;
            failed.retain(|_, (until, _)| *until > chrono::Utc::now().timestamp());
            failed.get(&key).map(|(_, error)| error.clone())
        };
        let seen = if let Some(error) = recent_error {
            Err(anyhow::anyhow!(error))
        } else {
            tokio::time::timeout(Duration::from_secs(30), async {
                let _slot = ws.github.slots.acquire().await?;
                refresh_unwatched_run(ws, &key, ttl()).await
            })
            .await
            .map_err(|_| anyhow::anyhow!("timeout: GitHub did not answer in time"))
            .and_then(|r| r)
        };
        if let Err(error) = &seen {
            let mut failed = ws.ci.run_failures.lock().await;
            if !failed.contains_key(&key) {
                if failed.len() >= 256 {
                    if let Some(oldest) = failed
                        .iter()
                        .min_by_key(|(_, (until, _))| until)
                        .map(|(k, _)| k.clone())
                    {
                        failed.remove(&oldest);
                    }
                }
                failed.insert(
                    key.clone(),
                    (
                        chrono::Utc::now().timestamp() + RECENT_SECONDS,
                        error.to_string(),
                    ),
                );
            }
        }
        outcomes.push(match seen {
            Ok((at, until, changed)) => {
                observed = true;
                run_changed = changed;
                checked = at;
                wait = until;
                json!({"watchId":null,"runKey":key,"status":verdict(at, asked),"checkedAt":stamp(at),"error":null})
            }
            Err(e) => json!({"watchId":null,"runKey":key,"status":"error","checkedAt":null,"error":e.to_string()}),
        });
    }
    for w in &watches {
        let id = w["id"].as_str().unwrap().to_owned();
        let seen = tokio::time::timeout(Duration::from_secs(30), async {
            let _slot = ws.github.slots.acquire().await?;
            observe(ws, w, ttl()).await
        })
        .await
        .map_err(|_| anyhow::anyhow!("timeout: GitHub did not answer in time"))
        .and_then(|r| r);
        let seen = match seen {
            Ok(seen) => {
                let (at, until) = (seen.checked, seen.wait);
                let update = id.clone();
                ws.stored(move |s| s.ci_observe(&update, Ok(seen)))
                    .await
                    .map(|_| (at, until))
            }
            Err(e) => Err(e),
        };
        outcomes.push(match seen {
            Ok((at, until)) => {
                observed = true;
                checked = checked.min(at);
                wait = wait.max(until);
                json!({"watchId":id,"status":verdict(at, asked),"checkedAt":stamp(at),"error":null})
            }
            Err(e) => json!({"watchId":id,"status":"error","checkedAt":null,"error":e.to_string()}),
        });
    }
    // Jobs/steps never stand in for the run's own authoritative status.
    let run_ok = (watches.is_empty() && observed)
        || outcomes
            .iter()
            .zip(&watches)
            .any(|(o, w)| w["linked"] == true && o["status"] != "error");
    if let Some(key) = run_key.filter(|_| run_ok) {
        let run = ws.stored(move |s| s.ci_run(&key)).await?;
        let pages = async {
            let mut pages = Vec::new();
            for page in 1..=wanted {
                let _slot = ws.github.slots.acquire().await?;
                // A changed run needs fresh steps; GitHub's own interval still
                // wins, including when a previous ci_get read them recently.
                let (jobs, cached) =
                    details(ws, &run, page, if run_changed { 0 } else { ttl() }).await?;
                let at = cached["fetchedAt"].as_i64().unwrap_or(0);
                let more = jobs["hasMore"] == true;
                pages.push((jobs, at, at + cached["pollSeconds"].as_i64().unwrap_or(0)));
                if !more {
                    break;
                }
            }
            Ok::<_, anyhow::Error>(pages)
        };
        match tokio::time::timeout(Duration::from_secs(30), pages)
            .await
            .map_err(|_| anyhow::anyhow!("timeout: GitHub did not answer in time"))
            .and_then(|r| r)
        {
            Ok(pages) => {
                // Steps answered earlier, under GitHub's poll interval, say so.
                let oldest = pages.iter().map(|p| p.1).min().unwrap_or(asked);
                for (_, at, until) in &pages {
                    checked = checked.min(*at);
                    wait = wait.max(*until);
                }
                outcomes.push(json!({"watchId":null,"status":verdict(oldest, asked),"checkedAt":stamp(oldest),"error":null}));
                response["details"] = json!(pages.into_iter().map(|p| p.0).collect::<Vec<_>>());
            }
            Err(e) => outcomes.push(json!({"watchId":null,"status":"error","checkedAt":null,"error":format!("Jobs and steps: {e}")})),
        }
        response["run"] = run;
    }
    if observed {
        changed(ws);
    }
    // The worst outcome speaks for the whole check.
    let rank = |s: &str| {
        ["checked", "recent", "github_interval", "cooldown", "error"]
            .iter()
            .position(|v| *v == s)
            .unwrap_or(4)
    };
    let cooldown = ws.stored(|s| s.ci_cooldown_until()).await?;
    let now = chrono::Utc::now().timestamp();
    for o in outcomes
        .iter_mut()
        .filter(|o| o["status"] == "error" && cooldown > now)
    {
        o["status"] = json!("cooldown");
    }
    let worst = outcomes
        .iter()
        .map(|o| o["status"].as_str().unwrap_or("error"))
        .max_by_key(|s| rank(s))
        .unwrap_or("checked")
        .to_owned();
    response["status"] = json!(worst);
    response["error"] = outcomes
        .iter()
        .find_map(|o| o["error"].as_str().map(str::to_owned))
        .map_or(Value::Null, Value::from);
    response["checkedAt"] = if checked == i64::MAX {
        Value::Null
    } else {
        json!(stamp(checked))
    };
    response["retryAt"] = match worst.as_str() {
        "cooldown" => json!(stamp(cooldown)),
        "github_interval" if wait > now => json!(stamp(wait)),
        _ => Value::Null,
    };
    response["watches"] = json!(outcomes);
    Ok(response)
}

/// Read only this recorded attempt, never the latest attempt or a PR's new
/// head. The write changes only existing run facts, not watches or interests.
async fn refresh_unwatched_run(
    ws: &Arc<Workspace>,
    key: &str,
    ttl: i64,
) -> Result<(i64, i64, bool)> {
    let key = key.to_owned();
    let old = ws.stored(move |s| s.ci_run(&key)).await?;
    let repo = old["repositoryId"]
        .as_i64()
        .context("Missing repository ID")?;
    let repository = client::read(ws, format!("repositories/{repo}"), 300).await?;
    ensure!(
        repository["value"]["id"].as_i64() == Some(repo),
        "Repository identity changed"
    );
    let name = crate::github::client::parse(
        repository["value"]["full_name"]
            .as_str()
            .context("Missing repository name")?,
        false,
    )?
    .repo;
    let raw = client::read(
        ws,
        format!(
            "repos/{name}/actions/runs/{}/attempts/{}",
            old["runId"].as_str().context("Missing run ID")?,
            old["attempt"].as_str().context("Missing attempt")?
        ),
        ttl,
    )
    .await?;
    let at = raw["fetchedAt"].as_i64().unwrap_or(0);
    let until = at.saturating_add(raw["pollSeconds"].as_i64().unwrap_or(0));
    let run = run_read(&raw, repo, &name, at)?;
    ensure!(
        run["id"] == old["id"] && run["headSha"] == old["headSha"],
        "Historical attempt identity or commit changed"
    );
    let changed = ws.stored(move |s| s.ci_refresh_run(run)).await?;
    Ok((at, until, changed))
}
/// How fresh a check is, against when it was asked for.
fn verdict(checked: i64, asked: i64) -> &'static str {
    if checked >= asked {
        "checked"
    } else if checked >= asked - RECENT_SECONDS {
        "recent"
    } else {
        // Only GitHub's poll interval keeps an older answer past the ttl.
        "github_interval"
    }
}
fn changed(ws: &Workspace) {
    ws.delivery.wake.notify_one();
    ws.changes
        .publish(&json!({"type":"workspace.changed","scope":"jobs"}));
    ws.collaboration_wakeup.notify_one();
    // A release may wait for a delivery flow this observation ended (T-36).
    ws.wake_archive_passes();
}
impl Workspace {
    pub(crate) fn start_ci_monitor(self: &Arc<Self>) {
        if self.ci.started.set(()).is_err() {
            return;
        }
        let weak = Arc::downgrade(self);
        crate::runtime_diag::spawn("svc ci-monitor", async move {
            loop {
                let Some(ws) = weak.upgrade() else { break };
                let pause = match tick(&ws).await {
                    // More may be due: take the next watch after a short
                    // pause, still one at a time.
                    Ok(true) => Duration::from_secs(1),
                    Ok(false) => match ws.stored(|s| s.ci_next_due()).await {
                        Ok(due) => idle(due, chrono::Utc::now().timestamp()),
                        Err(_) => Duration::from_secs(10),
                    },
                    Err(e) => {
                        eprintln!("CI monitoring: {e:#}");
                        Duration::from_secs(10)
                    }
                };
                let wake = ws.ci.wake.clone();
                drop(ws);
                tokio::select! {_=tokio::time::sleep(pause)=>{},_=wake.notified()=>{}}
            }
        });
    }
}
/// Sleeps until the next watch is due, so it is not left waiting for a
/// fixed ten-second beat; at most ten seconds, as before.
fn idle(due: Option<i64>, now: i64) -> Duration {
    Duration::from_secs(due.map_or(10, |due| (due - now).clamp(1, 10)) as u64)
}
/// Observes the most overdue watch, if any. Returns whether there was work.
async fn tick(ws: &Arc<Workspace>) -> Result<bool> {
    let Ok(_admission) = ws.admission.enter_completion() else {
        return Ok(false);
    };
    let _gate = ws.ci.gate.lock().await;
    let flushed = ws.stored(|s| s.ci_flush_notifications()).await?;
    if flushed {
        changed(ws);
    }
    let sweeping = sweep_history(ws).await;
    let Some(w) = ws.stored(|s| s.ci_due()).await? else {
        return Ok(flushed || sweeping);
    };
    let result = tokio::time::timeout(Duration::from_secs(60), async {
        let _slot = ws.github.slots.acquire().await?;
        observe(ws, &w, SHARED_SECONDS).await
    })
    .await
    .map_err(|_| anyhow::anyhow!("timeout: CI observation timed out"))
    .and_then(|r| r)
    .map_err(|e| e.to_string());
    let id = w["id"].as_str().unwrap().to_owned();
    let update_id = id.clone();
    let read = result.is_ok();
    let seen = match ws.stored(move |s| s.ci_observe(&update_id, result)).await {
        Ok(seen) => seen,
        Err(e) => {
            ws.stored(move |s| s.ci_observe(&id, Err(e.to_string())))
                .await?;
            true
        }
    };
    // Only an observation that changed something is announced (YN-198):
    // each announcement has every client read Jobs, reviews and CI again.
    if seen {
        changed(ws);
        // GitHub showed a PR's runs or head changed: its task's request card reads that head's checks from the PR
        // (YN-274). A failed observation asks nothing more of GitHub.
        if let (true, true, Some(repo), Some(number)) = (read, w["kind"] == "pull", w["repositoryId"].as_i64(), w["number"].as_u64()) {
            crate::github::pull_changed(ws, repo, number).await;
        }
    }
    Ok(true)
}
/// One pass of the history sweep, when one is under way or due (R-39).
/// Answers whether the sweep has more to look at. A failed pass ends the
/// sweep, which starts again at the next one.
async fn sweep_history(ws: &Arc<Workspace>) -> bool {
    let now = chrono::Utc::now().timestamp();
    let mut sweep = ws.ci.archive.lock().await;
    let (after, due) = *sweep;
    if after == 0 && now < due {
        return false;
    }
    match ws.stored(move |s| s.ci_archive_pass(after, now)).await {
        Ok(pass) => {
            *sweep = match pass.next {
                Some(next) => (next, due),
                None => (0, now + archive::SWEEP_SECONDS),
            };
            pass.next.is_some()
        }
        Err(e) => {
            eprintln!("CI history archive: {e:#}");
            *sweep = (0, now + archive::SWEEP_SECONDS);
            false
        }
    }
}
/// Notes each run read: the oldest GitHub answer and GitHub's poll interval.
#[derive(Default)]
struct Reads {
    checked: Option<i64>,
    wait: i64,
}
impl Reads {
    fn note(&mut self, read: &Value) -> i64 {
        let at = read["fetchedAt"].as_i64().unwrap_or(0);
        self.checked = Some(self.checked.map_or(at, |c| c.min(at)));
        self.wait = self
            .wait
            .max(at.saturating_add(read["pollSeconds"].as_i64().unwrap_or(0)));
        at
    }
}
/// A run as GitHub last answered for it, not as of this observation.
fn run_read(raw: &Value, repo: i64, name: &str, at: i64) -> Result<Value> {
    let mut run = client::run(&raw["value"], repo, name)?;
    run["observedAt"] = json!(stamp(at));
    Ok(run)
}
/// `ttl`: run reads younger than this many seconds are reused.
async fn observe(ws: &Arc<Workspace>, w: &Value, ttl: i64) -> Result<Observed> {
    let mut reads = Reads::default();
    let repo_id = w["repositoryId"]
        .as_i64()
        .context("Missing repository ID")?;
    let repository = client::read(ws, format!("repositories/{repo_id}"), 300).await?;
    ensure!(
        repository["value"]["id"].as_i64() == Some(repo_id),
        "Repository identity changed"
    );
    let name = crate::github::client::parse(
        repository["value"]["full_name"]
            .as_str()
            .context("Missing repository name")?,
        false,
    )?
    .repo;
    let number = w["number"].as_u64().unwrap();
    let mut head = None;
    let mut current_pr = None;
    let mut result = Vec::new();
    let mut truncated = false;
    let mut excluded = 0;
    if w["kind"] == "commit" {
        // Only this commit's runs on this branch for this event, and only
        // this repository's own: GitHub filters, and each row is checked.
        let (sha, branch, event) = (
            w["expectedSha"].as_str().context("Missing watched commit")?,
            w["branch"].as_str().context("Missing watched branch")?,
            w["event"].as_str().context("Missing watched event")?,
        );
        let mut endpoint = format!(
            "repos/{name}/actions/runs?head_sha={sha}&branch={}&event={event}&per_page=100&page=1",
            branch.replace('/', "%2F")
        );
        for page in 1..=10 {
            let raw = client::read(ws, endpoint.clone(), ttl).await?;
            let at = reads.note(&raw);
            let rows = raw["value"]["workflow_runs"]
                .as_array()
                .context("Missing workflow runs")?;
            ensure!(rows.len() <= 100, "Actions runs page exceeded its bound");
            for row in rows {
                let mut run = client::run(row, repo_id, &name)?;
                if run["headSha"] != sha
                    || run["branch"] != branch
                    || run["event"] != event
                    || run["headRepositoryId"].as_i64() != Some(repo_id)
                {
                    excluded += 1;
                    continue;
                }
                run["observedAt"] = json!(stamp(at));
                result.push(run);
            }
            match client::next_page(raw["link"].as_str().unwrap_or(""), &endpoint, page)? {
                Some(next) => {
                    endpoint = next;
                    truncated = page == 10
                }
                None => break,
            }
        }
    } else if w["kind"] == "pull" {
        let pr = client::read(ws, format!("repos/{name}/pulls/{number}"), ttl).await?;
        reads.note(&pr);
        ensure!(
            pr["value"]["number"].as_u64() == Some(number)
                && pr["value"]["base"]["repo"]["id"].as_i64() == Some(repo_id),
            "PR identity changed"
        );
        head = Some(
            pr["value"]["head"]["sha"]
                .as_str()
                .filter(|v| client::sha(v))
                .context("Missing current PR SHA")?
                .to_owned(),
        );
        // GitHub's merge verdict comes with this same read (YN-193): a PR
        // with merge conflicts gets no pull_request run (lifecycle.rs).
        current_pr = Some(json!({"baseSha":pr["value"]["base"]["sha"],"baseBranch":pr["value"]["base"]["ref"],"state":pr["value"]["state"],"merged":pr["value"]["merged"],
            "mergeable":pr["value"]["mergeable"],"mergeableState":pr["value"]["mergeable_state"]}));
        let mut endpoint = format!(
            "repos/{name}/actions/runs?head_sha={}&per_page=100&page=1",
            w["expectedSha"].as_str().unwrap()
        );
        for page in 1..=10 {
            let raw = client::read(ws, endpoint.clone(), ttl).await?;
            let at = reads.note(&raw);
            let rows = raw["value"]["workflow_runs"]
                .as_array()
                .context("Missing workflow runs")?;
            ensure!(rows.len() <= 100, "Actions runs page exceeded its bound");
            for row in rows {
                let mut run = client::run(row, repo_id, &name)?;
                run["observedAt"] = json!(stamp(at));
                ensure!(
                    run["headSha"] == w["expectedSha"],
                    "GitHub run filter returned a different commit"
                );
                result.push(run);
            }
            match client::next_page(raw["link"].as_str().unwrap_or(""), &endpoint, page)? {
                Some(next) => {
                    endpoint = next;
                    truncated = page == 10
                }
                None => break,
            }
        }
    } else {
        let raw = client::read(ws, format!("repos/{name}/actions/runs/{number}"), ttl).await?;
        let at = reads.note(&raw);
        let run = run_read(&raw, repo_id, &name, at)?;
        ensure!(run["runId"] == number.to_string(), "Run identity changed");
        result.push(run);
    }
    // A rerun may have replaced a run's current attempt while Core was offline.
    // Reconcile only the bounded previously observed unfinished attempts.
    let id = w["id"].as_str().unwrap().to_owned();
    for old in ws.stored(move |s| s.ci_unfinished(&id)).await? {
        if result.iter().any(|r| r["id"] == old["id"]) {
            continue;
        }
        let raw = client::read(
            ws,
            format!(
                "repos/{name}/actions/runs/{}/attempts/{}",
                old["runId"].as_str().unwrap(),
                old["attempt"].as_str().unwrap()
            ),
            ttl,
        )
        .await?;
        let at = reads.note(&raw);
        let run = run_read(&raw, repo_id, &name, at)?;
        ensure!(
            run["id"] == old["id"],
            "Historical attempt identity changed"
        );
        result.push(run);
    }
    record_failures(ws, &result).await;
    Ok(Observed {
        runs: result,
        head,
        pr: current_pr,
        truncated,
        checked: reads
            .checked
            .unwrap_or_else(|| chrono::Utc::now().timestamp()),
        wait: reads.wait,
        excluded,
    })
}
/// ci_subscribe's expectedSha (YN-69 S5): a full SHA, a PR's or run's head
/// by its first 7 or more hexadecimal characters, or left out for a commit URL.
fn expected_schema() -> Value {
    json!({"type":"string","pattern":"^[0-9a-fA-F]{7,40}$","description":format!(
        "The commit to watch: the PR head or the run's head, as a full commit SHA or its first 7 or more hexadecimal \
        characters, which Core matches against the head it reads now and watches in full; for a commit URL optional, \
        the commit the URL names. {}", crate::commit_sha::HOW)})
}

fn expected_problem(sha: &str) -> String {
    let got = match sha.chars().count() {
        0 => "it is empty".to_owned(),
        n if sha.chars().all(|c| c.is_ascii_hexdigit()) => format!("got {n} characters"),
        n => format!("got {n} characters, not all hexadecimal"),
    };
    format!("expectedSha must be a full commit SHA, or for a PR or run its first 7 or more hexadecimal characters; {got}. {}",
        crate::commit_sha::HOW)
}

pub(crate) fn tool_definitions() -> Vec<Value> {
    let string = json!({"type":"string"});
    let task_reference = json!({"type":"string","description":crate::collaboration_store::TASK_ID});
    let make = |name: &str, description: &str, properties: Value, required: Vec<&str>| json!({"name":name,"description":description,"inputSchema":{"type":"object","properties":properties,"required":required,"additionalProperties":false}});
    vec![
        make(
            "ci_subscribe",
            "Persistently watch an explicit GitHub.com PR at expectedSha, an Actions run, or a commit's runs on one branch for one event (a commit URL with branch and event, for example a merge commit on main for push, before any run exists), for your Agent and existing task. Core shares bounded reads, monitors for up to seven days and mails each completed run/attempt once (notify each_run, the default) through normal system mailbox; you may end your Turn. With notify head_settled it mails once every run seen on the watched commit has completed, listing each with the overall status (again if a run seen later completes), once if the PR's head moves on, and once if no run appears in 10 minutes. A commit watch waits for runs to appear (state waiting_for_run), reading less often while none does; it matches only runs of that exact SHA, branch, event and repository, never a PR's run or another branch's; if no matching run was observed by its expiry, one mail says so (with any failed reads), which is not proof that none ran. PR head changes never change the watched SHA. A PR head GitHub reports as conflicting with its base, with no run on it, shows state conflicting and mails once: GitHub starts no pull_request CI for it. Same SHA reruns remain separate attempts. No workflow trigger/cancel/rerun, local CPU/RAM reservation, task completion or PR approval. Use a stable requestId for lost-reply retries; a new request explicitly renews monitoring. PR candidates close on task closure or observed PR merge; run and commit verification survive task closure until their fresh terminal results are notified (a commit watch also needs ten minutes of complete reads after the request that see nothing new, a bounded window for later workflows). Old request replay never reactivates monitoring.",
            json!({"requestId":string,"taskId":task_reference,"url":{"type":"string","description":"A GitHub.com pull request, Actions run or commit URL (https://github.com/{owner}/{repo}/commit/{sha})."},"expectedSha":expected_schema(),
                "branch":{"type":"string","description":"Commit URL only, and required there: GitHub's exact head branch of the runs to watch, for example main."},
                "event":{"type":"string","description":"Commit URL only, and required there: GitHub's exact event of the runs to watch, for example push."},
                "notify":{"type":"string","enum":[head::EACH_RUN, head::HEAD_SETTLED],"description":"each_run (default): a mail per completed run attempt. \
                    head_settled: one mail per commit once all its runs seen have completed, and one when a PR's head moves on or no run came in 10 minutes. \
                    Left out of a renewal, the subscription keeps its choice."}}),
            vec!["requestId", "taskId", "url"],
        ),
        make(
            "ci_list",
            "Read cached GitHub Actions runs and persistent subscriptions in Jobs. Without agentId or taskId it covers every Agent's subscriptions; runs come newest first, 50 per page (follow nextBefore while hasMore). Subscriptions come on the first page only (without before): the active ones, or with subscriptions \"all\" the newest 200 including ended ones with their closure reasons (archived: true once archived, a week after they ended); activeSubscriptionCount counts the active ones. Includes actual and watched SHA, last observation, errors and expiry. Reading never asks GitHub (ci_refresh does); ci_subscribe mails you when a run finishes.",
            json!({"agentId":string,"taskId":task_reference,"before":{"type":"integer"},"subscriptions":{"type":"string","enum":["active","all"],"default":"active"}}),
            vec![],
        ),
        make(
            "ci_get",
            "Read a known Actions run/attempt (including current runWatched state) and one bounded jobs/steps page (100 jobs, at most 10 pages). The run is Core's last observation, not read from GitHub here; the jobs/steps page comes from a short shared cache, and once that has expired from one conditional GitHub read (a failed read keeps the last observation). To have the run itself checked now use ci_refresh, which still waits for GitHub's poll interval and cooldowns; to be mailed when it finishes use ci_subscribe. Logs/artifacts use native GitHub links. CI success is not PR merge, review approval or task completion.",
            json!({"runKey":string,"page":{"type":"integer","minimum":1,"maximum":10,"default":1}}),
            vec!["runKey"],
        ),
        make(
            "ci_refresh",
            "Ask GitHub now about watched CI instead of waiting for Core's next check (running runs every 30 s, finished ones every 5 min). Checks the active watches behind runKey, or reads that exact known attempt once if its monitoring is stopped, expired or paused; also checks its first `pages` jobs/steps pages. Without runKey, checks active watches behind an Agent/task (at most five). Skips Yuzuno's cache period but honours GitHub's poll interval, Retry-After, rate-limit reset and the shared cooldown; concurrent and repeated requests reuse one answer. Never subscribes, renews, resumes a paused watch, reruns or cancels CI. status is checked, recent, github_interval, cooldown (see retryAt), error (last observation kept), or nothing to check.",
            json!({"agentId":string,"taskId":task_reference,"runKey":string,"pages":{"type":"integer","minimum":1,"maximum":10,"default":1}}),
            vec![],
        ),
        make(
            "ci_unsubscribe",
            "Idempotently stop all manual and delivery interests in your own CI subscription. Retains closure reasons, observed runs and historical mailbox results; other Agents/tasks sharing the watch remain independent. No remote cancellation occurs.",
            json!({"subscriptionId":string}),
            vec!["subscriptionId"],
        ),
    ]
}
