//! Choosing a reviewer from a review order (YN-291): which candidates can
//! review, the order's own sequence over executor routing's evaluation, and
//! which reviewer a following round keeps. Synthetic candidates and
//! readings; no account, credential or model.
use super::*;
use crate::pr_review::{order, tests::review_lab::{self, lab}};
use crate::routing_policy::evaluate::Gathered;
use crate::routing_readings::DaySpend;
use chrono::TimeZone;

fn candidate(harness: &str, model: &str, credential: Value) -> Value {
    json!({"id": "c", "label": "C", "enabled": true, "harness": harness, "model": model, "credential": credential, "conditions": []})
}

fn login() -> Value {
    json!({"kind": "login"})
}

fn verdict(c: &Value) -> (&'static str, &'static str) {
    let e = eligibility(c);
    (e.state, e.code)
}

#[test]
fn only_a_subscription_login_or_a_listed_codex_home_on_this_host_can_review() {
    let pool = json!({"kind": "pool", "manager": "cswap", "accounts": "all"});
    let key = json!({"kind": "apiKey", "keyId": "deepseek"});
    let home = json!({"kind": "codexHome", "id": "work"});
    let cases = [
        (candidate("claude", "opus", login()), ("usable", "usable")),
        (candidate("claude", "", login()), ("blocked", "claudeModelMissing")),
        (candidate("codex", "", login()), ("usable", "codexSol")),
        (candidate("codex", super::super::MODEL, login()), ("usable", "usable")),
        (candidate("codex", "gpt-test", login()), ("blocked", "codexModel")),
        (candidate("codex", "", home.clone()), ("blocked", "codexHome")),
        (candidate("claude", "opus", pool), ("blocked", "pool")),
        (candidate("claude", "opus", key.clone()), ("blocked", "apiKey")),
        (candidate("codex", "", key.clone()), ("blocked", "apiKey")),
        (candidate("opencode", "deepseek/deepseek-flash", key), ("blocked", "harness")),
        (candidate("dsh", "", login()), ("blocked", "harness")),
        (candidate("claude", "opus", json!({"kind": "later"})), ("skipped", "unknownCredential")),
    ];
    for (c, expected) in cases {
        assert_eq!(verdict(&c), expected, "{c}");
    }
    // A machine condition that leaves this Core host out; one that lists it.
    let mut elsewhere = candidate("codex", "", login());
    elsewhere["conditions"] = json!([{"kind": "machine", "machines": ["mac-mini"]}]);
    assert_eq!(verdict(&elsewhere), ("skipped", "notLocal"));
    elsewhere["conditions"] = json!([{"kind": "machine", "machines": ["mac-mini", "local"]}]);
    assert_eq!(verdict(&elsewhere), ("usable", "codexSol"));
    // Execution's own switch is not the review's.
    let mut off = candidate("claude", "opus", login());
    off["enabled"] = json!(false);
    assert_eq!(verdict(&off), ("usable", "usable"));
    // Every refusal says why, in both languages.
    let e = eligibility(&candidate("claude", "opus", json!({"kind": "pool"})));
    assert!(!e.message.is_empty() && !e.message_zh.is_empty());
    // Dev Lead #15286: a claude-swap account says it can't be confirmed.
    assert!(e.message_zh.contains("这一版无法确认该账号身份") && e.message.contains("can't confirm this account's identity"), "{}", e.message_zh);
}

#[test]
fn the_candidates_view_marks_each_one_for_review() {
    let policy = json!({"candidates": [candidate("claude", "opus", login()), {"id": "k", "harness": "opencode", "credential": {"kind": "apiKey"}}]});
    let rows = candidates_view(&policy);
    assert_eq!(rows[0]["review"]["state"], "usable");
    assert_eq!((rows[1]["review"]["state"].as_str(), rows[1]["review"]["code"].as_str()), (Some("blocked"), Some("harness")));
    assert!(rows[1]["review"]["messageZh"].is_string());
}

fn gathered(codex_week: Option<f64>) -> Gathered {
    let codex = codex_week.map(|left| vec![json!({"home": "login", "source": "codex", "stale": false, "observedAt": "x",
        "week": {"leftPct": left, "resetsAt": "2026-12-05T00:00:00+00:00"}})]).unwrap_or_default();
    Gathered { keys: vec![], codex_homes: vec!["work".into()], spend: DaySpend { day: "2026-12-01".into(), total_usd: 0.0, by_key: Default::default() },
        cswap: Value::Null, codex, machines: vec![] }
}

/// 2026-12-01, a Tuesday, at 02:00 UTC.
fn tuesday() -> chrono::DateTime<chrono::Utc> {
    chrono::Utc.with_ymd_and_hms(2026, 12, 1, 2, 0, 0).unwrap()
}

fn item(id: &str, enabled: bool, c: Option<Value>) -> Value {
    json!({"id": id, "enabled": enabled, "candidate": c})
}

fn named(id: &str, harness: &str, model: &str, credential: Value, conditions: Value) -> Value {
    json!({"id": id, "label": id, "enabled": true, "harness": harness, "model": model, "credential": credential, "conditions": conditions})
}

fn judge(items: &[Value], g: &Gathered, exclude: &[String]) -> (Vec<(String, String, String)>, Option<Chosen>) {
    let assume = Assume::default();
    let inputs = g.inputs(tuesday(), Some("local"), exclude, None, None, &assume);
    let (record, chosen) = evaluate_items(items, 4, &inputs);
    assert_eq!(record["policyVersion"], 4);
    let rows = record["candidates"].as_array().unwrap().iter().map(|r| (r["id"].as_str().unwrap().to_owned(), r["state"].as_str().unwrap().to_owned(),
        r["reasons"][0]["code"].as_str().unwrap_or_default().to_owned())).collect();
    (rows, chosen)
}

fn row(id: &str, state: &str, code: &str) -> (String, String, String) {
    (id.into(), state.into(), code.into())
}

#[test]
fn the_review_order_decides_the_sequence_and_each_row_says_why() {
    let claude = named("c-claude", "claude", "opus", login(), json!([]));
    let mut quiet = named("c-off", "codex", "", login(), json!([]));
    quiet["enabled"] = json!(false);
    let tiers = {
        let mut c = named("c-tiers", "codex", "", login(), json!([]));
        c["tiers"] = json!(["deep"]);
        c
    };
    let items = [
        item("c-gone", true, None),
        item("c-claude", false, Some(claude.clone())),
        item("c-pool", true, Some(named("c-pool", "claude", "opus", json!({"kind": "pool", "manager": "cswap", "accounts": "all"}), json!([])))),
        item("c-off", true, Some(quiet)),
        item("c-tiers", true, Some(tiers)),
    ];
    let (rows, chosen) = judge(&items, &gathered(None), &[]);
    assert_eq!(rows, vec![row("c-gone", "skipped", "deleted"), row("c-claude", "off", "reviewOff"), row("c-pool", "blocked", "pool"),
        row("c-off", "chosen", ""), row("c-tiers", "notTried", "")]);
    let chosen = chosen.unwrap();
    assert_eq!((chosen.harness.as_str(), chosen.model.as_str()), ("codex", super::super::MODEL), "execution's switch off still reviews");
    assert_eq!(chosen.account, json!({"kind": "login"}));
    // Further down the order; its tiers don't matter here.
    let (rows, chosen) = judge(&items[..3].iter().cloned().chain([items[4].clone()]).collect::<Vec<_>>(), &gathered(None), &[]);
    assert_eq!(rows.last().unwrap(), &row("c-tiers", "chosen", ""));
    assert_eq!(chosen.unwrap().candidate["id"], "c-tiers");
    // A reviewer that already failed this round is not tried again.
    let (rows, chosen) = judge(&[item("c-claude", true, Some(claude))], &gathered(None), &["c-claude".into()]);
    assert_eq!(rows, vec![row("c-claude", "failed", "failedBefore")]);
    assert!(chosen.is_none());
}

#[test]
fn a_reviewers_conditions_are_judged_as_executor_routings() {
    let week = json!([{"kind": "quota", "weekLeftPct": 30}]);
    let low = named("c-low", "codex", "", login(), week.clone());
    let claude = named("c-claude", "claude", "opus", login(), json!([]));
    // A week below the condition passes to the next reviewer.
    let (rows, chosen) = judge(&[item("c-low", true, Some(low.clone())), item("c-claude", true, Some(claude.clone()))], &gathered(Some(10.0)), &[]);
    assert_eq!((rows[0].1.as_str(), rows[0].2.as_str()), ("skipped", "quotaLow"));
    assert_eq!(chosen.unwrap().harness, "claude");
    let (_, chosen) = judge(&[item("c-low", true, Some(low.clone())), item("c-claude", true, Some(claude.clone()))], &gathered(Some(80.0)), &[]);
    assert_eq!(chosen.unwrap().harness, "codex");
    // No reading: unknown, skipped by default and taken with `pass`.
    let (rows, chosen) = judge(&[item("c-low", true, Some(low.clone()))], &gathered(None), &[]);
    assert_eq!((rows[0].1.as_str(), rows[0].2.as_str()), ("unknown", "quotaUnknown"));
    assert!(chosen.is_none());
    let mut passing = low;
    passing["unknown"] = json!("pass");
    assert!(judge(&[item("c-low", true, Some(passing))], &gathered(None), &[]).1.is_some());
    // A time window it must be outside of, at a time inside it.
    let peak = json!([{"kind": "timeWindow", "inside": false, "minMinutesLeft": 0,
        "schedule": {"timeZone": "UTC", "slots": [{"days": [1, 2, 3, 4, 5], "from": "01:00", "to": "04:00"}]}}]);
    let (rows, chosen) = judge(&[item("c-peak", true, Some(named("c-peak", "codex", "", login(), peak))), item("c-claude", true, Some(claude))], &gathered(None), &[]);
    assert_eq!(rows[0].1, "skipped");
    assert_eq!(chosen.unwrap().harness, "claude");
}

#[test]
fn no_usable_reviewer_says_each_ones_reason_and_starts_nothing() {
    let (record, chosen) = {
        let g = gathered(None);
        let assume = Assume::default();
        let inputs = g.inputs(tuesday(), Some("local"), &[], None, None, &assume);
        evaluate_items(&[item("c-gone", true, None), item("c-key", true, Some(named("c-key", "codex", "", json!({"kind": "apiKey", "keyId": "openai"}), json!([]))))], 4, &inputs)
    };
    assert!(chosen.is_none());
    let said = none_left(&record);
    assert!(said.contains("c-gone (skipped)") && said.contains("c-key (blocked)") && said.ends_with("No review was started."), "{said}");
    let empty = none_left(&json!({"candidates": []}));
    assert!(empty.contains("the order lists no reviewer"), "{empty}");
}

fn order_of(items: &[(&str, bool)], version: i64) -> order::Order {
    order::Order { version, updated_at: None, enabled: true, auto_fallback: false,
        items: items.iter().map(|(id, on)| order::Item { id: (*id).into(), enabled: *on }).collect() }
}

#[tokio::test]
async fn a_round_is_chosen_from_the_order_and_keeps_a_copy_of_it() {
    let lab = lab();
    lab.policy(vec![review_lab::claude("c-claude", "Claude Opus"), review_lab::codex("c-codex", "Codex login")]);
    let choice = choose(&lab.ws, &order_of(&[("c-claude", false), ("c-codex", true)], 3), "project", &[]).await.unwrap();
    assert_eq!(choice.chosen.account["kind"], "login");
    assert_eq!((choice.route["source"].as_str(), choice.route["orderVersion"].as_i64(), choice.route["policyVersion"].as_i64()),
        (Some("project"), Some(3), Some(1)));
    assert_eq!(choice.route["items"][1]["candidate"]["label"], "Codex login", "the candidate as it was then");
    assert_eq!(choice.route["record"]["chosen"], "c-codex");
    let first = choice.chosen.attempt(1);
    assert_eq!((first["n"].as_u64(), first["candidateId"].as_str(), first["label"].as_str()), (Some(1), Some("c-codex"), Some("Codex login")));
    // Nobody usable: refused, with each one's reason.
    let error = choose(&lab.ws, &order_of(&[("c-claude", false), ("c-gone", true)], 3), "workspace", &[]).await.err().unwrap().to_string();
    assert!(error.contains("No reviewer of this task's review order can review now") && error.contains("No review was started."), "{error}");
}

