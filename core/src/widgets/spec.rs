//! A Home widget's definition, spec version 1 (YN-296 design §5, slice 1b):
//! what it reads, how often, and which of the answer's values it shows.
//!
//! A source is an HTTPS GET (`http`), or, since PR2, the subscription quota
//! reader (`quota`): a usage widget names the scopes it shows (`claude`,
//! `codex`, `deepseek`) and nothing else, no address, header or key, and
//! reads no more often than the reader does, every five minutes
//! (`QUOTA_MINUTES`). Its accounts are what the user grants on enabling it
//! (quota_source.rs), never part of the definition.
//!
//! A definition names its keys by slot, never by value: `secretHeaders` maps
//! a request header to a slot whose key the user keeps in the widget key file
//! (secrets.rs), and a key goes only in a header, never in the URL. Every
//! refusal starts with a fixed code (design §5.2): `spec_invalid`,
//! `spec_version`, `title`, `interval`, `size`, `source`, `url`, `scheme`,
//! `destination`, `header`, `secret_slot`, `display`, `attribution`.
use super::address;
use anyhow::{anyhow, bail, ensure, Result};
use axum::http::{HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

pub(crate) const SPEC: u32 = 1;
const MAX_TITLE: usize = 80;
const MINUTES_PER_DAY: u32 = 1440;
const MAX_INTERVAL: u32 = MINUTES_PER_DAY;
const MAX_HEADERS: usize = 8;
const MAX_SECRET_HEADERS: usize = 4;
const MAX_HEADER_VALUE: usize = 1024;
const MAX_METRICS: usize = 6;
const MAX_LABEL: usize = 40;
const MAX_UNIT: usize = 16;
const MAX_DECIMALS: u8 = 6;
const MAX_POINTER: usize = 256;
const MAX_ATTRIBUTION: usize = 120;
/// What a usage widget may show, in the order it shows them.
pub(crate) const SCOPES: [&str; 3] = ["claude", "codex", "deepseek"];
/// The shortest interval of a usage widget: the quota reader's own (quota.rs `EVERY`).
pub(crate) const QUOTA_MINUTES: u32 = (crate::routing_readings::quota::EVERY.as_secs() / 60) as u32;
/// What a usage widget shows of each account: the share of its week left, or a key's balance.
const QUOTA_DISPLAY: &str = "weekLeft";
/// Headers a definition never sets: what the connection itself carries,
/// credentials outside a key slot, and an encoding Core does not decode.
const RESERVED: &[&str] = &["host", "authorization", "cookie", "connection", "keep-alive", "te", "trailer",
    "transfer-encoding", "upgrade", "content-length", "expect", "accept-encoding", "http2-settings", "forwarded"];

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Spec {
    pub(crate) spec: u32,
    pub(crate) title: String,
    pub(crate) interval_minutes: u32,
    pub(crate) size: String,
    pub(crate) source: Source,
    pub(crate) display: Display,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) attribution: Option<Attribution>,
}

/// An HTTPS GET (`http`): `secretHeaders` maps a header to a key slot. Or
/// the quota reader (`quota`), with only the scopes it `show`s.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Source {
    #[serde(rename = "type")]
    pub(crate) kind: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) url: String,
    #[serde(default)]
    pub(crate) headers: BTreeMap<String, String>,
    #[serde(default)]
    pub(crate) secret_headers: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) show: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Display {
    #[serde(default)]
    pub(crate) metrics: Vec<Metric>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) line: Option<Line>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) history: Option<History>,
    /// A usage widget's display, `weekLeft`, and only a usage widget's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) quota: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Metric {
    pub(crate) label: String,
    pub(crate) path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) unit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) decimals: Option<u8>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Line {
    pub(crate) label: String,
    pub(crate) x: String,
    pub(crate) y: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) unit: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct History {
    pub(crate) path: String,
    pub(crate) label: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Attribution {
    pub(crate) text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) url: Option<String>,
}

/// What a version reaches, shown to the user before they enable it.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Needs {
    /// The one host it reads from, as a key is bound to it.
    pub(crate) host: String,
    /// Each slot whose key it sends, by name.
    pub(crate) slots: BTreeSet<String>,
    pub(crate) requests_per_day: u32,
}

/// A definition of a later spec than this Core reads, as a newer Core may
/// have kept and enabled before a rollback (design r2 §6.5). Only a whole
/// number above `SPEC` is one: any other `spec` is refused as it is, also
/// `spec_version`, but is not a newer definition. Readable as the error of
/// `parse` (`anyhow::Error::is`); its text is a `spec_version` refusal.
#[derive(Debug)]
pub(crate) struct Unsupported(pub(crate) u64);

impl std::fmt::Display for Unsupported {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "spec_version: this Core reads widget definitions of spec {SPEC}, not spec {}", self.0)
    }
}

impl std::error::Error for Unsupported {}

/// A definition, checked whole. The first refusal found is answered.
pub(crate) fn parse(value: &Value) -> Result<Spec> {
    ensure!(value.is_object(), "spec_invalid: a widget definition is a JSON object");
    match value.get("spec").and_then(Value::as_u64) {
        Some(version) if version == u64::from(SPEC) => {}
        Some(version) if version > u64::from(SPEC) => return Err(Unsupported(version).into()),
        _ => bail!("spec_version: this Core reads widget definitions of spec {SPEC}"),
    }
    match value.pointer("/source/type").and_then(Value::as_str) {
        Some("http" | "quota") => {}
        Some(other) => bail!("source: this Core reads only \"http\" and \"quota\" sources, not {other:?}"),
        None => bail!("source: a definition's source has a type"),
    }
    // serde names the field it stopped at; a definition holds no key, so its
    // message quotes nothing secret.
    let spec = Spec::deserialize(value).map_err(|error| anyhow!("spec_invalid: {error}"))?;
    spec.check()?;
    Ok(spec)
}

impl Spec {
    fn check(&self) -> Result<()> {
        ensure!(self.spec == SPEC, "spec_version: this Core reads widget definitions of spec {SPEC}");
        let title = self.title.chars().count();
        ensure!((1..=MAX_TITLE).contains(&title) && !self.title.chars().any(char::is_control) && self.title.trim() == self.title,
            "title: a title is 1 to {MAX_TITLE} characters, with no control characters or spaces at its ends");
        ensure!((1..=MAX_INTERVAL).contains(&self.interval_minutes), "interval: intervalMinutes is 1 to {MAX_INTERVAL}");
        ensure!(["small", "wide", "large"].contains(&self.size.as_str()), "size: size is small, wide or large");
        ensure!(!self.is_quota() || self.interval_minutes >= QUOTA_MINUTES,
            "interval: a usage widget reads every {QUOTA_MINUTES} minutes or more, as often as the quota reader reads at most");
        self.source.check()?;
        self.display.check(self.is_quota())?;
        if let Some(attribution) = &self.attribution {
            let length = attribution.text.chars().count();
            ensure!((1..=MAX_ATTRIBUTION).contains(&length) && !attribution.text.chars().any(char::is_control),
                "attribution: its text is 1 to {MAX_ATTRIBUTION} characters");
            if let Some(url) = &attribution.url {
                ensure!(url.len() <= address::MAX_URL && url.starts_with("https://") && url.parse::<axum::http::Uri>().is_ok()
                    && !url.contains('@'), "attribution: its url is an https:// URL");
            }
        }
        Ok(())
    }

    /// Whether it is a usage widget: it reads the quota reader, never a request.
    pub(crate) fn is_quota(&self) -> bool {
        self.source.kind == "quota"
    }

    /// What enabling this version lets it reach.
    pub(crate) fn needs(&self) -> Result<Needs> {
        let (_, host) = address::url(&self.source.url)?;
        Ok(Needs {
            host: host.authority(),
            slots: self.source.secret_headers.values().cloned().collect(),
            requests_per_day: MINUTES_PER_DAY.div_ceil(self.interval_minutes),
        })
    }
}

impl Source {
    /// The source's own rules, checked when it is drafted and again before
    /// each read (fetch.rs `plan`).
    pub(crate) fn check(&self) -> Result<()> {
        if self.kind == "quota" {
            ensure!(self.url.is_empty() && self.headers.is_empty() && self.secret_headers.is_empty(),
                "source: a quota source reads Core's own quota readings: it has no url, headers or keys");
            ensure!(!self.show.is_empty(), "source: a quota source shows one or more of {}", SCOPES.join(", "));
            let mut seen = BTreeSet::new();
            for scope in &self.show {
                ensure!(SCOPES.contains(&scope.as_str()) && seen.insert(scope.as_str()),
                    "source: a quota source shows each of {} at most once", SCOPES.join(", "));
            }
            return Ok(());
        }
        ensure!(self.kind == "http", "source: this Core reads only \"http\" and \"quota\" sources");
        ensure!(self.show.is_empty(), "source: only a quota source shows quota scopes");
        address::url(&self.url)?;
        ensure!(self.headers.len() <= MAX_HEADERS, "header: at most {MAX_HEADERS} headers");
        ensure!(self.secret_headers.len() <= MAX_SECRET_HEADERS, "header: at most {MAX_SECRET_HEADERS} secret headers");
        for (name, value) in &self.headers {
            header_name(name, false)?;
            ensure!(value.len() <= MAX_HEADER_VALUE && value.trim() == value && HeaderValue::from_str(value).is_ok(),
                "header: {name}'s value is at most {MAX_HEADER_VALUE} bytes of visible ASCII and spaces");
        }
        for (name, slot) in &self.secret_headers {
            header_name(name, true)?;
            ensure!(!self.headers.contains_key(name), "header: {name} is both a header and a secret header");
            slot_name(slot)?;
        }
        Ok(())
    }
}

/// A request header's name: an RFC 9110 token in lower case, not one Core
/// sets itself. `authorization` only takes a key, from a slot.
fn header_name(name: &str, secret: bool) -> Result<()> {
    ensure!(!name.is_empty() && name.len() <= 64
        && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"!#$%&'*+-.^_`|~".contains(&b))
        && HeaderName::from_bytes(name.as_bytes()).is_ok(),
        "header: a header name is a lower-case token of at most 64 characters");
    let reserved = RESERVED.contains(&name) && !(secret && name == "authorization");
    ensure!(!reserved && !name.starts_with("proxy-") && !name.starts_with("x-forwarded-"),
        "header: a definition does not set {name}{}", if name == "authorization" { "; put a key's slot in secretHeaders" } else { "" });
    Ok(())
}

/// A key slot's name: 1 to 48 of a-z, 0-9 and -, not starting with -.
pub(crate) fn slot_name(slot: &str) -> Result<()> {
    ensure!(!slot.is_empty() && slot.len() <= 48 && !slot.starts_with('-')
        && slot.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'),
        "secret_slot: a key slot is named by 1 to 48 of a-z, 0-9 and -, not starting with -");
    Ok(())
}

impl Display {
    fn check(&self, quota: bool) -> Result<()> {
        if quota {
            ensure!(self.metrics.is_empty() && self.line.is_none() && self.history.is_none()
                && self.quota.as_deref() == Some(QUOTA_DISPLAY),
                "display: a quota source shows {{\"quota\": \"{QUOTA_DISPLAY}\"}} and nothing else");
            return Ok(());
        }
        ensure!(self.quota.is_none(), "display: only a quota source shows quota");
        ensure!((1..=MAX_METRICS).contains(&self.metrics.len()), "display: 1 to {MAX_METRICS} metrics");
        for metric in &self.metrics {
            label(&metric.label)?;
            pointer(&metric.path)?;
            unit(metric.unit.as_deref())?;
            ensure!(metric.decimals.is_none_or(|d| d <= MAX_DECIMALS), "display: decimals is 0 to {MAX_DECIMALS}");
        }
        if let Some(line) = &self.line {
            label(&line.label)?;
            pointer(&line.x)?;
            pointer(&line.y)?;
            unit(line.unit.as_deref())?;
        }
        if let Some(history) = &self.history {
            label(&history.label)?;
            pointer(&history.path)?;
        }
        Ok(())
    }
}

fn label(text: &str) -> Result<()> {
    let length = text.chars().count();
    ensure!((1..=MAX_LABEL).contains(&length) && !text.chars().any(char::is_control),
        "display: a label is 1 to {MAX_LABEL} characters");
    Ok(())
}

fn unit(text: Option<&str>) -> Result<()> {
    ensure!(text.is_none_or(|unit| unit.chars().count() <= MAX_UNIT && !unit.chars().any(char::is_control)),
        "display: a unit is at most {MAX_UNIT} characters");
    Ok(())
}

/// An RFC 6901 JSON Pointer: empty, or `/`-separated tokens where `~` is
/// only `~0` or `~1`.
fn pointer(path: &str) -> Result<()> {
    let escapes = path.split('~').skip(1).all(|after| after.starts_with('0') || after.starts_with('1'));
    ensure!(path.len() <= MAX_POINTER && (path.is_empty() || path.starts_with('/')) && escapes
        && !path.chars().any(char::is_control),
        "display: {path:?} is not a JSON Pointer (RFC 6901) of at most {MAX_POINTER} bytes");
    Ok(())
}
