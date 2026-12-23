//! The account allowances' shape (YN-244), from kept readings. Synthetic
//! accounts, homes and keys only.
use super::*;
use crate::routing_keys::KeyView;

fn key(id: &str, provider: Provider, source: &'static str) -> KeyView {
    KeyView { id: id.into(), provider, source, set: true, set_at: "2026-12-01T00:00:00Z".into(),
        reference: (source == "1password").then(|| "op://Vault/item/credential".into()), version: None }
}

fn home(id: &str, label: &str) -> CodexHome {
    CodexHome { id: id.into(), label: label.into(), home: format!("/synthetic/codex-{id}") }
}

#[test]
fn every_account_and_key_shows_what_is_left_without_a_name_or_path() {
    let now: DateTime<Utc> = "2026-12-05T06:00:00Z".parse().unwrap();
    let fresh = "2026-12-05T05:57:00+00:00".to_owned();
    let old = "2026-12-05T05:35:00+00:00".to_owned();
    let unknown = |code: &str| json!({"code": code, "message": "m", "messageZh": "中"});
    let kept = vec![
        ("cswap".to_owned(), json!({"accounts": [
            {"number": 1, "fingerprint": "3f2a9c1e77d0aa11", "active": true, "source": "cswap",
                "week": {"leftPct": 100.0, "resetsAt": "2026-12-12T02:00:00Z"}, "fiveHour": {"leftPct": 1.0}},
            {"number": 2, "fingerprint": "8b04d7aa1c55bb22", "active": false, "source": "cswap", "week": {"leftPct": 41.0, "resetsAt": null}},
            {"number": 3, "fingerprint": "c91e5502b0e4cc33", "active": false, "source": "cswap", "week": {"leftPct": 0.0, "resetsAt": "2026-12-06T08:00:00Z"}},
            {"number": 4, "fingerprint": "5d7713bf9a20dd44", "active": false, "source": "cswap", "unknown": unknown("usage:expired")}]}), fresh.clone()),
        ("codex:login".to_owned(), json!({"week": {"leftPct": 64.0, "resetsAt": "2026-12-09T11:20:00Z"}}), fresh.clone()),
        ("codex:work".to_owned(), json!({"week": {"leftPct": 30.0, "resetsAt": "2026-12-08T04:00:00Z"}}), old.clone()),
        ("codex:api".to_owned(), json!({"unknown": unknown("notSubscription")}), fresh.clone()),
        ("codex:gone".to_owned(), json!({"week": {"leftPct": 5.0, "resetsAt": null}}), fresh.clone()),
        ("balance:deepseek".to_owned(), json!({"available": true, "balances": [{"currency": "CNY", "total": "110.00", "granted": "10.00", "toppedUp": "100.00"}]}), fresh.clone()),
        ("balance:deepseek-intl".to_owned(), json!({"available": false, "balances": [{"currency": "USD", "total": "0.00", "granted": "0.00", "toppedUp": "0.00"}]}), fresh.clone()),
        ("balance:deepseek-old".to_owned(), json!({"unknown": unknown("keyRefused")}), fresh.clone()),
        ("machine:m-1".to_owned(), json!({"name": "devbox", "claude": {"week": {"leftPct": 9.0}}}), fresh.clone()),
    ];
    let homes = [home("work", "Work"), home("api", "API login")];
    let keys = [
        key("anthropic", Provider::Anthropic, "local"),
        key("deepseek", Provider::Deepseek, "local"),
        key("deepseek-intl", Provider::Deepseek, "local"),
        key("deepseek-old", Provider::Deepseek, "local"),
        key("deepseek-op", Provider::Deepseek, "1password"),
        key("openai", Provider::Openai, "1password"),
    ];
    let (shown, due) = view(&kept, &homes, Some(&keys), now);
    assert_eq!(shown["claude"], json!({"observedAt": fresh, "stale": false, "accounts": [
        {"number": 1, "fingerprint": "3f2a9c1e77d0aa11", "active": true, "week": {"leftPct": 100.0, "resetsAt": "2026-12-12T02:00:00Z"}},
        {"number": 2, "fingerprint": "8b04d7aa1c55bb22", "active": false, "week": {"leftPct": 41.0, "resetsAt": null}},
        {"number": 3, "fingerprint": "c91e5502b0e4cc33", "active": false, "week": {"leftPct": 0.0, "resetsAt": "2026-12-06T08:00:00Z"}},
        {"number": 4, "fingerprint": "5d7713bf9a20dd44", "active": false, "unknown": unknown("usage:expired")}]}),
        "each account by number and fingerprint, what is left, a zero and an unknown as they are");
    assert_eq!(shown["codex"], json!([
        {"id": "login", "observedAt": fresh, "stale": false, "week": {"leftPct": 64.0, "resetsAt": "2026-12-09T11:20:00Z"}},
        {"id": "work", "label": "Work", "observedAt": old, "stale": true, "week": {"leftPct": 30.0, "resetsAt": "2026-12-08T04:00:00Z"}},
        {"id": "api", "label": "API login", "observedAt": fresh, "stale": false, "unknown": unknown("notSubscription")}]),
        "the host's login, then each listed home by label; a home no longer listed is not shown");
    assert_eq!(shown["deepseek"], json!([
        {"keyId": "deepseek", "source": "local", "observedAt": fresh, "stale": false, "available": true,
            "balances": [{"currency": "CNY", "total": "110.00", "granted": "10.00", "toppedUp": "100.00"}]},
        {"keyId": "deepseek-intl", "source": "local", "observedAt": fresh, "stale": false, "available": false,
            "balances": [{"currency": "USD", "total": "0.00", "granted": "0.00", "toppedUp": "0.00"}]},
        {"keyId": "deepseek-old", "source": "local", "observedAt": fresh, "stale": false, "unknown": unknown("keyRefused")},
        {"keyId": "deepseek-op", "source": "1password"}]), "each key's own balance, never added up; a key not read yet has no time");
    assert_eq!(shown["noAllowance"], json!([{"keyId": "anthropic", "provider": "anthropic"}, {"keyId": "openai", "provider": "openai"}]));
    let text = shown.to_string();
    for absent in ["fiveHour", "/synthetic", "op://", "devbox", "source\":\"cswap", "keysUnavailable"] {
        assert!(!text.contains(absent), "{absent} is not in it: {text}");
    }
    assert_eq!(due, Wanted { cswap: false, codex: true, balances: false, op_balances: true },
        "a stale home and a 1Password key never read are due");
}

#[test]
fn nothing_kept_is_all_due_and_an_unreadable_key_file_says_so() {
    let now = Utc::now();
    let (shown, due) = view(&[], &[], None, now);
    assert_eq!(shown["claude"], Value::Null);
    assert_eq!(shown["codex"], json!([{"id": "login"}]), "the host's own login, not read yet");
    assert_eq!((shown["deepseek"].clone(), shown["noAllowance"].clone()), (json!([]), json!([])));
    assert_eq!(shown["keysUnavailable"]["code"], "keysUnreadable");
    assert_eq!(due, Wanted { cswap: true, codex: true, balances: false, op_balances: false });

    let unavailable = json!({"code": "cswapMissing", "message": "m", "messageZh": "中"});
    let kept = vec![("cswap".to_owned(), json!({"accounts": [], "unavailable": unavailable}), now.to_rfc3339())];
    let (shown, due) = view(&kept, &[], Some(&[]), now);
    assert_eq!(shown["claude"]["unavailable"], unavailable, "why claude-swap could not be read");
    assert!(!due.cswap && shown.get("keysUnavailable").is_none());
}

/// YN-296 PR2, task comment 15742 ①: a balance read with the key as it was
/// before it was set again, answered late, is not the key's now: not shown,
/// and due. One read with the key as it is shows; one kept before readings
/// named the key's version shows as it did.
#[test]
fn a_balance_read_with_another_write_of_the_key_is_not_shown_as_its() {
    let now = Utc::now();
    let balance = |version: Option<&str>| {
        let mut reading = json!({"available": true, "balances": [{"currency": "CNY", "total": "1.00", "granted": "0.00", "toppedUp": "1.00"}]});
        if let Some(version) = version {
            reading["keyVersion"] = version.into();
        }
        ("balance:deepseek".to_owned(), reading, now.to_rfc3339())
    };
    let keys = [KeyView { version: Some("v2".into()), ..key("deepseek", Provider::Deepseek, "local") }];
    let (shown, due) = view(&[balance(Some("v1"))], &[], Some(&keys), now);
    assert_eq!((shown["deepseek"].clone(), due.balances), (json!([{"keyId": "deepseek", "source": "local"}]), true));
    for kept in [balance(Some("v2")), balance(None)] {
        let (shown, due) = view(&[kept], &[], Some(&keys), now);
        assert_eq!((shown["deepseek"][0]["balances"][0]["total"].clone(), due.balances), (json!("1.00"), false));
    }
}
