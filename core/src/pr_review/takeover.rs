//! A round's attempts and its one takeover (YN-291, R-108). Only a round
//! whose reviewer a review order chose has attempts; a fixed reviewer's
//! round is recorded as before, with none of this.
//!
//! An attempt's failure is classed from structured fields only, never from
//! an error's text:
//! - `before_prompt`: a step Core takes before anything of the PR is sent
//!   failed (its process, Codex's isolation checks, the model, the account),
//!   named by the step it was in (`step`), or the Claude bridge answered
//!   that it queued no prompt, with its code;
//! - `auth_rejected`: Claude's result is an API error 401 or 403 of type
//!   authentication_error or permission_error, with no token in or out;
//! - `quota_rejected`: the attempt's last rate-limit event said rejected,
//!   not on overage, and its result is an error (claude_quota.rs reads an
//!   Agent's usage limit so);
//! - `codex_after_prompt`: Codex's error notification after the prompt;
//! - `unclassified`: anything else, a timeout, a disconnect or text only.
//!
//! A second attempt starts only if every one of these holds, and the round's
//! order has `autoFallback` on: a full round (not a continuation or an
//! incremental round), its first attempt, failed before any report with a
//! class that qualifies (before_prompt, a 403 auth_rejected, quota_rejected),
//! with no source tool call at all (not even review_changes), not cancelled,
//! its process confirmed shut down, a next reviewer of the round's own
//! order usable now, the PR's base and head, read again once that reviewer
//! is chosen, still the ones the round fixed, and the round stored as that
//! reviewer's before it starts. It runs in the same task, slot and deadline,
//! with the same evidence and budgets, and gets nothing of the first
//! attempt's output.
use super::{persist, route};
use crate::workspace::Workspace;
use serde_json::{json, Value};

/// The round's last attempt. Read with `get_mut`, never by index, which
/// would add `attempts: null` to a fixed reviewer's round.
fn attempt_mut(run: &mut Value) -> Option<&mut Value> {
    run.get_mut("attempts").and_then(Value::as_array_mut).and_then(|a| a.last_mut())
}

/// The step an attempt takes now, before its prompt is sent: the code of a
/// failure in it. A fixed reviewer's round has no attempts and records none.
pub(super) fn step(run: &mut Value, code: &str) {
    if let Some(attempt) = attempt_mut(run) {
        attempt["step"] = code.into();
    }
}

/// The attempt's prompt is about to be sent: from here on no failure is one
/// before the prompt, unless the bridge answers that it queued none.
pub(super) fn prompt_sent(run: &mut Value) {
    if let Some(attempt) = attempt_mut(run) {
        attempt["promptSentAt"] = crate::model::now().into();
        attempt["step"] = Value::Null;
    }
}

/// A failure an attempt's checkpoint names itself.
pub(super) fn failed(run: &mut Value, class: &str, stage: &str, code: &str, evidence: Value) {
    if let Some(attempt) = attempt_mut(run) {
        attempt["failure"] = json!({"class": class, "stage": stage, "code": code, "evidence": evidence});
    }
}

/// Claude's last rate-limit event in this attempt (claude.rs).
pub(super) fn rate_limit(run: &mut Value, info: &Value) {
    if let Some(attempt) = attempt_mut(run) {
        attempt["rateLimit"] = json!({"status": info["status"], "rateLimitType": info["rateLimitType"],
            "isUsingOverage": info["isUsingOverage"], "overageInUse": info["overageInUse"], "resetsAt": info["resetsAt"]});
    }
}

/// The class of an attempt that ended without a report, from what it
/// recorded and Claude's result (`raw`), never from an error's text.
pub(super) fn classify(attempt: &Value, raw: &str) -> Value {
    if attempt["failure"]["class"].is_string() {
        return attempt["failure"].clone();
    }
    if attempt["promptSentAt"].is_null() {
        if let Some(code) = attempt["step"].as_str() {
            return json!({"class": "before_prompt", "stage": "before_prompt", "code": code, "evidence": {}});
        }
    }
    let result: Value = serde_json::from_str(raw).unwrap_or(Value::Null);
    let error = result["type"] == "result" && result["is_error"] == true;
    let tokens = |key: &str| result["usage"][key].as_u64();
    if error && result["terminal_reason"] == "api_error"
        && matches!(result["api_error_status"].as_u64(), Some(401 | 403))
        && matches!(result["api_error_type"].as_str(), Some("authentication_error" | "permission_error"))
        && tokens("input_tokens") == Some(0) && tokens("output_tokens") == Some(0)
    {
        let code = result["api_error_code"].as_str().or(result["api_error_type"].as_str()).unwrap_or("api_error");
        return json!({"class": "auth_rejected", "stage": "after_prompt", "code": code,
            "evidence": {"status": result["api_error_status"], "type": result["api_error_type"], "code": result["api_error_code"], "terminalReason": result["terminal_reason"]}});
    }
    let limit = &attempt["rateLimit"];
    if error && limit["status"] == "rejected" && limit["isUsingOverage"] != true && limit["overageInUse"] != true {
        return json!({"class": "quota_rejected", "stage": "after_prompt", "code": limit["rateLimitType"].as_str().unwrap_or("rejected"),
            "evidence": {"rateLimit": limit, "terminalReason": result["terminal_reason"]}});
    }
    let stage = if attempt["promptSentAt"].is_null() { "before_prompt" } else { "after_prompt" };
    json!({"class": "unclassified", "stage": stage, "code": "unclassified", "evidence": {}})
}

/// Whether a failed attempt's class lets another reviewer take the round.
fn qualifies(failure: &Value) -> bool {
    match failure["class"].as_str() {
        Some("before_prompt" | "quota_rejected") => true,
        // Only a 403 has a record (#1213); a 401 waits for one.
        Some("auth_rejected") => failure["evidence"]["status"] == 403,
        _ => false,
    }
}

/// Why the round's last attempt hands it to no one, from its record alone
/// (`None`: nothing there stops it).
pub(super) fn refusal(run: &Value, failure: &Value, cancelled: bool, shut_down: bool) -> Option<&'static str> {
    let attempts = run["attempts"].as_array().map_or(0, Vec::len);
    if run["reviewRoute"]["autoFallback"] != true {
        Some("off")
    } else if !run["kind"].is_null() {
        Some("notFullRound")
    } else if attempts != 1 {
        Some("notFirst")
    } else if cancelled {
        Some("cancelled")
    } else if run["status"] == "completed" || !run["nativeCorrectness"].is_null()
        || run["findings"].as_array().is_some_and(|f| !f.is_empty()) {
        Some("report")
    } else if run["contextReads"].as_array().is_some_and(|r| !r.is_empty()) {
        Some("sourceRead")
    } else if !qualifies(failure) {
        Some("notEligible")
    } else if !shut_down {
        Some("notShutDown")
    } else {
        None
    }
}

/// Whether the PR's base and head are still the ones the round fixed,
/// read again from GitHub.
async fn still_fixed(ws: &Workspace, run: &Value) -> bool {
    let (Some(repo), Some(number)) = (run["repository"].as_str(), run["number"].as_u64()) else { return false };
    match ws.github.client.get(&format!("repos/{repo}/pulls/{number}")).await {
        Ok(pr) => pr["base"]["sha"] == run["baseSha"] && pr["head"]["sha"] == run["headSha"] && run["headSha"].is_string(),
        Err(_) => false,
    }
}

/// Ends the record of the round's last attempt as the round ends, after its
/// status is final: what it did and, if it failed, its class and why no one
/// took the round from it (`why`, unless an earlier step said).
pub(super) fn end(run: &mut Value, raw: &str, shut_down: bool, why: Option<&str>) {
    let status = run["status"].clone();
    let reads = run["contextReads"].as_array().map_or(0, Vec::len);
    let cost = serde_json::from_str::<Value>(raw).ok().map(|r| r["total_cost_usd"].clone()).filter(Value::is_number).unwrap_or(Value::Null);
    let usage = super::continuation::native_usage(run, raw);
    let Some(attempt) = attempt_mut(run) else { return };
    attempt["failure"] = match status.as_str() {
        Some("completed") => Value::Null,
        // A cancel or an end no one could confirm is no failure of the reviewer's.
        Some(other @ ("cancelled" | "unknown")) => json!({"class": "unclassified", "stage": if attempt["promptSentAt"].is_null() { "before_prompt" } else { "after_prompt" }, "code": other, "evidence": {}}),
        _ => classify(attempt, raw),
    };
    attempt["endedAt"] = crate::model::now().into();
    attempt["outcome"] = status;
    attempt["reads"] = json!(reads);
    attempt["totalCostUsd"] = cost;
    attempt["nativeUsage"] = usage;
    attempt["shutDown"] = shut_down.into();
    if attempt["takeover"].is_null() {
        if let Some(why) = why {
            attempt["takeover"] = json!({"allowed": false, "why": why});
        }
    }
    if let Some(map) = attempt.as_object_mut() {
        map.remove("step");
    }
}

/// What the round's record keeps of an attempt before the next one starts:
/// the next attempt starts from the round as it was before the first.
fn reset_for_next(run: &mut Value) {
    for key in ["actualHarness", "actualModel", "sessionId", "cliVersion", "nativeTools", "threadId", "turnId",
        "permissionProfile", "resolvedModel", "provenance", "error"] {
        if run.get(key).is_some() {
            run[key] = Value::Null;
        }
    }
    run["status"] = "preparing".into();
    run["conclusion"] = "unknown".into();
    if let Some(codes) = run["reasonCodes"].as_array_mut() {
        codes.retain(|c| c != "execution_failed");
    }
}

/// Whether the round's first attempt, ended without a report, may be handed
/// on by its record alone (`refusal` without the shutdown, which comes next).
pub(super) fn may_hand_over(run: &Value, raw: &str) -> bool {
    let Some(first) = run["attempts"].as_array().and_then(|a| a.first()) else { return false };
    refusal(run, &classify(first, raw), false, true).is_none()
}

/// After the round's first attempt failed and its process was closed
/// (`shut_down`: confirmed): whether another reviewer takes the round. If
/// so, the round is ready for it, stored as such, and the first attempt's
/// record is ended; otherwise that record says why not, and the round ends
/// as it would have.
///
/// The PR is read again only once the next reviewer is chosen, its account
/// reads done, just before the round is given to it; and the round is given
/// to it only once that is stored (Dev Lead #15326): a round whose record
/// can't be saved, a cancelled one say, starts no second reviewer and tells
/// the task of none.
pub(super) async fn hand_over(ws: &Workspace, run: &mut Value, raw: &mut String, shut_down: bool) -> bool {
    let failure = classify(&run["attempts"][0], raw);
    run["attempts"][0]["failure"] = failure.clone();
    if let Some(why) = refusal(run, &failure, false, shut_down) {
        run["attempts"][0]["takeover"] = json!({"allowed": false, "why": why});
        return false;
    }
    let failed: Vec<String> = run["attempts"][0]["candidateId"].as_str().map(str::to_owned).into_iter().collect();
    let (record, next) = route::next(ws, &run["reviewRoute"], &failed).await.unwrap_or((Value::Null, None));
    run["reviewRoute"]["takeoverRecord"] = record;
    let Some(next) = next else {
        run["attempts"][0]["takeover"] = json!({"allowed": false, "why": "noNext"});
        return false;
    };
    if !still_fixed(ws, run).await {
        run["attempts"][0]["takeover"] = json!({"allowed": false, "why": "snapshotMoved"});
        return false;
    }
    // The round as the next reviewer gets it: the first attempt ended
    // there, failed, nothing read, shut down.
    let mut taken = run.clone();
    taken["status"] = "failed".into();
    end(&mut taken, raw, true, None);
    taken["attempts"][0]["takeover"] = json!({"allowed": true, "why": "taken", "to": next.candidate["id"]});
    if super::continuation::ledger(&taken) {
        taken["ledger"]["attempts"] = json!([{"n": 1, "calls": 0, "nativeUsage": taken["attempts"][0]["nativeUsage"]}]);
    }
    reset_for_next(&mut taken);
    taken["requestedHarness"] = next.harness.clone().into();
    taken["requestedModel"] = next.model.clone().into();
    let mut second = next.attempt(2);
    second["startedAt"] = crate::model::now().into();
    if let Some(attempts) = taken["attempts"].as_array_mut() {
        attempts.push(second);
    }
    taken["phase"] = json!(format!("Starting isolated {} reviewer (attempt 2)", next.harness));
    if let Err(error) = persist(ws, &taken, None).await {
        eprintln!("Review takeover persistence failed, so no other reviewer starts: {error:#}");
        run["attempts"][0]["takeover"] = json!({"allowed": false, "why": "notSaved"});
        return false;
    }
    *run = taken;
    raw.clear();
    let name = |c: &Value| c["label"].as_str().or(c["candidateId"].as_str()).or(c["id"].as_str()).unwrap_or("?").to_owned();
    let line = format!("Code review round {} · {}: attempt 1 by {} stopped before any source was read ({} {}); attempt 2 by {} ({}, {}) takes it within the same round, deadline and budget.",
        run["round"], run["id"].as_str().unwrap_or_default(), name(&run["attempts"][0]), failure["class"].as_str().unwrap_or("?"),
        failure["code"].as_str().unwrap_or("?"), name(&next.candidate), next.harness, next.model);
    let (task, id) = (run["taskId"].as_str().unwrap_or_default().to_owned(), run["id"].as_str().unwrap_or_default().to_owned());
    if let Err(error) = ws.stored(move |s| s.pr_review_note(&task, &id, &line)).await {
        eprintln!("Review takeover note failed: {error:#}");
    }
    true
}

#[cfg(test)]
#[path = "takeover_tests.rs"]
mod tests;
