//! The executor folder reads of the delivery check (R-112 M6, YN-294;
//! collaboration_store/delivery_check.rs says what is checked and why).
//! Core reads the folder it made an executor in, on this Core's host only,
//! and only for a template that delivers no repository change, before the
//! store's write: when the executor is dispatched work, the commit there and
//! which tracked files differ from it, kept as digests of their paths; when
//! it hands in a result, how many tracked files differ from that commit now,
//! leaving out those that already did and evidence files. No path or file
//! name leaves this module, and no Git error text either.
//!
//! Bounded as Core's other Git reads (build_output.rs): no hooks, fsmonitor
//! or optional locks (so the checkout's index is never rewritten), no
//! configured filter driver (as codex_diff.rs disables them), variables that
//! point Git elsewhere unset; one time budget for the whole read and a cap on
//! each answer. A read that fails, runs out of time or is cut is unknown,
//! with its reason.
use crate::{build_output, workspace::Workspace};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, path::Path, process::Stdio, sync::Arc, time::Duration};
use tokio::process::Command;

/// One read's budget: its whole time, and the bytes of each Git answer.
pub(crate) struct Limits {
    pub time: Duration,
    pub bytes: usize,
}

/// Core's other bounded Git reads' (build_output.rs).
pub(crate) const LIMITS: Limits = Limits { time: Duration::from_secs(build_output::GIT_SECONDS), bytes: build_output::GIT_BYTES };

/// A task's results and a stage's own files, at the top of its checkout
/// (docs/workspace-cleanup.md#where-a-tasks-files-go): never a change of the
/// checkout's own.
const EVIDENCE: [&[u8]; 2] = [b"results/", b".tmp/"];

/// Variables that would point Git at another repository or index, or add
/// configuration or helpers: unset for every command (as codex_diff.rs).
const UNSET: [&str; 16] = [
    "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG", "GIT_CONFIG_COUNT", "GIT_EXTERNAL_DIFF",
    "GIT_ATTR_SOURCE", "GIT_TRACE", "GIT_TRACE2", "GIT_TRACE2_EVENT", "GIT_CEILING_DIRECTORIES",
];

/// What the runtime read for `operation`, for the store (null: nothing to
/// read). Only a result naming its dispatch, or a dispatch to an Agent, can
/// have a folder to read: any other call takes no step to the store here. A
/// retry of a call Core already answered reads nothing: its receipt answers
/// it.
pub(crate) async fn observe(ws: &Arc<Workspace>, actor: Option<&str>, operation: &str, input: &Value) -> Value {
    let read = match operation {
        "task_dispatch" if input["toAgentId"].is_string() => at_dispatch(ws, actor, input).await,
        "task_submit_result" if input["taskId"].is_string() && input["dispatchId"].is_string() => at_result(ws, actor, input).await,
        _ => return Value::Null,
    };
    read.unwrap_or_else(|error| {
        // The check is advice: a failed lookup leaves it unknown, never the call failed.
        eprintln!("Delivery check: the executor's folder was not read: {error:#}");
        Value::Null
    })
}

/// Whether Core already answered this call (a lookup that fails is taken
/// for no).
fn answered(store: &crate::store::Store, actor: Option<&str>, operation: &str, input: &Value) -> bool {
    input["requestId"].as_str().is_some_and(|request| matches!(store.answered_input(actor, operation, request), Ok(Some(_))))
}

/// The folder of `agent`, an executor of a template that delivers no
/// repository change, as it is when it is dispatched work.
async fn at_dispatch(ws: &Arc<Workspace>, actor: Option<&str>, input: &Value) -> anyhow::Result<Value> {
    let Some(agent) = input["toAgentId"].as_str() else { return Ok(Value::Null) };
    let (who, given, id) = (actor.map(str::to_owned), input.clone(), agent.to_owned());
    let target = ws.stored(move |s| {
        if answered(s, who.as_deref(), "task_dispatch", &given) {
            return Ok(None);
        }
        crate::collaboration_store::delivery_check::dispatch_target(s, &*s.db.read()?, &id)
    }).await?;
    let Some(folder) = target else { return Ok(Value::Null) };
    let worktree = match folder {
        None => json!({"state":"not_checked","reason":"another_machine"}),
        Some(folder) => match changed(Path::new(&folder), None, &LIMITS).await {
            Ok((head, paths)) => {
                let digests: Vec<String> = paths.iter().filter(|p| !evidence(p)).map(|p| digest(p)).collect();
                json!({"state":"read","head":head,"changed":digests})
            }
            Err("not_a_checkout") => json!({"state":"not_checked","reason":"not_a_checkout"}),
            Err(reason) => json!({"state":"unknown","reason":reason}),
        },
    };
    Ok(json!({"dispatch":{"agentId":agent,"worktree":worktree}}))
}

/// The folder of a result's executor, against what its dispatch kept.
async fn at_result(ws: &Arc<Workspace>, actor: Option<&str>, input: &Value) -> anyhow::Result<Value> {
    let (who, given) = (actor.map(str::to_owned), input.clone());
    let target = ws.stored(move |s| {
        if answered(s, who.as_deref(), "task_submit_result", &given) {
            return Ok(None);
        }
        crate::collaboration_store::delivery_check::result_target(s, &*s.db.read()?, &given)
    }).await?;
    let Some(target) = target else { return Ok(Value::Null) };
    let kept = target.baseline.as_ref().map(|b| &b["worktree"]);
    let worktree = match (&target.folder, kept) {
        (None, _) => json!({"state":"not_checked","reason":"another_machine"}),
        // A dispatch made before this check kept nothing to compare with.
        (Some(_), None) => json!({"state":"unknown","reason":"no_baseline"}),
        (Some(folder), Some(kept)) => match (kept["state"].as_str(), kept["head"].as_str()) {
            (Some("read"), Some(head)) => {
                let before: HashSet<&str> = kept["changed"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
                match changed(Path::new(folder), Some(head), &LIMITS).await {
                    Ok((_, paths)) => {
                        let n = paths.iter().filter(|p| !evidence(p) && !before.contains(digest(p).as_str())).count();
                        json!({"state":"read","changedFiles":n})
                    }
                    Err(reason) => json!({"state":"unknown","reason":reason}),
                }
            }
            (Some("not_checked"), _) => json!({"state":"not_checked","reason":kept["reason"]}),
            _ => json!({"state":"unknown","reason":"not_read_at_dispatch"}),
        },
    };
    Ok(json!({"result":{"dispatchId":target.dispatch_id,"agentId":target.agent_id,"worktree":worktree}}))
}

/// The digest a path is kept by: its SHA-256, never the path.
pub(crate) fn digest(path: &[u8]) -> String {
    format!("{:x}", Sha256::digest(path))
}

fn evidence(path: &[u8]) -> bool {
    EVIDENCE.iter().any(|top| path.starts_with(top))
}

fn is_sha(text: &str) -> bool {
    matches!(text.len(), 40 | 64) && text.bytes().all(|b| b.is_ascii_hexdigit())
}

struct Out {
    code: Option<i32>,
    stdout: Vec<u8>,
    more: bool,
}

/// One Git command in `dir` with `config` beside Core's own, at most `limit`
/// bytes of its answer kept (more says there were more). Its error output is
/// not read: it may name paths.
async fn git(dir: &Path, config: &[String], args: &[&str], limit: usize) -> Result<Out, &'static str> {
    let mut command = Command::new("git");
    command.args(["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "safe.bareRepository=explicit"]);
    for setting in config {
        command.arg("-c").arg(setting);
    }
    command.arg("-C").arg(dir).args(args)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    for name in UNSET {
        command.env_remove(name);
    }
    let mut child = command.spawn().map_err(|_| "git_unavailable")?;
    let out = child.stdout.take().ok_or("git_failed")?;
    let (read, status) = tokio::join!(build_output::bounded(out, limit), child.wait());
    let (stdout, more) = read.map_err(|_| "git_failed")?;
    Ok(Out { code: status.map_err(|_| "git_failed")?.code(), stdout, more })
}

/// Whether `dir` or a folder above it has a `.git`, as a checkout's top has.
async fn marked(dir: &Path) -> bool {
    for folder in dir.ancestors() {
        if tokio::fs::symlink_metadata(folder.join(".git")).await.is_ok() {
            return true;
        }
    }
    false
}

/// The commit the checkout at `dir` is at, and its tracked paths, relative
/// to its top, changed since `since` (since that commit when None): in a
/// commit since then, or in the work tree or the index now. Untracked and
/// ignored files are not. Err: why it could not be read.
///
/// The work tree is read with `git status`, which keeps to
/// GIT_OPTIONAL_LOCKS=0 and so never rewrites the checkout's index; `git
/// diff` refreshes the index of a file whose time changed even then.
pub(crate) async fn changed(dir: &Path, since: Option<&str>, limits: &Limits) -> Result<(String, Vec<Vec<u8>>), &'static str> {
    if !dir.is_absolute() || !dir.is_dir() {
        return Err("folder_missing");
    }
    let read = async {
        let inside = git(dir, &[], &["rev-parse", "--is-inside-work-tree"], 64).await?;
        if inside.code != Some(0) {
            // Git says why only in its error output, which is not read. A
            // folder with no .git in or above it is no checkout; a checkout
            // Git won't open (one it finds unsafe, or damaged) is unread.
            return Err(if marked(dir).await { "checkout_unreadable" } else { "not_a_checkout" });
        }
        if String::from_utf8_lossy(&inside.stdout).trim() != "true" {
            return Err("not_a_checkout");
        }
        let head = git(dir, &[], &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], 128).await?;
        let head = Some(String::from_utf8_lossy(&head.stdout).trim().to_owned())
            .filter(|h| head.code == Some(0) && is_sha(h))
            .ok_or("no_commit")?;
        let mut paths: Vec<Vec<u8>> = Vec::new();
        if let Some(since) = since.filter(|since| *since != head) {
            if !is_sha(since) {
                return Err("commit_unreadable");
            }
            let commit = format!("{since}^{{commit}}");
            if git(dir, &[], &["rev-parse", "--verify", "--quiet", &commit], 128).await?.code != Some(0) {
                return Err("commit_unreadable");
            }
            let commits = git(dir, &[], &["diff-tree", "-r", "-z", "--name-only", "--no-renames", "--no-commit-id",
                since, &head, "--"], limits.bytes).await?;
            if commits.more {
                return Err("too_large");
            }
            if commits.code != Some(0) {
                return Err("commit_unreadable");
            }
            paths.extend(commits.stdout.split(|b| *b == 0).filter(|p| !p.is_empty()).map(<[u8]>::to_vec));
        }
        // Every filter driver is disabled before the status, which may hash
        // work tree files. The list has its own bound: a host's own drivers
        // (Git LFS sets two) are no part of a read's answer.
        let filters = git(dir, &[], &["config", "--null", "--name-only", "--get-regexp", r"^filter\..*\.(clean|process)$"],
            build_output::GIT_BYTES).await?;
        // `--get-regexp` exits 1 when no key matches.
        if !matches!(filters.code, Some(0 | 1)) || filters.more {
            return Err("filter_config");
        }
        let mut drivers: Vec<String> = filters.stdout.split(|b| *b == 0).filter_map(|key| std::str::from_utf8(key).ok())
            .filter_map(|key| key.strip_suffix(".clean").or_else(|| key.strip_suffix(".process")))
            .map(str::to_owned).collect();
        drivers.sort();
        drivers.dedup();
        let config: Vec<String> = drivers.iter()
            .flat_map(|d| [format!("{d}.clean="), format!("{d}.process="), format!("{d}.required=false")]).collect();
        let status = git(dir, &config, &["status", "--porcelain=v1", "-z", "--untracked-files=no", "--no-renames",
            "--ignore-submodules=all"], limits.bytes).await?;
        if status.more {
            return Err("too_large");
        }
        if status.code != Some(0) {
            return Err("git_failed");
        }
        // Each entry is `XY path`; a copy or rename (which --no-renames
        // leaves out) would add its source as the next field.
        let mut fields = status.stdout.split(|b| *b == 0).filter(|f| !f.is_empty());
        while let Some(entry) = fields.next() {
            let path = entry.get(3..).filter(|p| !p.is_empty()).ok_or("git_failed")?;
            paths.push(path.to_vec());
            if matches!(entry[0], b'R' | b'C') {
                paths.extend(fields.next().map(<[u8]>::to_vec));
            }
        }
        paths.sort();
        paths.dedup();
        Ok((head, paths))
    };
    tokio::time::timeout(limits.time, read).await.map_err(|_| "timeout")?
}

#[cfg(test)]
#[path = "delivery_check_tests.rs"]
mod tests;
