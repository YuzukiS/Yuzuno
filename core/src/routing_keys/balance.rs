//! A DeepSeek key's account balance (YN-244), for the status bar's account
//! allowances: `GET https://api.deepseek.com/user/balance` with the key as a
//! Bearer token, as DeepSeek documents it (api-docs.deepseek.com: "Get User
//! Balance" for the path and answer; its first-call guide for the base URL and
//! the Bearer header). Besides the executor started with a key, this read is
//! the one place a key's value goes.
//!
//! - The key goes in that one request's Authorization header, marked
//!   sensitive, over Core's HTTPS client (https.rs: webpki roots only, HTTPS
//!   only), through `HTTPS_PROXY`'s CONNECT tunnel when one is set, as the
//!   release reads without gh do (updates/public_github.rs). No redirect is
//!   followed: one would carry the key to another address.
//! - Only what the balance is gets kept: whether it is enough for calls, and
//!   each currency's total, granted and topped-up amounts, each checked as a
//!   decimal. DeepSeek's answer, its error text and the key are never kept,
//!   logged or returned: a failure is one of a few fixed reasons.
//! - A balance is the account's: two keys of one account read the same
//!   balance, and nothing adds balances up.
use super::Secret;
use axum::{
    body::Bytes,
    http::{header, HeaderValue, Request, Uri},
};
use http_body_util::{BodyExt, Empty, Limited};
use hyper_util::client::proxy::matcher::Matcher;
use serde_json::{json, Value};
use std::time::Duration;

/// DeepSeek's API. Production code never changes it: only a test's reader can.
pub(crate) const BASE: &str = "https://api.deepseek.com";
const PATH: &str = "/user/balance";
/// As long as each of a Codex account's reads may take (routing_readings::quota).
const TIMEOUT: Duration = Duration::from_secs(10);
/// The documented answer is well under 1 KiB; more is not a balance.
const MAX_BODY: usize = 64 * 1024;
/// DeepSeek documents two currencies, CNY and USD; more are not read.
const MAX_CURRENCIES: usize = 8;
const USER_AGENT: &str = concat!("yuzuno-core/", env!("CARGO_PKG_VERSION"));

/// Reads balances from DeepSeek, or in a test from its stand-in.
#[derive(Clone, Default)]
pub(crate) struct Reader {
    #[cfg(test)]
    pub(crate) test: Option<TestHost>,
}

/// Where a test's reader goes instead of DeepSeek, what it trusts there and
/// the environment it reads proxies from.
#[cfg(test)]
#[derive(Clone)]
pub(crate) struct TestHost {
    pub base: String,
    pub root: rustls::pki_types::CertificateDer<'static>,
    pub env: Vec<(&'static str, String)>,
}

fn unknown(code: impl Into<String>, message: impl Into<String>, message_zh: impl Into<String>) -> Value {
    json!({"unknown": {"code": code.into(), "message": message.into(), "messageZh": message_zh.into()}})
}

fn unreadable() -> Value {
    unknown("unreadable", "DeepSeek's answer was not a balance Core can read", "DeepSeek 的回答不是 Core 能读的余额")
}

/// Why a key's balance is unknown when the key itself could not be had.
pub(crate) fn key_unreadable(source: &str) -> Value {
    if source == "1password" {
        unknown("keyUnreadable", "The key could not be read from 1Password", "无法从 1Password 读取这个密钥")
    } else {
        unknown("keyUnreadable", "The key could not be read", "读不到这个密钥")
    }
}

/// What a balance read keeps of DeepSeek's answer: `{available, balances:
/// [{currency, total, granted, toppedUp}]}`. None when it is not that shape.
pub(crate) fn summary(answer: &Value) -> Option<Value> {
    let available = answer["is_available"].as_bool()?;
    let balances = answer["balance_infos"].as_array()?.iter().take(MAX_CURRENCIES).map(|info| {
        let currency = info["currency"].as_str().filter(|c| c.len() == 3 && c.bytes().all(|b| b.is_ascii_uppercase()))?;
        Some(json!({"currency": currency, "total": amount(&info["total_balance"])?,
            "granted": amount(&info["granted_balance"]), "toppedUp": amount(&info["topped_up_balance"])}))
    }).collect::<Option<Vec<_>>>()?;
    Some(json!({"available": available, "balances": balances}))
}

/// An amount as DeepSeek writes it, a decimal string such as "110.00"; a JSON
/// number is taken as written too. Anything else is not an amount.
fn amount(value: &Value) -> Option<String> {
    let text = match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => number.to_string(),
        _ => return None,
    };
    let digits = text.strip_prefix('-').unwrap_or(&text);
    let (whole, fraction) = match digits.split_once('.') {
        Some((whole, fraction)) if !fraction.is_empty() => (whole, fraction),
        Some(_) => return None,
        None => (digits, ""),
    };
    let decimal = text.len() <= 24 && !whole.is_empty() && whole.bytes().all(|b| b.is_ascii_digit()) && fraction.bytes().all(|b| b.is_ascii_digit());
    decimal.then_some(text)
}

impl Reader {
    fn base(&self) -> &str {
        #[cfg(test)]
        if let Some(host) = &self.test {
            return &host.base;
        }
        BASE
    }

    fn roots(&self) -> rustls::RootCertStore {
        #[allow(unused_mut)]
        let mut roots = crate::https::roots();
        #[cfg(test)]
        if let Some(host) = &self.test {
            roots.add(host.root.clone()).expect("the stand-in's certificate");
        }
        roots
    }

    fn var(&self, name: &str) -> Option<String> {
        #[cfg(test)]
        if let Some(host) = &self.test {
            return host.env.iter().find(|(key, _)| *key == name).map(|(_, value)| value.clone());
        }
        std::env::var(name).ok()
    }

    /// The proxy as the release reads take it: `HTTPS_PROXY` (or
    /// `https_proxy`) except for hosts `NO_PROXY` (or `no_proxy`) names. None
    /// when one is set but unusable: that stops the read, never goes around it.
    fn proxy(&self) -> Option<Matcher> {
        let read = |upper: &str, lower: &str| self.var(upper).or_else(|| self.var(lower)).unwrap_or_default();
        let (https, no) = (read("HTTPS_PROXY", "https_proxy"), read("NO_PROXY", "no_proxy"));
        if !https.trim().is_empty() {
            let usable = Matcher::builder().https(https.as_str()).build().intercept(&Uri::from_static(BASE));
            if !usable.is_some_and(|proxy| proxy.uri().scheme_str() == Some("http")) {
                return None;
            }
        }
        Some(Matcher::builder().https(https).no(no).build())
    }

    /// The balance of the account `key` belongs to, or why it is unknown.
    pub(crate) async fn read(&self, key: &Secret) -> Value {
        match tokio::time::timeout(TIMEOUT, self.ask(key)).await {
            Ok(answer) => answer,
            Err(_) => unknown("timeout", format!("DeepSeek did not answer within {} s", TIMEOUT.as_secs()),
                format!("DeepSeek 在 {} 秒内没有回答", TIMEOUT.as_secs())),
        }
    }

    async fn ask(&self, key: &Secret) -> Value {
        let Ok(url) = format!("{}{PATH}", self.base()).parse::<Uri>() else { return unreadable() };
        let Ok(mut auth) = HeaderValue::from_str(&format!("Bearer {}", key.expose())) else {
            return unknown("keyInvalid", "The key holds characters an HTTP header can't carry", "这个密钥含有 HTTP 头不能带的字符");
        };
        auth.set_sensitive(true);
        let request = Request::get(url.clone())
            .header(header::AUTHORIZATION, auth)
            .header(header::ACCEPT, "application/json")
            .header(header::USER_AGENT, USER_AGENT)
            .body(Empty::<Bytes>::new());
        let Ok(request) = request else { return unreadable() };
        let Some(proxies) = self.proxy() else {
            return unknown("proxyUnusable", "HTTPS_PROXY is not an http:// proxy address Core can use", "HTTPS_PROXY 不是 Core 能用的 http:// 代理地址");
        };
        let sent = match proxies.intercept(&url) {
            None => match crate::https::direct(self.roots()) {
                Ok(client) => client.request(request).await.ok(),
                Err(_) => None,
            },
            Some(proxy) => match crate::https::tunnelled(self.roots(), proxy.uri().clone(), proxy.basic_auth().cloned()) {
                Ok(client) => client.request(request).await.ok(),
                Err(_) => None,
            },
        };
        let Some(response) = sent else { return unknown("unreachable", "DeepSeek could not be reached", "连不上 DeepSeek") };
        match response.status().as_u16() {
            200 => {}
            401 | 403 => return unknown("keyRefused", "DeepSeek refused this key", "DeepSeek 拒绝了这个密钥"),
            300..=399 => return unknown("redirected", "DeepSeek redirected the read; it was not followed", "DeepSeek 把读取重定向了，没有跟随"),
            429 => return unknown("rateLimited", "DeepSeek asked to slow down (HTTP 429)", "DeepSeek 要求放慢（HTTP 429）"),
            code => return unknown(format!("http:{code}"), format!("DeepSeek answered HTTP {code}"), format!("DeepSeek 回答了 HTTP {code}")),
        }
        let Ok(body) = Limited::new(response.into_body(), MAX_BODY).collect().await else { return unreadable() };
        serde_json::from_slice::<Value>(&body.to_bytes()).ok().and_then(|answer| summary(&answer)).unwrap_or_else(unreadable)
    }
}

#[cfg(test)]
#[path = "balance_tests.rs"]
mod tests;
