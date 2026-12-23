//! Subscription quotas (YN-34 S2b), against a stub `cswap` and a stub Codex.
//! Synthetic accounts only; nothing here asks a real service.
use super::*;
use crate::routing_accounts::CodexHome;
use axum::{body::{to_bytes, Body}, http::{Request, StatusCode}};
use std::{fs, os::unix::fs::PermissionsExt, path::Path};
use tower::ServiceExt;

fn script(path: &Path, body: &str) {
    fs::write(path, body).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
}

fn python3() -> Option<std::path::PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).map(|dir| dir.join("python3")).find(|p| p.is_file())
}

#[test]
fn only_an_enabled_policy_that_reads_quotas_needs_them() {
    let claude_pool = json!({"enabled": true, "harness": "claude", "credential": {"kind": "pool"}, "conditions": []});
    let claude_login_quota = json!({"enabled": true, "harness": "claude", "credential": {"kind": "login"}, "conditions": [{"kind": "quota"}]});
    let codex_home_quota = json!({"enabled": true, "harness": "codex", "credential": {"kind": "codexHome"}, "conditions": [{"kind": "quota"}]});
    let codex_home_plain = json!({"enabled": true, "harness": "codex", "credential": {"kind": "codexHome"}, "conditions": []});
    let off = |mut c: Value| { c["enabled"] = json!(false); c };
    for (enabled, candidates, want) in [
        (true, vec![claude_pool.clone()], Needs { cswap: true, codex: false, ..Needs::default() }),
        (true, vec![claude_login_quota.clone(), codex_home_quota.clone()], Needs { cswap: true, codex: true, ..Needs::default() }),
        (true, vec![codex_home_plain.clone()], Needs::default()),
        (true, vec![off(claude_pool.clone()), off(codex_home_quota.clone())], Needs::default()),
        (false, vec![claude_pool, codex_home_quota], Needs::default()),
    ] {
        assert_eq!(needs(&json!({"enabled": enabled, "candidates": candidates})), want, "{enabled} {candidates:?}");
    }
}

#[test]
fn codex_windows_are_taken_by_their_length_and_say_what_is_left() {
    // Only the week is read (YN-60): a 5-hour window, should Codex still give one, is not.
    let limits = json!({"rateLimits": {"limitId": "codex",
        "primary": {"usedPercent": 30, "windowDurationMins": 300, "resetsAt": 1794120000},
        "secondary": {"usedPercent": 85.5, "windowDurationMins": 10080, "resetsAt": 1794500000}}});
    assert_eq!(codex_windows(&limits), json!({
        "week": {"leftPct": 14.5, "resetsAt": "2026-11-12T16:13:20+00:00"}}));
    let week_only = json!({"rateLimits": {"limitId": "codex",
        "primary": {"usedPercent": 100, "windowDurationMins": 10080, "resetsAt": 1794500000}}});
    assert_eq!(codex_windows(&week_only), json!({"week": {"leftPct": 0.0, "resetsAt": "2026-11-12T16:13:20+00:00"}}),
        "a week as Codex's only window, as the user's login gave it on 2026-11-09");
    let by_id = json!({"rateLimitsByLimitId": {"other": {"primary": {"usedPercent": 1}},
        "codex": {"secondary": {"usedPercent": 120, "windowDurationMins": 10080}}}});
    assert_eq!(codex_windows(&by_id), json!({"week": {"leftPct": 0.0, "resetsAt": null}}), "the codex limit, and never below 0");
}

#[test]
fn readings_kept_before_yn60_are_shown_without_their_5_hour_window() {
    let window = json!({"leftPct": 70.0, "resetsAt": "2026-11-08T06:40:00+00:00"});
    let at = "2026-11-09T01:00:00+00:00".to_owned();
    let kept = vec![
        ("codex:login".to_owned(), json!({"fiveHour": window, "week": window}), at.clone()),
        ("cswap".to_owned(), json!({"accounts": [{"number": 1, "fingerprint": "aaaaaaaaaaaaaaaa", "active": true, "source": "cswap",
            "fiveHour": window, "week": window}]}), at.clone()),
    ];
    let (cswap, codex) = view(&kept, DateTime::parse_from_rfc3339(&at).unwrap().with_timezone(&Utc));
    assert_eq!((cswap["accounts"][0].get("fiveHour"), codex[0].get("fiveHour")), (None, None), "{cswap} {codex}");
    assert_eq!((cswap["accounts"][0]["week"].clone(), codex[0]["week"].clone()), (window.clone(), window));
}

#[tokio::test]
async fn a_refresh_keeps_each_accounts_quota_and_the_readings_show_it_without_emails() {
    let Some(python) = python3() else { eprintln!("skipped: no python3 on PATH"); return };
    let dir = tempfile::tempdir().unwrap();
    // A stub Codex: the host's login has 30%/85% used, the listed home 50%/10%.
    let codex = dir.path().join("codex");
    script(&codex, &format!(r#"#!{}
import json, os, sys
home = os.environ.get("CODEX_HOME")
used = (50, 10) if home else (30, 85)
for line in sys.stdin:
    msg = json.loads(line)
    if "id" not in msg:
        continue
    m = msg.get("method")
    if m == "account/read":
        result = {{"account": {{"type": "chatgpt", "email": "person@example.com", "planType": "plus"}}}}
    elif m == "account/rateLimits/read":
        result = {{"rateLimits": {{"limitId": "codex",
            "primary": {{"usedPercent": used[0], "windowDurationMins": 300, "resetsAt": 1794120000}},
            "secondary": {{"usedPercent": used[1], "windowDurationMins": 10080, "resetsAt": 1794500000}}}}}}
    else:
        result = {{}}
    print(json.dumps({{"id": msg["id"], "result": result}}), flush=True)
"#, python.display()));
    let ws = Workspace::new(dir.path().join("data"), "/tmp".into(), codex.display().to_string()).unwrap();
    let home = dir.path().join("codex-work");
    fs::create_dir(&home).unwrap();
    fs::set_permissions(&home, fs::Permissions::from_mode(0o700)).unwrap();
    ws.store.save_codex_homes(&[CodexHome { id: "work".into(), label: "Work".into(), home: home.display().to_string() }]).unwrap();
    // A stub cswap: account 1 at 25% and 16% used, account 2 with no usage.
    fs::write(dir.path().join("list.json"), r#"{"schemaVersion":1,"activeAccountNumber":1,"accounts":[
 {"number":1,"email":"person@example.com","organizationUuid":null,"active":true,"usageStatus":"ok",
  "usage":{"fiveHour":{"pct":25.0,"resetsAt":"2026-11-08T10:00:00Z"},"sevenDay":{"pct":16.0,"resetsAt":"2026-11-12T18:00:00Z"}}},
 {"number":2,"email":"other@example.com","organizationUuid":"org-1","active":false,"usageStatus":"token_expired","usage":null}]}"#).unwrap();
    let cswap = dir.path().join("cswap");
    script(&cswap, &format!("#!/bin/sh\ncat '{}'\n", dir.path().join("list.json").display()));
    ws.store.save_cswap_settings(&crate::routing_accounts::CswapSettings { command: cswap.display().to_string() }).unwrap();

    ws.refresh_quotas(&Needs { cswap: true, codex: true, ..Needs::default() }).await.unwrap();

    let app = crate::server::router(ws.clone(), dir.path().join("assets"));
    let request = Request::builder().uri("/api/routing/readings").header("host", "127.0.0.1:4317").header("x-yuzuno-client", "desktop")
        .body(Body::empty()).unwrap();
    let response = app.oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = String::from_utf8(to_bytes(response.into_body(), 1 << 20).await.unwrap().to_vec()).unwrap();
    assert!(!body.contains('@'), "no email anywhere: {body}");
    let read: Value = serde_json::from_str(&body).unwrap();
    let accounts = read["cswap"]["accounts"].as_array().unwrap();
    assert_eq!((accounts[0]["number"].clone(), accounts[0]["week"]["leftPct"].clone(), accounts[0]["week"]["resetsAt"].clone()),
        (json!(1), json!(84.0), json!("2026-11-12T18:00:00Z")), "what is left, not what is used: {read}");
    assert!(!body.contains("fiveHour"), "no 5-hour window is read (YN-60): {body}");
    assert!(accounts[0].get("unknown").is_none() && accounts[1]["unknown"]["code"] == "usage:token_expired", "{read}");
    assert_eq!((read["cswap"]["stale"].clone(), read["cswap"]["observedAt"].is_string()), (json!(false), true));
    let codex = read["codex"].as_array().unwrap();
    let left = |home: &str| codex.iter().find(|c| c["home"] == home).map(|c| c["week"]["leftPct"].clone());
    assert_eq!(left("login"), Some(json!(15.0)), "the host's own login: {read}");
    assert_eq!(left("work"), Some(json!(90.0)), "the listed home, read in that home: {read}");
    assert!(codex.iter().all(|c| c["source"] == "codex" && c["stale"] == false));

    // A home taken off the list leaves the readings at the next refresh; the host's login stays (#800 R1 P3).
    ws.store.save_codex_homes(&[]).unwrap();
    ws.refresh_quotas(&Needs { cswap: false, codex: true, ..Needs::default() }).await.unwrap();
    let (_, codex) = view(&ws.store.quotas().unwrap(), Utc::now());
    assert_eq!(codex.as_array().unwrap().iter().map(|c| c["home"].clone()).collect::<Vec<_>>(), [json!("login")], "{codex}");

    // claude-swap that cannot be read is kept as unavailable, with its reason.
    ws.store.save_cswap_settings(&crate::routing_accounts::CswapSettings { command: dir.path().join("missing-cswap").display().to_string() }).unwrap();
    ws.refresh_quotas(&Needs { cswap: true, codex: false, ..Needs::default() }).await.unwrap();
    let kept = ws.store.quotas().unwrap();
    let (cswap, _) = view(&kept, Utc::now());
    assert_eq!((cswap["unavailable"]["code"].clone(), cswap["accounts"].clone()), (json!("cswapMissing"), json!([])), "{cswap}");
    assert!(stale(&(Utc::now() - chrono::Duration::seconds(601)).to_rfc3339(), Utc::now()), "over 10 minutes is stale");
}

/// YN-175: a login with a quota condition that limits needs its own login read
/// on each other machine it may run on: every machine without a machine
/// condition, else those its machine conditions all name.
#[test]
fn a_login_with_a_quota_condition_needs_its_machines_own_logins_read() {
    let login = |harness: &str, conditions: Value| json!({"enabled": true, "harness": harness, "credential": {"kind": "login"}, "conditions": conditions});
    let week = json!({"kind": "quota", "weekLeftPct": 20});
    let on = |machines: &[&str]| json!({"kind": "machine", "machines": machines});
    let only = |ids: &[&str]| Machines::Only(ids.iter().map(|s| s.to_string()).collect());
    let read = |candidates: Vec<Value>| {
        let n = needs(&json!({"enabled": true, "candidates": candidates}));
        (n.claude_machines, n.codex_machines)
    };
    assert_eq!(read(vec![login("codex", json!([week]))]), (Machines::None, Machines::All), "no machine condition: any machine");
    assert_eq!(read(vec![login("claude", json!([week, on(&["local", "mac-mini", "lab"]), on(&["mac-mini"])]))]), (only(&["mac-mini"]), Machines::None),
        "the machines every condition names, this host left out");
    assert_eq!(read(vec![login("claude", json!([week, on(&["mac-mini"])])), login("claude", json!([week, on(&["lab"])])),
        login("codex", json!([week, on(&["local"])]))]), (only(&["lab", "mac-mini"]), Machines::None), "two add up; one for this host only reads none there");
    assert_eq!(read(vec![login("claude", json!([week, on(&["mac-mini"])])), login("claude", json!([week]))]), (Machines::All, Machines::None));
    let pool = json!({"enabled": true, "harness": "claude", "credential": {"kind": "pool"}, "conditions": [week]});
    let mut off = login("codex", json!([week]));
    off["enabled"] = json!(false);
    assert_eq!(read(vec![login("claude", json!([{"kind": "quota"}])), pool, off]), (Machines::None, Machines::None),
        "a condition naming no week's share limits nothing; a pool runs here only; one turned off needs nothing");
    let all = Machines::All;
    assert!(all.wants("any") && only(&["a"]).wants("a") && !only(&["a"]).wants("b") && !Machines::None.wants("a"));
}

/// YN-175: what a machine's helper answers becomes a reading of that machine's
/// own logins, named with the machine, in the words this host's readings use.
#[test]
fn a_machines_helper_answer_is_kept_as_its_week_or_why_not_named_with_the_machine() {
    let claude = |answer: Value| machine_claude("Mac mini", &answer);
    assert_eq!(claude(json!({"schemaVersion": 1, "active": {"usageStatus": "ok", "sevenDay": {"pct": 70.0, "resetsAt": "2026-11-12T09:00:00Z"}}})),
        json!({"week": {"leftPct": 30.0, "resetsAt": "2026-11-12T09:00:00Z"}, "source": "cswap"}));
    let code = |part: Value| (part["unknown"]["code"].clone(), part["unknown"]["messageZh"].clone());
    for (answer, want, zh) in [
        (json!({"error": "cswapMissing"}), "cswapMissing", "Mac mini 没装 claude-swap，读不到那台机器上 Claude 登录的额度"),
        (json!({"error": "cswapTimeout", "seconds": 40}), "cswapTimeout", "Mac mini：cswap list 在 40 秒内没有回答"),
        (json!({"error": "cswapError", "type": "auth error!"}), "cswapError", "Mac mini：cswap list 报错：autherror"),
        (json!({"error": "cswapFailed"}), "cswapFailed", "Mac mini：cswap list 没有给出账号列表"),
        (Value::Null, "cswapFailed", "Mac mini：cswap list 没有给出账号列表"),
        (json!({"schemaVersion": 2, "active": {}}), "cswapSchema", "Mac mini：cswap list 的格式版本是 2（Core 读的是 claude-swap 1.0.0 的版本 1）"),
        (json!({"schemaVersion": 1}), "noActiveAccount", "Mac mini 上的 claude-swap 没标出当前登录的账号"),
        (json!({"schemaVersion": 1, "active": {"usageStatus": "token_expired", "sevenDay": null}}), "usage:token_expired",
            "Mac mini：claude-swap 没有当前登录账号的用量（token_expired）"),
    ] {
        assert_eq!(code(claude(answer.clone())), (json!(want), json!(zh)), "{answer}");
    }
    let codex = |answer: Value| machine_codex("Mac mini", &answer);
    let mut week = codex(json!({"signedIn": true, "accountType": "chatgpt",
        "limits": {"rateLimits": {"secondary": {"usedPercent": 88, "windowDurationMins": 10080, "resetsAt": 1794500000}}}}));
    assert_eq!(week.as_object_mut().unwrap().remove("source"), Some(json!("codex")));
    assert_eq!(week, json!({"week": {"leftPct": 12.0, "resetsAt": "2026-11-12T16:13:20+00:00"}}));
    for (answer, want, zh) in [
        (json!({"error": "codexTimeout", "seconds": 15}), "codexTimeout", "Mac mini：Codex 没有及时回答"),
        (json!({"error": "codexMissing"}), "codexMissing", "Mac mini：那里找不到 Codex"),
        (json!({"error": "codexUnreadable"}), "codexUnreadable", "Mac mini：无法向 Codex 读取账号"),
        (json!({"signedIn": true, "accountType": "chatgpt", "error": "limitsUnreadable"}), "limitsUnreadable", "Mac mini：Codex 没有给出额度"),
        (json!({"signedIn": false}), "notSignedIn", "Mac mini：Codex 没有登录"),
        (json!({"signedIn": true, "accountType": "apiKey"}), "notSubscription", "Mac mini：这个 Codex 登录不是 ChatGPT 订阅，没有额度"),
        (Value::Null, "codexUnreadable", "Mac mini：无法向 Codex 读取账号"),
    ] {
        assert_eq!(code(codex(answer.clone())), (json!(want), json!(zh)), "{answer}");
    }
}

/// YN-175: a refresh reads each machine a login may run on through its helper,
/// one request per machine with what it needs, and keeps only usage. A contained
/// machine's Claude is unknown without asking and runs no Codex; a machine that
/// doesn't answer is unknown; one no longer needed leaves the readings.
#[tokio::test]
async fn a_refresh_reads_each_needed_machines_own_logins_there_and_keeps_only_their_usage() {
    use crate::remote::{StandIn, STAND_INS};
    use std::sync::Mutex;
    let dir = tempfile::tempdir().unwrap();
    let ws = Workspace::new(dir.path().join("data"), "/tmp".into(), "codex".into()).unwrap();
    for (id, name, contained) in [("yn175-mac", "Mac mini", false), ("yn175-boxed", "Boxed", true), ("yn175-down", "Down", false), ("yn175-idle", "Idle", false)] {
        ws.store.add_machine(&RemoteMachine { id: id.into(), name: name.into(), target: "tester@192.0.2.20".into(), codex: "/opt/codex/bin/codex".into(),
            contained, ..Default::default() }).unwrap();
    }
    let asked: Arc<Mutex<Vec<(String, Value)>>> = Arc::default();
    {
        let mut stand_ins = STAND_INS.lock().unwrap();
        for id in ["yn175-mac", "yn175-boxed", "yn175-down", "yn175-idle"] {
            let log = asked.clone();
            stand_ins.push((id.into(), StandIn { program: String::new(), answer: Arc::new(move |request| {
                log.lock().unwrap().push((id.to_owned(), request.clone()));
                anyhow::ensure!(id != "yn175-down", "ssh: connect to host 192.0.2.20 port 22: Connection timed out");
                // What the Mac's helper answers, with an email that must not be kept.
                Ok(json!({"cswap": {"schemaVersion": 1, "email": "person@example.com",
                        "active": {"usageStatus": "ok", "sevenDay": {"pct": 70.0, "resetsAt": "2026-11-12T09:00:00Z"}}},
                    "codex": {"signedIn": true, "accountType": "chatgpt", "email": "person@example.com",
                        "limits": {"rateLimits": {"secondary": {"usedPercent": 88, "windowDurationMins": 10080, "resetsAt": 1794500000}}}}}))
            }) }));
        }
    }
    let wanted = || Machines::Only(["yn175-mac", "yn175-boxed", "yn175-down"].iter().map(|s| s.to_string()).collect());
    ws.refresh_quotas(&Needs { claude_machines: wanted(), codex_machines: wanted(), ..Needs::default() }).await.unwrap();

    let requests = asked.lock().unwrap().clone();
    assert_eq!(requests, [
        ("yn175-mac".to_owned(), json!({"action": "quota", "root": crate::remote::DEFAULT_ROOT, "contained": false, "cswap": true, "codex": "/opt/codex/bin/codex"})),
        ("yn175-down".to_owned(), json!({"action": "quota", "root": crate::remote::DEFAULT_ROOT, "contained": false, "cswap": true, "codex": "/opt/codex/bin/codex"})),
    ], "one request per machine; the contained one and the one not needed are never asked");
    let app = crate::server::router(ws.clone(), dir.path().join("assets"));
    let request = Request::builder().uri("/api/routing/readings").header("host", "127.0.0.1:4317").header("x-yuzuno-client", "desktop")
        .body(Body::empty()).unwrap();
    let body = String::from_utf8(to_bytes(app.oneshot(request).await.unwrap().into_body(), 1 << 20).await.unwrap().to_vec()).unwrap();
    assert!(!body.contains("person@"), "only usage is kept: {body}");
    let read: Value = serde_json::from_str(&body).unwrap();
    let row = |id: &str| read["machines"].as_array().unwrap().iter().find(|m| m["machine"] == id).cloned();
    let mac = row("yn175-mac").unwrap();
    assert_eq!((mac["name"].clone(), mac["stale"].clone(), mac["observedAt"].is_string()), (json!("Mac mini"), json!(false), true));
    assert_eq!((mac["claude"].clone(), mac["codex"].clone()), (json!({"week": {"leftPct": 30.0, "resetsAt": "2026-11-12T09:00:00Z"}, "source": "cswap"}),
        json!({"week": {"leftPct": 12.0, "resetsAt": "2026-11-12T16:13:20+00:00"}, "source": "codex"})), "{read}");
    let boxed = row("yn175-boxed").unwrap();
    assert_eq!((boxed["claude"]["unknown"]["code"].clone(), boxed.get("codex")), (json!("containedLogin"), None), "{boxed}");
    let down = row("yn175-down").unwrap();
    assert_eq!((down["claude"]["unknown"]["code"].clone(), down["codex"]["unknown"]["messageZh"].clone()),
        (json!("machineUnreachable"), json!("连不上 Down，读不到它的额度")), "{down}");
    assert!(row("yn175-idle").is_none());

    // No machine needed any more: their readings leave.
    ws.refresh_quotas(&Needs { cswap: false, codex: false, ..Needs::default() }).await.unwrap();
    assert_eq!(machines_view(&ws.store.quotas().unwrap(), Utc::now()), json!([]));
    STAND_INS.lock().unwrap().retain(|(id, _)| !id.starts_with("yn175-"));
}

#[test]
fn a_page_wakes_the_reader_once_for_what_no_pass_reads_and_keeps_it_reading_while_it_looks() {
    let state = State::default();
    assert_eq!(state.take(true), Wanted::default(), "no page has looked: a timed pass reads no allowance");
    let due = Wanted { cswap: true, codex: true, balances: false, op_balances: false };
    let (reading, _) = state.asked(due);
    assert!(reading, "a read is waiting");
    assert_eq!(state.pages().wanted, due);
    // Another window asking the same before the pass takes it adds nothing.
    state.asked(due);
    assert_eq!(state.pages().wanted, due);
    // A woken pass reads only what pages found missing.
    assert_eq!(state.take(false), due);
    assert_eq!(state.pages().wanted, Wanted::default());
    // While a pass reads claude-swap, a page finding it stale does not queue a second read of it.
    state.reading(Some(Wanted { cswap: true, ..Wanted::default() }));
    let (reading, _) = state.asked(Wanted { cswap: true, op_balances: true, ..Wanted::default() });
    assert!(reading);
    assert_eq!(state.pages().wanted, Wanted { op_balances: true, ..Wanted::default() }, "only the 1Password balance a page opened for");
    // A page that finds nothing due is not told to wait for a pass reading something else.
    assert!(!state.asked(Wanted::default()).0);
    state.reading(None);
    // While a page looks, each timed pass reads every allowance but the 1Password balances.
    assert_eq!(state.take(true), Wanted { cswap: true, codex: true, balances: true, op_balances: true });
    assert_eq!(state.take(true), Wanted { cswap: true, codex: true, balances: true, op_balances: false });
    state.pages().viewed = Some(Instant::now() - VIEWED_FOR - Duration::from_secs(1));
    assert_eq!(state.take(true), Wanted::default(), "no page has looked for ten minutes: reading stops");
}

#[tokio::test]
async fn the_allowances_show_every_account_and_key_and_never_a_key_email_or_other_machine() {
    use crate::routing_keys::{Provider, Secret, Store as KeyStore};
    use crate::updates::public_github::stand_in::{self, Answer};
    const KEY: &str = "sk-synthetic-allowances-0123456789";
    let dir = tempfile::tempdir().unwrap();
    let ws = Workspace::new(dir.path().join("data"), "/tmp".into(), dir.path().join("no-codex").display().to_string()).unwrap();
    fs::write(dir.path().join("list.json"), r#"{"schemaVersion":1,"activeAccountNumber":1,"accounts":[
 {"number":1,"email":"person@example.com","organizationUuid":null,"active":true,"usageStatus":"ok","alias":"Main",
  "usage":{"sevenDay":{"pct":0.0,"resetsAt":"2026-12-12T02:00:00Z"}}},
 {"number":2,"email":"other@example.com","organizationUuid":"org-1","active":false,"usageStatus":"ok",
  "usage":{"sevenDay":{"pct":59.0,"resetsAt":"2026-12-08T00:00:00Z"}}},
 {"number":3,"email":"third@example.com","organizationUuid":null,"active":false,"usageStatus":"ok",
  "usage":{"sevenDay":{"pct":100.0,"resetsAt":"2026-12-06T08:00:00Z"}}},
 {"number":4,"email":"fourth@example.com","organizationUuid":null,"active":false,"usageStatus":"token_expired","usage":null}]}"#).unwrap();
    let cswap = dir.path().join("cswap");
    script(&cswap, &format!("#!/bin/sh\ncat '{}'\n", dir.path().join("list.json").display()));
    ws.store.save_cswap_settings(&crate::routing_accounts::CswapSettings { command: cswap.display().to_string() }).unwrap();
    let keys = KeyStore::of(&ws.data_dir);
    keys.put_local("deepseek", Provider::Deepseek, Secret::new(KEY.into())).unwrap();
    keys.put_reference("deepseek-op", Provider::Deepseek, "op://Vault/deepseek/credential").unwrap();
    keys.put_local("anthropic", Provider::Anthropic, Secret::new("sk-ant-synthetic".into())).unwrap();
    let deepseek = stand_in::serve(|_, _| Answer::ok(r#"{"is_available":true,"balance_infos":[
        {"currency":"CNY","total_balance":"110.00","granted_balance":"10.00","topped_up_balance":"100.00"}]}"#));
    *ws.routing_quotas.balance_reader.lock().unwrap() = Some(balance::Reader { test: Some(balance::TestHost {
        base: format!("https://127.0.0.1:{}", deepseek.port), root: deepseek.root(), env: Vec::new() }) });
    // Another machine's login, which only the policy reads: an allowance read never drops it.
    ws.store.put_quota("machine:m-1", &json!({"name": "devbox", "claude": {"week": {"leftPct": 9.0}}}), Utc::now()).unwrap();

    ws.refresh_allowances(Wanted { cswap: true, codex: false, balances: true, op_balances: false }, &Standing::default()).await.unwrap();
    assert_eq!(deepseek.requests().len(), 1, "the local key's balance only: a 1Password key waits for the list to open");
    assert_eq!(machines_view(&ws.store.quotas().unwrap(), Utc::now()).as_array().unwrap().len(), 1, "the machine's reading stays");

    // The loop stays unstarted, so no pass takes what a page asks for while this looks.
    ws.routing_quotas.started.set(()).unwrap();
    let app = crate::server::router(ws.clone(), dir.path().join("assets"));
    let get = |uri: &str, auth: bool| {
        let mut request = Request::builder().uri(uri).header("host", "127.0.0.1:4317").header("x-yuzuno-client", "desktop");
        if auth {
            request = request.header("authorization", "Bearer an-agents-token");
        }
        request.body(Body::empty()).unwrap()
    };
    let response = app.clone().oneshot(get("/api/routing/allowances", false)).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = String::from_utf8(to_bytes(response.into_body(), 1 << 20).await.unwrap().to_vec()).unwrap();
    for absent in ["@", KEY, "sk-ant", "op://", "Main", "devbox", "/tmp", "no-codex"] {
        assert!(!body.contains(absent), "{absent} is not in it: {body}");
    }
    let read: Value = serde_json::from_str(&body).unwrap();
    let accounts = read["claude"]["accounts"].as_array().unwrap();
    let left: Vec<Value> = accounts.iter().map(|a| a["week"]["leftPct"].clone()).collect();
    assert_eq!(left, [json!(100.0), json!(41.0), json!(0.0), Value::Null], "what is left, not what is used: {read}");
    assert_eq!((accounts[0]["active"].clone(), accounts[3]["unknown"]["code"].clone()), (json!(true), json!("usage:token_expired")));
    assert_eq!(read["deepseek"][0]["balances"], json!([{"currency": "CNY", "total": "110.00", "granted": "10.00", "toppedUp": "100.00"}]));
    assert_eq!((read["deepseek"][1]["keyId"].clone(), read["deepseek"][1].get("observedAt")), (json!("deepseek-op"), None));
    assert_eq!(read["noAllowance"], json!([{"keyId": "anthropic", "provider": "anthropic"}]));
    assert_eq!((read["codex"][0]["id"].clone(), read["staleAfterSeconds"].clone()), (json!("login"), json!(STALE_AFTER_SECONDS)));
    assert_eq!(read["reading"], true, "the host's Codex login was never read: the page woke the reader for it");
    assert_eq!(ws.routing_quotas.pages().wanted, Wanted { codex: true, ..Wanted::default() }, "and only for it");

    // The list opened: its 1Password key's balance is read for it too.
    app.clone().oneshot(get("/api/routing/allowances?opened=true", false)).await.unwrap();
    assert_eq!(ws.routing_quotas.pages().wanted, Wanted { codex: true, op_balances: true, ..Wanted::default() });

    // An Agent's credential is not the user.
    let response = app.oneshot(get("/api/routing/allowances", true)).await.unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
}
