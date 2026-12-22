//! A round's attempts and its one takeover (YN-291): each failure class from
//! structured fields only, why a round is or isn't handed on, and PR #1213's
//! refused round replayed from its recorded fields. Synthetic records, a
//! fake `gh` and a temporary Workspace; no account, credential or model.
use super::*;
use crate::pr_review::tests::review_lab::{self, lab, Lab};

fn fixture() -> Value {
    serde_json::from_str(include_str!("fixtures/pr1213-295f084c.json")).unwrap()
}

/// #1213's result event, as the bridge passes it on.
fn refused_1213() -> String {
    fixture()["result"].to_string()
}

/// #1213's result without the fields that say what it was: its text only.
fn text_only_1213() -> String {
    let mut result = fixture()["result"].clone();
    for key in ["terminal_reason", "api_error_status", "api_error_type", "api_error_code"] {
        result.as_object_mut().unwrap().remove(key);
    }
    result.to_string()
}

/// A Claude result that is an error, with nothing in or out.
fn empty_error() -> String {
    json!({"type": "result", "subtype": "success", "is_error": true, "terminal_reason": "api_error", "total_cost_usd": 0,
        "usage": {"input_tokens": 0, "output_tokens": 0}}).to_string()
}

fn attempt(candidate: &str, sent: bool) -> Value {
    let mut a = json!({"n": 1, "candidateId": candidate, "label": candidate, "harness": "claude", "model": "opus", "account": {"kind": "login"},
        "startedAt": "2026-12-01T23:07:21Z", "promptSentAt": null, "endedAt": null, "outcome": null, "failure": null, "reads": 0,
        "totalCostUsd": null, "shutDown": null, "takeover": null});
    if sent {
        a["promptSentAt"] = json!("2026-12-01T23:07:21Z");
    }
    a
}

/// A full round of a review order, its first attempt ended without a report.
fn round(auto_fallback: bool) -> Value {
    json!({"id": "r1", "round": 1, "status": "failed", "conclusion": "unknown", "contextReads": [], "findings": [], "nativeCorrectness": null,
        "reviewRoute": {"autoFallback": auto_fallback}, "attempts": [attempt("c-claude", true)]})
}

fn class(failure: &Value) -> (&str, &str) {
    (failure["class"].as_str().unwrap(), failure["code"].as_str().unwrap())
}

#[test]
fn a_403_permission_error_with_nothing_in_or_out_is_auth_rejected_and_qualifies() {
    let failure = classify(&attempt("c", true), &refused_1213());
    assert_eq!(class(&failure), ("auth_rejected", "oauth_not_allowed_for_organization"));
    assert_eq!(failure["evidence"]["status"], 403);
    assert_eq!(failure["stage"], "after_prompt");
    assert!(qualifies(&failure));
    // A 401 is the same class, but no record of one lets a round be handed on yet.
    let mut result = fixture()["result"].clone();
    result["api_error_status"] = json!(401);
    result["api_error_type"] = json!("authentication_error");
    let failure = classify(&attempt("c", true), &result.to_string());
    assert_eq!(failure["class"], "auth_rejected");
    assert!(!qualifies(&failure));
}

#[test]
fn an_api_error_that_read_the_prompt_or_is_of_another_kind_is_unclassified() {
    let changed = |change: &dyn Fn(&mut Value)| {
        let mut result = fixture()["result"].clone();
        change(&mut result);
        classify(&attempt("c", true), &result.to_string())
    };
    let cases: [(&str, &dyn Fn(&mut Value)); 6] = [
        ("tokens in", &|r| r["usage"]["input_tokens"] = json!(12)),
        ("tokens out", &|r| r["usage"]["output_tokens"] = json!(3)),
        ("no usage", &|r| { r.as_object_mut().unwrap().remove("usage"); }),
        ("another type", &|r| r["api_error_type"] = json!("invalid_request_error")),
        ("another status", &|r| r["api_error_status"] = json!(500)),
        ("not an error", &|r| r["is_error"] = json!(false)),
    ];
    for (name, change) in cases {
        let failure = changed(change);
        assert_eq!(failure["class"], "unclassified", "{name}");
        assert!(!qualifies(&failure), "{name}");
    }
    // (d) #1213 with its text only, and text that isn't a result at all.
    for raw in [text_only_1213(), "API Error: 403 permission_error oauth_not_allowed_for_organization".into(), String::new()] {
        let failure = classify(&attempt("c", true), &raw);
        assert_eq!(class(&failure), ("unclassified", "unclassified"), "{raw}");
        assert!(!qualifies(&failure));
    }
}

#[test]
fn a_rejected_rate_limit_event_on_an_error_result_is_quota_rejected_unless_on_overage() {
    let limited = |info: Value, raw: &str| {
        let mut run = json!({"attempts": [attempt("c", true)]});
        rate_limit(&mut run, &info);
        classify(&run["attempts"][0], raw)
    };
    let rejected = json!({"status": "rejected", "rateLimitType": "seven_day", "resetsAt": 1900000000, "isUsingOverage": false, "unknownField": "dropped"});
    let failure = limited(rejected.clone(), &empty_error());
    assert_eq!(class(&failure), ("quota_rejected", "seven_day"));
    assert!(qualifies(&failure));
    assert!(failure["evidence"]["rateLimit"].get("unknownField").is_none(), "only the event's known fields are kept");
    let mut overage = rejected.clone();
    overage["isUsingOverage"] = json!(true);
    assert_eq!(limited(overage, &empty_error())["class"], "unclassified");
    let mut in_use = rejected.clone();
    in_use["overageInUse"] = json!(true);
    assert_eq!(limited(in_use, &empty_error())["class"], "unclassified");
    let mut warning = rejected.clone();
    warning["status"] = json!("allowed_warning");
    assert_eq!(limited(warning, &empty_error())["class"], "unclassified");
    let finished = json!({"type": "result", "subtype": "success", "is_error": false, "usage": {"input_tokens": 0, "output_tokens": 0}}).to_string();
    assert_eq!(limited(rejected, &finished)["class"], "unclassified", "a result that is no error is not refused");
}

/// Dev Lead #15293: without the structured rate-limit event, a refusal that
/// only says it is a usage limit, in its text or as a 429, is not
/// quota_rejected and is never handed on.
#[test]
fn a_usage_limit_without_a_rate_limit_event_is_kept() {
    let said = json!({"type": "result", "subtype": "success", "is_error": true, "terminal_reason": "api_error",
        "api_error_status": 429, "api_error_type": "rate_limit_error", "result": "You've hit your usage limit",
        "usage": {"input_tokens": 0, "output_tokens": 0}, "total_cost_usd": 0}).to_string();
    let run = json!({"attempts": [attempt("c", true)]});
    assert!(run["attempts"][0]["rateLimit"].is_null());
    let failure = classify(&run["attempts"][0], &said);
    assert_eq!(class(&failure), ("unclassified", "unclassified"));
    assert!(!qualifies(&failure));
}

#[test]
fn a_step_before_the_prompt_names_the_failure_and_the_prompt_ends_that() {
    let mut run = json!({"attempts": [attempt("c", false)]});
    step(&mut run, "spawn_failed");
    step(&mut run, "init_failed");
    let failure = classify(&run["attempts"][0], "");
    assert_eq!(class(&failure), ("before_prompt", "init_failed"));
    assert!(qualifies(&failure));
    prompt_sent(&mut run);
    assert!(run["attempts"][0]["step"].is_null());
    assert!(run["attempts"][0]["promptSentAt"].is_string());
    assert_eq!(class(&classify(&run["attempts"][0], "")), ("unclassified", "unclassified"));
    // No step and no prompt: nothing says what failed.
    let failure = classify(&attempt("c", false), "");
    assert_eq!((failure["class"].as_str(), failure["stage"].as_str()), (Some("unclassified"), Some("before_prompt")));
    assert!(!qualifies(&failure));
}

#[test]
fn a_failure_a_checkpoint_named_is_kept_and_only_those_before_the_prompt_qualify() {
    let mut run = json!({"attempts": [attempt("c", false)]});
    failed(&mut run, "before_prompt", "before_prompt", "not_subscription", json!({}));
    let failure = classify(&run["attempts"][0], &refused_1213());
    assert_eq!(class(&failure), ("before_prompt", "not_subscription"), "the bridge's own refusal wins over a result");
    assert!(qualifies(&failure));
    let mut run = json!({"attempts": [attempt("c", true)]});
    failed(&mut run, "codex_after_prompt", "after_prompt", "codex_error", json!({"codexErrorInfo": "usageLimitExceeded"}));
    let failure = classify(&run["attempts"][0], "");
    assert_eq!(class(&failure), ("codex_after_prompt", "codex_error"));
    assert!(!qualifies(&failure), "Codex after its prompt is recorded, never handed on");
}

/// (a) A fixed reviewer's round has no attempts, and nothing here adds any.
#[test]
fn a_fixed_reviewers_round_gets_no_attempt_record() {
    let mut run = json!({"id": "r1", "status": "failed", "requestedHarness": "claude", "requestedModel": "opus", "contextReads": []});
    let before = run.clone();
    step(&mut run, "spawn_failed");
    prompt_sent(&mut run);
    failed(&mut run, "before_prompt", "before_prompt", "init_failed", json!({}));
    rate_limit(&mut run, &json!({"status": "rejected"}));
    end(&mut run, &refused_1213(), true, Some("off"));
    assert_eq!(run, before);
    assert!(!may_hand_over(&run, &refused_1213()));
}

#[test]
fn each_reason_that_keeps_the_first_reviewer_is_checked_in_order() {
    let auth = classify(&attempt("c", true), &refused_1213());
    let why = |run: &Value| refusal(run, &auth, false, true);
    assert_eq!(why(&round(true)), None);
    // (b) Off.
    assert_eq!(why(&round(false)), Some("off"));
    let mut fixed = round(true);
    fixed.as_object_mut().unwrap().remove("reviewRoute");
    assert_eq!(why(&fixed), Some("off"));
    for kind in ["incremental", "continuation"] {
        let mut run = round(true);
        run["kind"] = json!(kind);
        assert_eq!(why(&run), Some("notFullRound"), "{kind}");
    }
    let mut second = round(true);
    second["attempts"].as_array_mut().unwrap().push(attempt("c-codex", true));
    assert_eq!(why(&second), Some("notFirst"));
    assert_eq!(refusal(&round(true), &auth, true, true), Some("cancelled"));
    let mut completed = round(true);
    completed["status"] = json!("completed");
    assert_eq!(why(&completed), Some("report"));
    let mut found = round(true);
    found["findings"] = json!([{"priority": 2, "title": "A finding"}]);
    assert_eq!(why(&found), Some("report"));
    let mut judged = round(true);
    judged["nativeCorrectness"] = json!("patch is correct");
    assert_eq!(why(&judged), Some("report"));
    // (e) One source call, even only the changes list, keeps the first reviewer.
    let mut read = round(true);
    read["contextReads"] = json!([{"tool": "review_changes"}]);
    assert_eq!(why(&read), Some("sourceRead"));
    let text = classify(&attempt("c", true), &text_only_1213());
    assert_eq!(refusal(&round(true), &text, false, true), Some("notEligible"));
    assert_eq!(refusal(&round(true), &auth, false, false), Some("notShutDown"));
}

#[test]
fn an_attempt_ends_with_what_it_did_and_why_no_one_took_it() {
    let mut run = round(true);
    run["contextReads"] = json!([{"tool": "review_changes"}]);
    run["attempts"][0]["step"] = json!("thread_refused");
    end(&mut run, &refused_1213(), true, Some("sourceRead"));
    let a = &run["attempts"][0];
    assert_eq!(class(&a["failure"]), ("auth_rejected", "oauth_not_allowed_for_organization"));
    assert_eq!((a["outcome"].as_str(), a["reads"].as_u64(), a["shutDown"].as_bool()), (Some("failed"), Some(1), Some(true)));
    assert_eq!(a["totalCostUsd"], json!(0));
    assert_eq!(a["takeover"], json!({"allowed": false, "why": "sourceRead"}));
    assert!(a["endedAt"].is_string());
    assert!(a.get("step").is_none(), "the step is the attempt's while it runs only");
    // A cancel and an end nobody confirmed are no failure of the reviewer's.
    for status in ["cancelled", "unknown"] {
        let mut run = round(true);
        run["status"] = json!(status);
        end(&mut run, &refused_1213(), false, Some("cancelled"));
        assert_eq!(class(&run["attempts"][0]["failure"]), ("unclassified", status));
    }
    let mut done = round(true);
    done["status"] = json!("completed");
    end(&mut done, "{}", true, None);
    assert!(done["attempts"][0]["failure"].is_null());
    assert!(done["attempts"][0]["takeover"].is_null());
    // A why an earlier step recorded stays.
    let mut run = round(true);
    run["attempts"][0]["takeover"] = json!({"allowed": false, "why": "snapshotMoved"});
    end(&mut run, &refused_1213(), true, Some("deadline"));
    assert_eq!(run["attempts"][0]["takeover"]["why"], "snapshotMoved");
}

/// A round of the Workspace's order [Claude Opus, Codex Sol] whose first
/// attempt Claude refused as it did #1213's, at the fixed base and head.
async fn refused_round(lab: &Lab, auto_fallback: bool, items: &[(&str, bool)]) -> (Value, String) {
    lab.policy(vec![review_lab::claude("c-claude", "Claude Opus"), review_lab::codex("c-codex", "Codex Sol")]);
    let order = lab.order(super::super::order::KEY, true, auto_fallback, items);
    let choice = route::choose(&lab.ws, &order, "workspace", &[]).await.unwrap();
    let (mut run, created) = lab.ws.store.create_pr_review_with(None, &review_lab::start(&lab.task, "first"), "r1", Some(&choice)).unwrap();
    assert!(created);
    run["status"] = json!("failed");
    run["baseSha"] = json!(review_lab::base());
    run["headSha"] = json!(review_lab::head());
    run["nativeStartedAt"] = json!("2026-12-01T23:07:21Z");
    run["attempts"][0]["startedAt"] = json!("2026-12-01T23:07:21Z");
    run["attempts"][0]["promptSentAt"] = json!("2026-12-01T23:07:21Z");
    (run, refused_1213())
}

fn task_lines(lab: &Lab) -> Vec<Value> {
    let page = lab.ws.store.collaboration_call(None, "task_get", json!({"taskId": lab.task, "view": "activity", "limit": 200})).unwrap();
    page["activities"].as_array().cloned().unwrap()
}

/// (c) With autoFallback on, Codex takes #1213's round in the same round.
#[tokio::test]
async fn the_1213_round_is_taken_by_the_next_reviewer_of_its_order_once() {
    let lab = lab();
    let (mut run, mut raw) = refused_round(&lab, true, &[("c-claude", true), ("c-codex", true)]).await;
    assert_eq!((run["requestedHarness"].as_str(), run["requestedModel"].as_str()), (Some("claude"), Some("opus")));
    assert!(may_hand_over(&run, &raw));
    assert!(hand_over(&lab.ws, &mut run, &mut raw, true).await);
    let first = &run["attempts"][0];
    assert_eq!(class(&first["failure"]), ("auth_rejected", "oauth_not_allowed_for_organization"));
    assert_eq!(first["takeover"], json!({"allowed": true, "why": "taken", "to": "c-codex"}));
    assert_eq!((first["outcome"].as_str(), first["reads"].as_u64(), first["shutDown"].as_bool()), (Some("failed"), Some(0), Some(true)));
    assert_eq!(first["totalCostUsd"], json!(0), "the refused attempt cost nothing");
    let second = &run["attempts"][1];
    assert_eq!((second["n"].as_u64(), second["candidateId"].as_str(), second["harness"].as_str(), second["model"].as_str()),
        (Some(2), Some("c-codex"), Some("codex"), Some(super::super::MODEL)));
    assert!(second["startedAt"].is_string() && second["promptSentAt"].is_null());
    assert_eq!((run["requestedHarness"].as_str(), run["requestedModel"].as_str()), (Some("codex"), Some(super::super::MODEL)));
    assert_eq!((run["status"].as_str(), run["conclusion"].as_str()), (Some("preparing"), Some("unknown")));
    assert!(raw.is_empty(), "the second reviewer gets nothing of the first one's output");
    assert!(run["error"].is_null());
    let rows = run["reviewRoute"]["takeoverRecord"]["candidates"].as_array().unwrap();
    assert_eq!(rows.iter().map(|r| (r["id"].as_str().unwrap(), r["state"].as_str().unwrap())).collect::<Vec<_>>(),
        vec![("c-claude", "failed"), ("c-codex", "chosen")]);
    // Stored as it is now, and the task says so once, as Yuzuno Core.
    let stored = lab.ws.store.pr_review_report(&lab.task, "r1").unwrap();
    assert_eq!(stored["attempts"].as_array().unwrap().len(), 2);
    assert_eq!(stored["status"], "preparing");
    let notes: Vec<Value> = task_lines(&lab).into_iter().filter(|l| l["body"].as_str().is_some_and(|b| b.contains("attempt 2"))).collect();
    assert!(notes.iter().all(|l| l["actor"]["kind"] == "system" && l["reviewId"] == "r1"), "{notes:?}");
    let lines: Vec<String> = notes.iter().map(|l| l["body"].as_str().unwrap().to_owned()).collect();
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(lines[0].contains("Claude Opus") && lines[0].contains("Codex Sol") && lines[0].contains("auth_rejected"), "{}", lines[0]);
    // The second attempt is never handed on again.
    run["status"] = json!("failed");
    run["attempts"][1]["promptSentAt"] = json!("2026-12-01T23:08:00Z");
    assert!(!may_hand_over(&run, &refused_1213()));
    assert_eq!(refusal(&run, &classify(&run["attempts"][1], &refused_1213()), false, true), Some("notFirst"));
}

/// (b) The same round with autoFallback off: classed, and kept.
#[tokio::test]
async fn with_auto_fallback_off_the_1213_round_is_classed_and_kept() {
    let lab = lab();
    let (mut run, raw) = refused_round(&lab, false, &[("c-claude", true), ("c-codex", true)]).await;
    assert!(!may_hand_over(&run, &raw));
    let why = refusal(&run, &classify(&run["attempts"][0], &raw), false, true);
    end(&mut run, &raw, true, why);
    assert_eq!(class(&run["attempts"][0]["failure"]), ("auth_rejected", "oauth_not_allowed_for_organization"));
    assert_eq!(run["attempts"][0]["takeover"], json!({"allowed": false, "why": "off"}));
    assert_eq!(run["attempts"].as_array().unwrap().len(), 1);
}

/// (d), (e) and what else keeps #1213's round with its first reviewer.
#[tokio::test]
async fn the_1213_round_is_kept_when_its_record_or_the_pr_says_so() {
    let lab = lab();
    let (run, raw) = refused_round(&lab, true, &[("c-claude", true), ("c-codex", true)]).await;
    let kept = |mut run: Value, mut raw: String, shut_down: bool| {
        let ws = lab.ws.clone();
        async move {
            let taken = hand_over(&ws, &mut run, &mut raw, shut_down).await;
            (taken, run["attempts"][0]["takeover"]["why"].as_str().unwrap_or_default().to_owned(), run)
        }
    };
    // (d) Its text only.
    let (taken, why, _) = kept(run.clone(), text_only_1213(), true).await;
    assert_eq!((taken, why.as_str()), (false, "notEligible"));
    // (e) One source call.
    let mut read = run.clone();
    read["contextReads"] = json!([{"tool": "review_changes"}]);
    let (taken, why, _) = kept(read, raw.clone(), true).await;
    assert_eq!((taken, why.as_str()), (false, "sourceRead"));
    // Its process not confirmed down.
    let (taken, why, _) = kept(run.clone(), raw.clone(), false).await;
    assert_eq!((taken, why.as_str()), (false, "notShutDown"));
    // The PR moved on after the round fixed it.
    lab.pull(&review_lab::base(), &"c".repeat(40));
    let (taken, why, still) = kept(run.clone(), raw.clone(), true).await;
    assert_eq!((taken, why.as_str()), (false, "snapshotMoved"));
    assert_eq!(still["attempts"].as_array().unwrap().len(), 1);
    assert_eq!(still["requestedHarness"], "claude");
    // GitHub can't be read: the same.
    std::fs::remove_file(lab.dir.path().join("pull.json")).unwrap();
    let (taken, why, _) = kept(run.clone(), raw.clone(), true).await;
    assert_eq!((taken, why.as_str()), (false, "snapshotMoved"));
    lab.pull(&review_lab::base(), &review_lab::head());
    // Nobody after it in the order: off for reviews there.
    let lab = review_lab::lab();
    let (run, raw) = refused_round(&lab, true, &[("c-claude", true), ("c-codex", false)]).await;
    let mut run = run;
    let mut raw = raw;
    assert!(!hand_over(&lab.ws, &mut run, &mut raw, true).await);
    assert_eq!(run["attempts"][0]["takeover"]["why"], "noNext");
    assert_eq!(run["requestedHarness"], "claude");
}

/// Dev Lead #15326 ②: the PR is read again once the next reviewer is chosen
/// and its account read, not before. A PR that moved on while that account
/// was read is not handed on, and the round stays with its first reviewer.
#[tokio::test]
async fn the_pr_is_read_again_after_the_next_reviewers_account_is_read() {
    let lab = lab();
    let (mut run, mut raw) = refused_round(&lab, true, &[("c-claude", true), ("c-codex", true)]).await;
    let moved = lab.dir.path().join("pull-after-account-read.json");
    std::fs::write(&moved, json!({"base": {"sha": review_lab::base()}, "head": {"sha": "c".repeat(40)}}).to_string()).unwrap();
    let before = lab.codex_requests().len();
    assert!(!hand_over(&lab.ws, &mut run, &mut raw, true).await);
    assert!(lab.codex_requests()[before..].iter().any(|r| r["method"] == "account/read" && r["home"].is_null()), "the next reviewer's account was read");
    assert!(!moved.exists(), "the PR moved on during that read");
    assert_eq!(run["attempts"][0]["takeover"], json!({"allowed": false, "why": "snapshotMoved"}));
    assert_eq!((run["attempts"].as_array().unwrap().len(), run["requestedHarness"].as_str()), (1, Some("claude")));
    assert_eq!(lab.ws.store.pr_review_report(&lab.task, "r1").unwrap()["attempts"].as_array().unwrap().len(), 1, "no handover stored");
}

/// Dev Lead #15326 ①: the round is the next reviewer's only once that is
/// stored. Here a cancel ended the round in the store while the takeover was
/// being decided, so it can't be saved: `hand_over` says no, which is all
/// the review's run (mod.rs) starts a second attempt on, the first attempt's
/// failure is kept with why, and neither the store nor the task says anyone
/// took the round. The fake Codex got no thread or turn.
#[tokio::test]
async fn a_takeover_that_cant_be_stored_starts_no_second_reviewer() {
    let lab = lab();
    let (mut run, mut raw) = refused_round(&lab, true, &[("c-claude", true), ("c-codex", true)]).await;
    let mut cancelled = run.clone();
    cancelled["status"] = json!("cancelled");
    lab.ws.store.save_pr_review(&cancelled, None).unwrap();
    let before = lab.codex_requests().len();
    let kept = raw.clone();
    assert!(!hand_over(&lab.ws, &mut run, &mut raw, true).await, "no second reviewer starts");
    let first = &run["attempts"][0];
    assert_eq!(first["takeover"], json!({"allowed": false, "why": "notSaved"}));
    assert_eq!(class(&first["failure"]), ("auth_rejected", "oauth_not_allowed_for_organization"));
    assert_eq!(run["attempts"].as_array().unwrap().len(), 1);
    assert_eq!((run["requestedHarness"].as_str(), run["status"].as_str()), (Some("claude"), Some("failed")));
    assert_eq!(raw, kept, "the first attempt's output stays for its own record");
    let stored = lab.ws.store.pr_review_report(&lab.task, "r1").unwrap();
    assert_eq!((stored["status"].as_str(), stored["attempts"].as_array().unwrap().len()), (Some("cancelled"), 1));
    assert!(stored["attempts"][0]["takeover"].is_null(), "{}", stored["attempts"][0]);
    assert!(task_lines(&lab).iter().all(|l| !l["body"].as_str().unwrap_or_default().contains("attempt 2")), "no handover told");
    let sent: Vec<String> = lab.codex_requests()[before..].iter().map(|r| r["method"].as_str().unwrap().to_owned()).collect();
    assert!(!sent.iter().any(|m| m == "thread/start" || m == "turn/start"), "{sent:?}");
    // The round's end then keeps that why (mod.rs ends it as it would have).
    end(&mut run, &raw, true, Some("deadline"));
    assert_eq!(run["attempts"][0]["takeover"]["why"], "notSaved");
}

/// The round's route is the one it was created with: a later change of the
/// order or the policy changes no started round's next reviewer.
#[tokio::test]
async fn a_takeover_reads_the_route_the_round_was_created_with() {
    let lab = lab();
    let (mut run, mut raw) = refused_round(&lab, true, &[("c-claude", true), ("c-codex", true)]).await;
    lab.order(super::super::order::KEY, true, true, &[("c-claude", true)]);
    lab.policy(vec![review_lab::claude("c-claude", "Claude Opus")]);
    assert!(hand_over(&lab.ws, &mut run, &mut raw, true).await);
    assert_eq!(run["attempts"][1]["candidateId"], "c-codex");
}
