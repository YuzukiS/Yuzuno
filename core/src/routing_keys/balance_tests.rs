//! A DeepSeek key's balance (YN-244), against a stand-in DeepSeek on
//! 127.0.0.1 (updates/public_github/stand_in.rs). Synthetic keys only;
//! nothing here asks DeepSeek.
use super::*;
use crate::updates::public_github::stand_in::{self, Answer};

const KEY: &str = "sk-synthetic-0123456789abcdef";
const BALANCE: &str = r#"{"is_available":true,"balance_infos":[
  {"currency":"CNY","total_balance":"110.00","granted_balance":"10.00","topped_up_balance":"100.00"},
  {"currency":"USD","total_balance":"0.50","granted_balance":"0.00","topped_up_balance":"0.50"}]}"#;

fn reader(server: &stand_in::Server, env: &[(&'static str, &str)]) -> Reader {
    Reader { test: Some(TestHost {
        base: format!("https://127.0.0.1:{}", server.port),
        root: server.root(),
        env: env.iter().map(|(name, value)| (*name, value.to_string())).collect(),
    }) }
}

fn key() -> Secret {
    Secret::new(KEY.into())
}

#[tokio::test]
async fn a_balance_keeps_whether_it_is_enough_and_each_currency_as_written() {
    let server = stand_in::serve(|path, _| if path == "/user/balance" { Answer::ok(BALANCE) } else { Answer::status(404) });
    let read = reader(&server, &[]).read(&key()).await;
    assert_eq!(read, json!({"available": true, "balances": [
        {"currency": "CNY", "total": "110.00", "granted": "10.00", "toppedUp": "100.00"},
        {"currency": "USD", "total": "0.50", "granted": "0.00", "toppedUp": "0.50"}]}), "two currencies, never added up");
    let heads = server.requests();
    assert_eq!(heads.len(), 1, "{heads:?}");
    assert!(heads[0].starts_with("GET /user/balance HTTP/1.1\r\n"), "{}", heads[0]);
    let head = heads[0].to_ascii_lowercase();
    assert!(head.contains(&format!("authorization: bearer {}", KEY.to_ascii_lowercase())), "the key as a Bearer token: {head}");
    assert!(head.contains("accept: application/json"), "{head}");

    // A balance too low for calls, and nothing left, as DeepSeek says it.
    let server = stand_in::serve(|_, _| Answer::ok(r#"{"is_available":false,"balance_infos":[
        {"currency":"USD","total_balance":"0.00","granted_balance":"0.00","topped_up_balance":"0.00"}]}"#));
    assert_eq!(reader(&server, &[]).read(&key()).await, json!({"available": false, "balances": [
        {"currency": "USD", "total": "0.00", "granted": "0.00", "toppedUp": "0.00"}]}));
}

#[tokio::test]
async fn a_refusal_or_an_odd_answer_is_a_fixed_reason_and_never_carries_the_key() {
    let big = format!(r#"{{"is_available":true,"balance_infos":[],"pad":"{}"}}"#, "x".repeat(MAX_BODY));
    let cases: Vec<(Answer, &str)> = vec![
        (Answer::status(401), "keyRefused"),
        (Answer::status(403), "keyRefused"),
        (Answer::redirect("https://127.0.0.1:1/elsewhere"), "redirected"),
        (Answer::status(429), "rateLimited"),
        (Answer::status(500).header("X-Echo", KEY), "http:500"),
        (Answer::ok(format!("not json, but the key {KEY}")), "unreadable"),
        (Answer::ok(r#"{"balance_infos":[]}"#), "unreadable"),
        (Answer::ok(r#"{"is_available":true,"balance_infos":[{"currency":"cny","total_balance":"1.00"}]}"#), "unreadable"),
        (Answer::ok(r#"{"is_available":true,"balance_infos":[{"currency":"CNY","total_balance":"1e5"}]}"#), "unreadable"),
        (Answer::ok(r#"{"is_available":true,"balance_infos":[{"currency":"CNY"}]}"#), "unreadable"),
        (Answer::ok(big), "unreadable"),
    ];
    for (answer, code) in cases {
        let answer = std::sync::Mutex::new(Some(answer));
        let server = stand_in::serve(move |_, _| answer.lock().unwrap().take().unwrap_or_else(|| Answer::status(599)));
        let read = reader(&server, &[]).read(&key()).await;
        assert_eq!(read["unknown"]["code"], code, "{read}");
        assert!(read["unknown"]["message"].is_string() && read["unknown"]["messageZh"].is_string(), "{read}");
        assert!(!read.to_string().contains(KEY), "never the key: {read}");
        assert_eq!(server.requests().len(), 1, "one request, no redirect followed: {code}");
    }
}

#[tokio::test]
async fn a_key_a_header_cannot_carry_and_an_unusable_proxy_send_nothing() {
    let server = stand_in::serve(|_, _| Answer::ok(BALANCE));
    let read = reader(&server, &[]).read(&Secret::new("sk-line\nbreak".into())).await;
    assert_eq!(read["unknown"]["code"], "keyInvalid", "{read}");
    assert!(!read.to_string().contains("sk-line"), "{read}");
    let read = reader(&server, &[("HTTPS_PROXY", "socks5://127.0.0.1:1")]).read(&key()).await;
    assert_eq!(read["unknown"]["code"], "proxyUnusable", "an unusable proxy stops the read, never goes around it: {read}");
    assert!(server.requests().is_empty(), "nothing was sent");
}

#[tokio::test]
async fn a_proxy_tunnels_the_read_and_sees_only_where_it_goes() {
    let server = stand_in::serve(|_, _| Answer::ok(BALANCE));
    let proxy = stand_in::proxy();
    let address = format!("http://127.0.0.1:{}", proxy.port);
    let read = reader(&server, &[("HTTPS_PROXY", &address)]).read(&key()).await;
    assert_eq!(read["available"], true, "{read}");
    let tunnels = proxy.requests();
    assert_eq!(tunnels.len(), 1, "{tunnels:?}");
    assert!(tunnels[0].starts_with(&format!("CONNECT 127.0.0.1:{} ", server.port)), "{}", tunnels[0]);
    assert!(!tunnels[0].contains(KEY), "TLS runs inside the tunnel: the proxy never sees the key");
}

#[test]
fn an_amount_is_a_plain_decimal() {
    for good in ["0", "0.00", "110.00", "-3.5", "12345678901234567890.12"] {
        assert_eq!(amount(&json!(good)), Some(good.to_owned()), "{good}");
    }
    assert_eq!(amount(&json!(12.5)), Some("12.5".to_owned()), "a number as written");
    for bad in ["", ".5", "5.", "1e5", "1,000.00", " 1.00", "NaN", "--1", "1.2.3", "123456789012345678901234.5"] {
        assert_eq!(amount(&json!(bad)), None, "{bad:?}");
    }
    assert_eq!(amount(&Value::Null), None);
    assert_eq!(summary(&json!({"is_available": true, "balance_infos": []})), Some(json!({"available": true, "balances": []})),
        "no balance listed is an empty list, not unknown");
}
