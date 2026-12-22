//! Choosing a reviewer from a review order (YN-291): which candidates can
//! review, the order's own sequence over executor routing's evaluation, and
//! which reviewer a following round keeps. Synthetic candidates and
//! readings; no account, credential or model.
use super::*;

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

