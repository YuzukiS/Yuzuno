//! Choosing a reviewer from a review order (YN-291): which candidates can
//! review, the order's own sequence over executor routing's evaluation, and
//! which reviewer a following round keeps. Synthetic candidates and
//! readings; no account, credential or model.
use super::*;
use crate::pr_review::{order, settings::{Settings, Spec}, tests::review_lab::{self, lab}};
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
        (candidate("codex", "", home.clone()), ("usable", "codexSol")),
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

#[tokio::test]
async fn a_following_round_keeps_its_parents_reviewer_or_is_refused() {
    let lab = lab();
    lab.policy(vec![review_lab::claude("c-claude", "Claude Opus"), review_lab::codex_home("c-home", "Codex work")]);
    let fixed = Spec::Fixed(Settings { harness: "claude".into(), model: "opus".into() }, "workspace");
    let work = super::super::reviewer::codex_fingerprint(&review_lab::work_account()).unwrap();
    let account = |kind: &str| match kind {
        "codexHome" => json!({"kind": kind, "id": "work", "identity": work}),
        _ => json!({"kind": kind}),
    };
    let by_order = |candidate: &str, kind: &str, harness: &str, model: &str| json!({"round": 1, "requestedHarness": harness, "requestedModel": model,
        "reviewRoute": {"source": "workspace"}, "attempts": [{"candidateId": candidate, "account": account(kind)}]});
    let by_fixed = json!({"round": 1, "requestedHarness": "claude", "requestedModel": "opus"});
    // Fixed as before: the settings, no choice.
    let (settings, choice) = follow(&lab.ws, &fixed, &by_fixed).await.unwrap();
    assert_eq!(settings, json!({"harness": "claude", "model": "opus"}));
    assert!(choice.is_none());
    // A fixed reviewer after an order's login round: the same, compared by admit.
    assert!(follow(&lab.ws, &fixed, &by_order("c-claude", "login", "claude", "opus")).await.unwrap().1.is_none());
    // After an order's Codex home round: refused, never on the host's login instead.
    let error = follow(&lab.ws, &fixed, &by_order("c-home", "codexHome", "codex", super::super::MODEL)).await.err().unwrap().to_string();
    assert!(error.contains("Codex home"), "{error}");
    // An order: its parent's own candidate, still on there.
    let spec = Spec::Order(order_of(&[("c-claude", true), ("c-home", true)], 2), "workspace");
    let (settings, choice) = follow(&lab.ws, &spec, &by_order("c-home", "codexHome", "codex", super::super::MODEL)).await.unwrap();
    assert_eq!(settings, json!({"harness": "codex", "model": super::super::MODEL}));
    let choice = choice.unwrap();
    assert_eq!(choice.chosen.candidate["id"], "c-home");
    assert_eq!(choice.route["items"].as_array().unwrap().len(), 1, "judged alone, never the next one");
    assert_eq!(choice.route["orderVersion"], 2);
    // Off there, gone, or another harness now: refused.
    let off = Spec::Order(order_of(&[("c-claude", true), ("c-home", false)], 2), "workspace");
    assert!(follow(&lab.ws, &off, &by_order("c-home", "codexHome", "codex", super::super::MODEL)).await.is_err());
    let gone = Spec::Order(order_of(&[("c-claude", true)], 2), "workspace");
    assert!(follow(&lab.ws, &gone, &by_order("c-home", "codexHome", "codex", super::super::MODEL)).await.is_err());
    assert!(follow(&lab.ws, &spec, &by_order("c-claude", "login", "claude", "sonnet")).await.err().unwrap().to_string().contains("another harness or model"));
    // A fixed reviewer's parent under an order: refused.
    assert!(follow(&lab.ws, &spec, &by_fixed).await.err().unwrap().to_string().contains("fixed reviewer"));
    // Its Codex home now signed in to another account, still a ChatGPT
    // subscription: refused, never reviewed as another account.
    lab.account(Some("work"), review_lab::subscription("user-other", "other@example.test"));
    let error = follow(&lab.ws, &spec, &by_order("c-home", "codexHome", "codex", super::super::MODEL)).await.err().unwrap().to_string();
    assert!(error.contains("another login, Codex home or account"), "{error}");
    // Its candidate now bound to another home: the same.
    lab.account(Some("work"), review_lab::work_account());
    let mut moved = by_order("c-home", "codexHome", "codex", super::super::MODEL);
    moved["attempts"][0]["account"]["id"] = json!("personal");
    assert!(follow(&lab.ws, &spec, &moved).await.err().unwrap().to_string().contains("another login, Codex home or account"));
    // Its candidate can't review now: refused, never another one.
    lab.policy(vec![review_lab::claude("c-claude", "Claude Opus")]);
    let error = follow(&lab.ws, &spec, &by_order("c-home", "codexHome", "codex", super::super::MODEL)).await.err().unwrap().to_string();
    assert!(error.contains("can't review now"), "{error}");
}

/// The identity of the reviewer a round was given, as the fake Codex read it.
fn identity(answer: &Value) -> String {
    super::super::reviewer::codex_fingerprint(answer).unwrap()
}

/// A Codex reviewer is chosen with the identity its account names now, as a
/// fingerprint; one whose identity can't be confirmed is left out with why,
/// and the next one judged. Codex is only asked `account/read`.
#[tokio::test]
async fn a_codex_reviewer_is_chosen_only_with_an_identity_codex_names() {
    let lab = lab();
    lab.policy(vec![review_lab::codex_home("c-home", "Codex work"), review_lab::codex("c-codex", "Codex login"),
        review_lab::claude("c-claude", "Claude Opus")]);
    let order = order_of(&[("c-home", true), ("c-codex", true), ("c-claude", true)], 1);
    let choice = choose(&lab.ws, &order, "workspace", &[]).await.unwrap();
    assert_eq!((choice.chosen.account["kind"].as_str(), choice.chosen.account["id"].as_str()), (Some("codexHome"), Some("work")));
    assert_eq!(choice.chosen.account["identity"], identity(&review_lab::work_account()));
    assert_ne!(identity(&review_lab::work_account()), identity(&review_lab::login_account()));
    let kept = serde_json::to_string(&json!([choice.route, choice.chosen.attempt(1)])).unwrap();
    assert!(!kept.contains("work@example.test") && !kept.contains("user-work"), "no email or user ID is kept: {kept}");
    // The same account read again has the same identity; a case or space
    // change of its email is the same account.
    let again = review_lab::subscription("user-work", "  Work@Example.TEST ");
    assert_eq!(identity(&again), identity(&review_lab::work_account()));
    // Each case its home can't be confirmed in: left out with why, and the
    // next reviewer of the order chosen, on the host's own login.
    let cases = [
        (json!({"account": {"type": "chatgpt", "planType": "plus"}, "userId": null}), "identityUnconfirmed"),
        (json!({"account": {"type": "apiKey"}, "userId": "user-work"}), "notSubscription"),
        (json!({"account": null, "userId": null, "requiresOpenaiAuth": true}), "notSignedIn"),
        (json!("not an answer"), "notSignedIn"),
    ];
    for (answer, code) in cases {
        lab.account(Some("work"), answer.clone());
        let choice = choose(&lab.ws, &order, "workspace", &[]).await.unwrap();
        assert_eq!(choice.chosen.candidate["id"], "c-codex", "{answer}");
        assert_eq!(choice.chosen.account, json!({"kind": "login", "identity": identity(&review_lab::login_account())}));
        let row = &choice.route["record"]["candidates"][0];
        assert_eq!((row["id"].as_str(), row["state"].as_str(), row["reasons"][0]["code"].as_str()), (Some("c-home"), Some("skipped"), Some(code)), "{answer}");
    }
    // A home no longer listed: the same, never the host's login in its place.
    lab.account(Some("work"), review_lab::work_account());
    lab.ws.store.save_codex_homes(&[]).unwrap();
    let choice = choose(&lab.ws, &order, "workspace", &[]).await.unwrap();
    assert_eq!(choice.route["record"]["candidates"][0]["reasons"][0]["code"], "homeMissing");
    assert_eq!(choice.chosen.candidate["id"], "c-codex");
    // Neither Codex confirmed: Claude, whose login keeps no identity.
    lab.account(None, json!({"account": {"type": "chatgpt"}, "userId": ""}));
    let choice = choose(&lab.ws, &order, "workspace", &[]).await.unwrap();
    assert_eq!(choice.chosen.account, json!({"kind": "login"}));
    assert_eq!(choice.route["record"]["candidates"][1]["reasons"][0]["code"], "identityUnconfirmed");
    // Nobody left: refused, and the refusal says why.
    let error = choose(&lab.ws, &order_of(&[("c-home", true), ("c-codex", true)], 1), "workspace", &[]).await.err().unwrap().to_string();
    assert!(error.contains("this version can't confirm its identity") && error.contains("No review was started."), "{error}");
    // Codex was only ever asked to start and read its account.
    let methods: std::collections::BTreeSet<String> = lab.codex_requests().iter().map(|r| r["method"].as_str().unwrap().to_owned()).collect();
    assert_eq!(methods, std::collections::BTreeSet::from(["account/read", "initialize", "initialized"].map(String::from)));
}

/// A takeover's next Codex reviewer is confirmed the same way.
#[tokio::test]
async fn a_takeovers_next_codex_reviewer_is_confirmed_before_it_is_given_the_round() {
    let lab = lab();
    lab.policy(vec![review_lab::claude("c-claude", "Claude Opus"), review_lab::codex_home("c-home", "Codex work"),
        review_lab::codex("c-codex", "Codex login")]);
    let route = choose(&lab.ws, &order_of(&[("c-claude", true), ("c-home", true), ("c-codex", true)], 1), "workspace", &[]).await.unwrap().route;
    let (_, next_one) = next(&lab.ws, &route, &["c-claude".into()]).await.unwrap();
    assert_eq!(next_one.unwrap().account["identity"], identity(&review_lab::work_account()));
    lab.account(Some("work"), json!({"account": {"type": "chatgpt"}}));
    let (record, next_one) = next(&lab.ws, &route, &["c-claude".into()]).await.unwrap();
    assert_eq!(next_one.unwrap().candidate["id"], "c-codex");
    let states: Vec<(&str, &str)> = record["candidates"].as_array().unwrap().iter().map(|r| (r["id"].as_str().unwrap(), r["state"].as_str().unwrap())).collect();
    assert_eq!(states, vec![("c-claude", "failed"), ("c-home", "skipped"), ("c-codex", "chosen")]);
}

/// Dev Lead #15293's own case: the home's Codex is still signed in to a
/// ChatGPT subscription, but to another account than the one its round was
/// given. The attempt stops at `account/read`, before anything of the PR,
/// with step identity_mismatch: no thread or turn is started, and no other
/// home or the host's login is tried in its place.
#[tokio::test]
async fn an_attempt_whose_codex_account_is_another_subscription_sends_no_prompt() {
    use crate::rpc::Rpc;
    let lab = lab();
    lab.policy(vec![review_lab::codex_home("c-home", "Codex work")]);
    let order = lab.order(order::KEY, true, false, &[("c-home", true)]);
    let choice = choose(&lab.ws, &order, "workspace", &[]).await.unwrap();
    let (run, created) = lab.ws.store.create_pr_review_with(None, &review_lab::start(&lab.task, "first"), "r1", Some(&choice)).unwrap();
    assert!(created);
    let before = lab.codex_requests().len();
    let attempt = |answer: Value| {
        let mut run = run.clone();
        let lab = &lab;
        async move {
            lab.account(Some("work"), answer);
            let env = vec![("CODEX_HOME".to_owned(), crate::routing_keys::Secret::new(lab.home()))];
            let (tx, _rx) = tokio::sync::mpsc::channel::<Value>(32);
            let rpc = Rpc::spawn_env(&lab.ws.program, &[], &env, tx).await.unwrap();
            rpc.initialize().await.unwrap();
            let outcome = super::super::reviewer::confirm_account(&rpc, &mut run).await;
            let _ = rpc.close_and_wait().await;
            (outcome, run)
        }
    };
    let (outcome, run) = attempt(review_lab::subscription("user-other", "other@example.test")).await;
    let error = outcome.err().unwrap().to_string();
    assert!(error.contains("another account than the one its round was given"), "{error}");
    assert_eq!(run["attempts"][0]["step"], "identity_mismatch");
    let failure = super::super::takeover::classify(&run["attempts"][0], "");
    assert_eq!((failure["class"].as_str(), failure["code"].as_str()), (Some("before_prompt"), Some("identity_mismatch")));
    let sent: Vec<Value> = lab.codex_requests().split_off(before);
    assert_eq!(sent.iter().map(|r| r["method"].as_str().unwrap()).collect::<Vec<_>>(), vec!["initialize", "initialized", "account/read"]);
    assert!(sent.iter().all(|r| r["home"] == lab.home().as_str()), "only its own home: {sent:?}");
    // Codex naming no account: the same, as identity_unconfirmed.
    let (outcome, run) = attempt(json!({"account": {"type": "chatgpt"}, "userId": null})).await;
    assert!(outcome.is_err());
    assert_eq!(run["attempts"][0]["step"], "identity_unconfirmed");
    // The account its round was given: it goes on.
    let (outcome, run) = attempt(review_lab::work_account()).await;
    assert!(outcome.is_ok(), "{outcome:?}");
    assert_eq!(run["attempts"][0]["step"], "account_unreadable", "the step it was in, never reached as a failure");
    // A round that fixed no identity confirms none.
    let mut bare = run.clone();
    bare["attempts"][0]["account"] = json!({"kind": "codexHome", "id": "work"});
    let (tx, _rx) = tokio::sync::mpsc::channel::<Value>(32);
    let env = vec![("CODEX_HOME".to_owned(), crate::routing_keys::Secret::new(lab.home()))];
    let rpc = Rpc::spawn_env(&lab.ws.program, &[], &env, tx).await.unwrap();
    rpc.initialize().await.unwrap();
    assert!(super::super::reviewer::confirm_account(&rpc, &mut bare).await.is_err());
    assert_eq!(bare["attempts"][0]["step"], "identity_unconfirmed");
    let _ = rpc.close_and_wait().await;
}

/// Dev Lead #15299: a round that follows an order's round reviewed by the
/// host's own Codex login, once the task is back on a fixed reviewer. The
/// host now signed in to another account, or to one Codex can't name, the
/// round is refused before it exists and the user is told to start a new
/// full review; the same account follows, and its attempt confirms it again
/// before the prompt (`parentAccount`). A round that was a fixed reviewer's
/// from the start follows as before, without reading any account.
#[tokio::test]
async fn a_fixed_reviewer_after_an_orders_codex_login_round_keeps_its_account() {
    use crate::rpc::Rpc;
    let lab = lab();
    lab.policy(vec![review_lab::codex("c-codex", "Codex login")]);
    let choice = choose(&lab.ws, &order_of(&[("c-codex", true)], 1), "workspace", &[]).await.unwrap();
    let login = identity(&review_lab::login_account());
    assert_eq!(choice.chosen.account, json!({"kind": "login", "identity": login}));
    let parent = json!({"id": "r1", "round": 1, "requestedHarness": choice.chosen.harness, "requestedModel": choice.chosen.model,
        "reviewRoute": choice.route, "attempts": [choice.chosen.attempt(1)]});
    let kept = super::followed_account(&parent).unwrap();
    assert_eq!(kept, json!({"kind": "login", "identity": login}));
    let fixed = Spec::Fixed(Settings { harness: "codex".into(), model: super::super::MODEL.into() }, "workspace");
    // The same account: it follows, with the settings and no choice.
    let (settings, chosen) = follow(&lab.ws, &fixed, &parent).await.unwrap();
    assert_eq!(settings, json!({"harness": "codex", "model": super::super::MODEL}));
    assert!(chosen.is_none());
    // Another subscription, none, or one Codex doesn't name: refused.
    for answer in [review_lab::subscription("user-other", "other@example.test"), json!({"account": null, "userId": null}),
        json!({"account": {"type": "chatgpt"}, "userId": null}), json!({"account": {"type": "apiKey"}, "userId": "user-login"})] {
        lab.account(None, answer.clone());
        let error = follow(&lab.ws, &fixed, &parent).await.err().unwrap().to_string();
        assert!(error.contains("no longer signed in to") && error.contains("Start a new full review instead"), "{answer}: {error}");
    }
    // Dev Lead #15303: the fixed incremental round that kept it passes it on
    // to its own continuation, which is checked the same way.
    let incremental = json!({"id": "r2", "round": 2, "kind": "incremental", "requestedHarness": "codex", "requestedModel": super::super::MODEL,
        "previousReviewId": "r1", "parentAccount": kept});
    assert_eq!(super::followed_account(&incremental), Some(kept.clone()));
    let error = follow(&lab.ws, &fixed, &incremental).await.err().unwrap().to_string();
    assert!(error.contains("Start a new full review instead"), "{error}");
    lab.account(None, review_lab::login_account());
    assert!(follow(&lab.ws, &fixed, &incremental).await.unwrap().1.is_none());
    lab.account(None, review_lab::subscription("user-other", "other@example.test"));
    assert!(follow(&lab.ws, &fixed, &incremental).await.is_err());
    // A fixed reviewer's round from the start, or an order's Claude login
    // round, which fixes no identity: as before, and no account is read.
    let before = lab.codex_requests().len();
    let by_fixed = json!({"id": "r1", "round": 1, "requestedHarness": "codex", "requestedModel": super::super::MODEL});
    assert!(super::followed_account(&by_fixed).is_none());
    assert!(follow(&lab.ws, &fixed, &by_fixed).await.unwrap().1.is_none());
    let mut by_claude = parent.clone();
    by_claude["attempts"][0]["account"] = json!({"kind": "login"});
    assert!(super::followed_account(&by_claude).is_none());
    assert!(follow(&lab.ws, &fixed, &by_claude).await.is_ok());
    assert_eq!(lab.codex_requests().len(), before, "no Codex was started for them");
    // The following round's own attempt: the host's login read again in its
    // process before the prompt, refused as another account.
    let child = json!({"id": "r2", "round": 2, "kind": "continuation", "parentAccount": kept});
    assert!(super::super::reviewer::confirms_account(&child));
    assert!(!super::super::reviewer::confirms_account(&by_fixed));
    let attempt = |answer: Value| {
        let mut run = child.clone();
        let lab = &lab;
        async move {
            lab.account(None, answer);
            let (tx, _rx) = tokio::sync::mpsc::channel::<Value>(32);
            let rpc = Rpc::spawn_env(&lab.ws.program, &[], &[], tx).await.unwrap();
            rpc.initialize().await.unwrap();
            let outcome = super::super::reviewer::confirm_account(&rpc, &mut run).await;
            let _ = rpc.close_and_wait().await;
            outcome
        }
    };
    let before = lab.codex_requests().len();
    let error = attempt(review_lab::subscription("user-other", "other@example.test")).await.err().unwrap().to_string();
    assert!(error.contains("another account than the one its round was given"), "{error}");
    assert!(attempt(json!({"account": {"type": "chatgpt"}, "userId": null})).await.is_err());
    assert!(attempt(review_lab::login_account()).await.is_ok());
    let sent: Vec<Value> = lab.codex_requests().split_off(before);
    assert!(sent.iter().all(|r| ["initialize", "initialized", "account/read"].contains(&r["method"].as_str().unwrap()) && r["home"].is_null()),
        "only its account, on the host's login: {sent:?}");
}
