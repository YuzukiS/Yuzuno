//! YN-248 ⑤: a subscription per head (notify head_settled) is told once
//! when every run on its commit has completed, and again only for a run seen
//! later; once when its PR's head moves on; once when no run has come in ten
//! minutes. A subscription without notify keeps its mail per run and hears
//! neither notice. A renewal without notify keeps the subscription's choice.
use super::*;
use super::super::head::{EACH_RUN, HEAD_SETTLED, NO_RUN_SECONDS};

fn subscribe_as(s: &Store, agent: &str, request: &str, notify: Option<&str>, number: u64) -> Value {
    let mut input = input(request);
    input.notify = notify.map(str::to_owned);
    input.url = format!("https://github.com/o/r/pull/{number}");
    s.ci_subscribe(Some(agent), input, crate::github::client::Repository { id: 123, full_name: "o/r".into() }, "pull", number)
        .unwrap()
}

/// Run `id` of the watched head, named `name`, at `attempt`.
fn named(id: u64, name: &str, attempt: u64, status: &str, conclusion: Value) -> Value {
    client::run(&json!({"id":id,"run_attempt":attempt,"head_sha":"a".repeat(40),"name":name,"status":status,"conclusion":conclusion,
        "repository":{"id":123},"created_at":"2026-10-15T00:00:00Z"}), 123, "o/r").unwrap()
}

/// The CI mail `agent` has, oldest first.
fn ci(s: &Store, agent: &str) -> Vec<Value> {
    mail(s, agent).into_iter().filter(|m| m["metadata"]["kind"] == "ci").collect()
}

fn notify_of(s: &Store, subscription: &Value) -> Value {
    let raw: String = s.db.read().unwrap()
        .query_row("SELECT data FROM ci_subscriptions WHERE id=?1", [subscription["id"].as_str().unwrap()], |r| r.get(0)).unwrap();
    serde_json::from_str::<Value>(&raw).unwrap()["notify"].clone()
}

#[test]
fn a_subscription_per_head_is_told_once_every_run_on_its_commit_has_completed() {
    let (_dir, s) = setup();
    let w = subscribe_as(&s, "a", "head", Some(HEAD_SETTLED), 7)["watchId"].as_str().unwrap().to_owned();
    subscribe_as(&s, "b", "each", None, 7);
    let observe = |runs: Vec<Value>| { s.ci_observe(&w, Ok(seen(runs, Some("a".repeat(40))))).unwrap(); };
    let ci_passed = named(1, "CI", 1, "completed", json!("success"));
    observe(vec![ci_passed.clone(), named(2, "Core macOS", 1, "in_progress", Value::Null)]);
    assert!(ci(&s, "a").is_empty(), "a run still runs on the commit");
    assert_eq!(ci(&s, "b").len(), 1, "per run, as before: the finished one");

    let failed = named(2, "Core macOS", 1, "completed", json!("failure"));
    observe(vec![ci_passed.clone(), failed.clone()]);
    let told = ci(&s, "a");
    assert_eq!(told.len(), 1, "{told:?}");
    let m = &told[0];
    assert_eq!((m["metadata"]["status"].clone(), m["metadata"]["notify"].clone(), m["metadata"]["headSha"].clone()),
        (json!("failed"), json!(HEAD_SETTLED), json!("a".repeat(40))));
    let names: Vec<_> = m["metadata"]["runs"].as_array().unwrap().iter().map(|r| (r["name"].clone(), r["status"].clone())).collect();
    assert_eq!(names, [(json!("CI"), json!("passed")), (json!("Core macOS"), json!("failed"))]);
    let body = m["body"].as_str().unwrap();
    assert!(body.contains("every run seen on commit") && body.contains("1 passed, 1 failed") && body.contains("Core macOS failed"), "{body}");
    assert_eq!(m["notice"]["status"], "failed", "a CI notice, as a run's mail is");
    assert_eq!(ci(&s, "b").len(), 2);

    // Read again with nothing new, and flushed: nothing more.
    observe(vec![ci_passed.clone(), failed.clone()]);
    s.ci_flush_notifications().unwrap();
    assert_eq!(ci(&s, "a").len(), 1);

    // A rerun of the failed run: nothing while it runs, then one mail of
    // each run by its newest attempt, the rerun marked new.
    observe(vec![ci_passed.clone(), failed.clone(), named(2, "Core macOS", 2, "in_progress", Value::Null)]);
    assert_eq!(ci(&s, "a").len(), 1);
    observe(vec![ci_passed.clone(), failed.clone(), named(2, "Core macOS", 2, "completed", json!("success"))]);
    let told = ci(&s, "a");
    assert_eq!(told.len(), 2);
    assert_eq!(told[1]["metadata"]["status"], "passed");
    let runs = told[1]["metadata"]["runs"].as_array().unwrap();
    assert_eq!((runs.len(), runs[1]["attempt"].clone()), (2, json!("2")));
    assert!(told[1]["body"].as_str().unwrap().contains("attempt 2, new"), "{}", told[1]["body"]);
    assert_eq!(ci(&s, "b").len(), 3, "per run: the rerun too");
}

/// A subscription per head waiting on a commit whose runs still run holds
/// no other watch's mail back: a flush finds the mail of another that is due.
#[test]
fn a_head_still_running_holds_no_other_watchs_mail_back() {
    let (_dir, s) = setup();
    let running = subscribe_as(&s, "a", "head", Some(HEAD_SETTLED), 7)["watchId"].as_str().unwrap().to_owned();
    s.ci_observe(&running, Ok(seen(vec![named(1, "CI", 1, "completed", json!("success")), named(2, "Lint", 1, "queued", Value::Null)],
        Some("a".repeat(40))))).unwrap();
    let other = subscribe_as(&s, "b", "each", None, 8);
    let done = other["watchId"].as_str().unwrap().to_owned();
    s.ci_observe(&done, Ok(seen(vec![named(3, "CI", 1, "completed", json!("success"))], Some("a".repeat(40))))).unwrap();
    assert_eq!(ci(&s, "b").len(), 1);
    // Its notification lost, as after a crash between the two writes.
    s.db.write().unwrap().execute("DELETE FROM ci_notifications WHERE subscription_id=?1", [other["id"].as_str().unwrap()]).unwrap();
    assert!(s.ci_flush_notifications().unwrap());
    assert_eq!(ci(&s, "b").len(), 2, "told again, as before");
    assert!(ci(&s, "a").is_empty());
}

#[test]
fn a_subscription_per_head_hears_once_that_its_prs_head_moved_on() {
    let (_dir, s) = setup();
    let w = subscribe_as(&s, "a", "head", Some(HEAD_SETTLED), 7)["watchId"].as_str().unwrap().to_owned();
    subscribe_as(&s, "b", "each", None, 7);
    for _ in 0..2 {
        s.ci_observe(&w, Ok(seen(vec![named(1, "CI", 1, "in_progress", Value::Null)], Some("b".repeat(40))))).unwrap();
    }
    let told = ci(&s, "a");
    assert_eq!(told.len(), 1, "once: {told:?}");
    assert_eq!((told[0]["metadata"]["status"].clone(), told[0]["metadata"]["currentHeadSha"].clone()), (json!("head_changed"), json!("b".repeat(40))));
    assert!(told[0]["body"].as_str().unwrap().contains(&format!("expectedSha {}", "b".repeat(40))));
    assert!(ci(&s, "b").is_empty(), "a subscription per run hears nothing of it, as before");
    // Its own commit's run still tells it when the commit settles.
    s.ci_observe(&w, Ok(seen(vec![named(1, "CI", 1, "completed", json!("success"))], Some("b".repeat(40))))).unwrap();
    assert_eq!(ci(&s, "a")[1]["metadata"]["status"], "passed");
}

#[test]
fn a_subscription_per_head_hears_once_when_no_run_came_in_ten_minutes() {
    let (_dir, s) = setup();
    let head = subscribe_as(&s, "a", "head", Some(HEAD_SETTLED), 7);
    let w = head["watchId"].as_str().unwrap().to_owned();
    subscribe_as(&s, "b", "each", None, 7);
    let observe = || { s.ci_observe(&w, Ok(seen(vec![], Some("a".repeat(40))))).unwrap(); };
    observe();
    assert!(ci(&s, "a").is_empty(), "not yet ten minutes");
    let then = (chrono::Utc::now() - chrono::Duration::seconds(NO_RUN_SECONDS + 60)).to_rfc3339();
    s.db.write().unwrap().execute("UPDATE ci_subscriptions SET data=json_set(data,'$.createdAt',?1)", [then]).unwrap();
    observe();
    observe();
    let told = ci(&s, "a");
    assert_eq!(told.len(), 1, "once: {told:?}");
    assert_eq!(told[0]["metadata"]["status"], "no_run_yet");
    assert!(told[0]["body"].as_str().unwrap().contains("10 minutes"), "{}", told[0]["body"]);
    assert!(ci(&s, "b").is_empty(), "a subscription per run hears nothing of it, as before");
}

/// notify is each_run or head_settled; a renewal without it keeps the
/// subscription's choice (Core's delivery renews without it), one with it
/// changes it.
#[test]
fn a_renewal_without_notify_keeps_the_subscriptions_choice() {
    let (_dir, s) = setup();
    let head = subscribe_as(&s, "a", "head", Some(HEAD_SETTLED), 7);
    assert_eq!(notify_of(&s, &head), json!(HEAD_SETTLED));
    let renewed = subscribe_as(&s, "a", "renew", None, 7);
    assert_eq!((renewed["id"].clone(), notify_of(&s, &renewed)), (head["id"].clone(), json!(HEAD_SETTLED)));
    let back = subscribe_as(&s, "a", "back", Some(EACH_RUN), 7);
    assert_eq!(notify_of(&s, &back), json!(EACH_RUN));
    let mut wrong = input("wrong");
    wrong.notify = Some("each_head".into());
    let refused = s.ci_subscribe(Some("a"), wrong, crate::github::client::Repository { id: 123, full_name: "o/r".into() }, "pull", 7)
        .unwrap_err().to_string();
    assert!(refused.starts_with("invalid_input: notify is each_run or head_settled"), "{refused}");
}

fn data_of(s: &Store, subscription: &Value) -> Value {
    let raw: String = s.db.read().unwrap()
        .query_row("SELECT data FROM ci_subscriptions WHERE id=?1", [subscription["id"].as_str().unwrap()], |r| r.get(0)).unwrap();
    serde_json::from_str(&raw).unwrap()
}

/// Lead 13363: an active subscription per head renewed with a new requestId
/// (Core's delivery renews without notify; an Agent may send the same
/// notify) keeps the notices it gave. Told once that its PR's head moved on,
/// renewed, read again: still once.
#[test]
fn a_renewal_after_the_head_notice_is_not_told_it_again() {
    let (_dir, s) = setup();
    let head = subscribe_as(&s, "a", "head", Some(HEAD_SETTLED), 7);
    let w = head["watchId"].as_str().unwrap().to_owned();
    let moved = || { s.ci_observe(&w, Ok(seen(vec![named(1, "CI", 1, "in_progress", Value::Null)], Some("b".repeat(40))))).unwrap(); };
    moved();
    assert_eq!(ci(&s, "a").len(), 1);
    let noticed = data_of(&s, &head);
    assert!(noticed["headNoticeId"].is_string(), "{noticed}");
    for (request, notify) in [("renew", None), ("renew-same", Some(HEAD_SETTLED))] {
        let renewed = subscribe_as(&s, "a", request, notify, 7);
        assert_eq!(renewed["id"], head["id"], "{request}: the same subscription");
        let kept = data_of(&s, &renewed);
        assert_eq!((kept["headNoticeId"].clone(), kept["createdAt"].clone()), (noticed["headNoticeId"].clone(), noticed["createdAt"].clone()),
            "{request}: {kept}");
        moved();
        s.ci_flush_notifications().unwrap();
        assert_eq!(ci(&s, "a").len(), 1, "{request}: still once");
    }
}

/// Lead 13363: renewed within the ten minutes, the no-run notice still comes
/// ten minutes after the subscription began, and once; an explicit change
/// of notify starts that choice afresh, as before.
#[test]
fn a_renewal_within_ten_minutes_does_not_put_off_the_no_run_notice() {
    let (_dir, s) = setup();
    let head = subscribe_as(&s, "a", "head", Some(HEAD_SETTLED), 7);
    let w = head["watchId"].as_str().unwrap().to_owned();
    let observe = || { s.ci_observe(&w, Ok(seen(vec![], Some("a".repeat(40))))).unwrap(); };
    // It began eleven minutes ago, unread since; renewed now, before any read.
    let began = (chrono::Utc::now() - chrono::Duration::seconds(NO_RUN_SECONDS + 60)).to_rfc3339();
    s.db.write().unwrap().execute("UPDATE ci_subscriptions SET data=json_set(data,'$.createdAt',?1)", [&began]).unwrap();
    let renewed = subscribe_as(&s, "a", "renew", None, 7);
    assert_eq!(data_of(&s, &renewed)["createdAt"], json!(began), "the renewal keeps when it began");
    observe();
    let told = ci(&s, "a");
    assert_eq!(told.len(), 1, "told ten minutes after it began, not after the renewal: {told:?}");
    assert_eq!(told[0]["metadata"]["status"], "no_run_yet");
    subscribe_as(&s, "a", "renew-again", None, 7);
    observe();
    assert_eq!(ci(&s, "a").len(), 1, "still once");

    // An explicit change of notify starts it afresh: back per head, its ten minutes start again.
    subscribe_as(&s, "a", "per-run", Some(EACH_RUN), 7);
    let again = subscribe_as(&s, "a", "per-head", Some(HEAD_SETTLED), 7);
    let fresh = data_of(&s, &again);
    assert!(fresh["noRunYetNoticeId"].is_null() && fresh["createdAt"] != json!(began), "{fresh}");
    observe();
    assert_eq!(ci(&s, "a").len(), 1, "not ten minutes since the new choice");
}
