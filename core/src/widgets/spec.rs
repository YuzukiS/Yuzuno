//! A Home widget's definition (YN-296 design §5, slice 1b; spec 2 in design
//! r2 §2, PR 2-1): what it reads, how often, and which of the answer's
//! values it shows.
//!
//! Spec 2 is spec 1 with `inputs` (values the definition holds) and steps
//! read `before` the source, whose kept values a later step's query takes on
//! the same host (chain.rs), and, since PR 2-4, a `transform` (design r2
//! §2.2, §4): JavaScript code the runner runs on the fields it names, a
//! subtree of the source's answer, a value a step kept or the grant's
//! history, whose output Home shows instead of a `display` (transform.rs).
//! A definition with one is drafted and shown as any is; whether it may be
//! tried or run is the Core's (transform.rs `Capability`), never the
//! definition's. A spec 1 definition names none of these, and its text and
//! digest are as they always were. A spec this Core does not read is a later
//! Core's (`Unsupported`).
//!
//! Spec 3 (YN-310) is spec 2 with a `view`: a single HTML page of its own,
//! which Home shows on the card in the previews' sandbox (previews.rs) in
//! place of a `display` or a transform, and the values its data takes, each
//! named one by one (`fields`). The page is part of the definition, so the
//! version's digest covers every byte of it, and beside it the definition
//! is at most what one without a page is (`MAX_BESIDE_PAGE`). The page is
//! given those values alone (view.rs): never the answer whole, a URL, a
//! header or a key; and a definition with one reads no source with a key.
//!
//! Spec 3 may also name a list the user chooses on Home (`choices`, PR B):
//! how a candidate is searched for, the numbers of it the source sends and
//! the texts of it shown, and how many the list holds. The list itself is
//! the user's (choices.rs); only the source takes its numbers, as the whole
//! value of the query parameters the definition names (chain.rs
//! `Origin::Choice`), and a page of one takes one value of each item.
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
//! `destination`, `header`, `secret_slot`, `display`, `attribution`; and for
//! spec 2 (design r2 §2.2) `inputs`, `steps`, `keep`, `cache`, `reference`,
//! `flow`, `url_too_long`, `unused_step`, `transform`; and for spec 3
//! `view` and `choices`.
use super::{address, chain};
use sha2::{Digest as _, Sha256};
use anyhow::{anyhow, bail, ensure, Context as _, Result};
use axum::http::{HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

/// The specs this Core reads, oldest first.
pub(crate) const SPECS: [u32; 3] = [1, 2, 3];
/// The newest spec this Core reads.
pub(crate) const LATEST: u32 = SPECS[SPECS.len() - 1];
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
const MAX_INPUTS: usize = 8;
const MAX_STEP_KEEPS: usize = 8;
const MAX_KEEPS: usize = 16;
/// A text value's longest, and its longest unless the definition says.
const MAX_TEXT: u32 = 128;
const DEFAULT_TEXT: u32 = 64;
/// A step's kept values are cached at least as long as the shortest
/// interval's default (limits.rs `minIntervalMinutes`), at most a week.
const CACHE_MINUTES: std::ops::RangeInclusive<u32> = 5..=10080;
/// Names a step takes none of: the source's, and the history's.
const RESERVED_STEPS: [&str; 2] = [chain::SOURCE, "history"];
/// The one language a transform is written in, its code's most bytes, and
/// its input's most fields (design r2 §2.2).
const LANG: &str = "js";
const MAX_CODE: usize = 32 << 10;
const MAX_FIELDS: usize = 16;
/// A page's most bytes (YN-310): what an Agent's `widget_draft` can carry
/// whole within the MCP request's 128 KiB (collaboration_mcp.rs
/// `MAX_BODY_BYTES`), beside the rest of the definition and the JSON that
/// writes the page as a string.
pub(crate) const MAX_HTML: usize = 96 << 10;
/// The most bytes of a definition with a page, beside its page: what a
/// definition without one is at most as the user's Home sends it (routes.rs
/// `BODY_LIMIT`), so only the page itself is larger.
pub(crate) const MAX_BESIDE_PAGE: usize = 64 << 10;
/// The pointers a view names in all, its fields' and their items': at most
/// 16 KiB of them (`MAX_POINTER` each), so the definition beside its page
/// stays the size it always was.
const MAX_VIEW_PATHS: usize = 64;
/// The most items a list the user chooses holds: the places of the weather
/// card the user asked for (R-130), as phase 1 tried it (results/yn-310).
pub(crate) const MAX_CHOSEN: usize = 8;
/// The most numbers and texts a list takes of each item.
const MAX_SENT: usize = 4;
const MAX_SHOW: usize = 6;
/// The most decimals a number of the list is sent with: two are about a
/// kilometre, a city's point, never an exact place (lead decision 17130 §1).
const MAX_SENT_DECIMALS: u8 = 2;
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
    /// Spec 2: values the definition holds, which a step's query may take.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(crate) inputs: BTreeMap<String, Input>,
    /// Spec 2: the steps read before the source, in order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) before: Vec<Step>,
    /// Spec 2: the code that makes what Home shows of the reads, in place of
    /// a `display`, which is then `{}`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) transform: Option<Transform>,
    /// Spec 3: the page Home shows the source's answer in, in place of a
    /// `display`, which is then `{}`, and of a transform.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) view: Option<View>,
    /// Spec 3: the list the user chooses on Home whose numbers the source
    /// sends (choices.rs), by name: one at most.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(crate) choices: BTreeMap<String, Choice>,
}

/// A list the user chooses on Home (YN-310 PR B): what Home's search reads
/// for the text the user types, the numbers of a candidate the source is
/// sent (`send`) and the texts of it the user and the page are shown
/// (`show`), each at a pointer in a candidate, and how many items it holds.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Choice {
    pub(crate) search: Search,
    pub(crate) send: BTreeMap<String, Sent>,
    pub(crate) show: BTreeMap<String, String>,
    pub(crate) max: usize,
}

/// A list's search: an HTTPS GET with no header or key, whose query takes
/// the text typed (`{query}`) and may take Home's language (`{locale}`);
/// its candidates are the items at `each` in its answer.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Search {
    pub(crate) url: String,
    pub(crate) each: String,
}

/// A number a list sends of each item: at `path` in its candidate, in
/// `min..=max`, rounded to `decimals`.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Sent {
    pub(crate) path: String,
    pub(crate) min: f64,
    pub(crate) max: f64,
    pub(crate) decimals: u8,
}

/// A widget's own page (YN-310, spec 3): one HTML file, `html`, given the
/// values `fields` names and nothing else.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct View {
    pub(crate) fields: BTreeMap<String, ViewField>,
    pub(crate) html: String,
}

/// A value of a page's data, from the source's answer: what is at `path`, a
/// value or a list of values; or, with `each`, the list at that pointer
/// (the answer itself when it is empty; an object there is a list of one),
/// each item as the values its `take` names in it. Every value a page is
/// given is named by a pointer of its own that is not empty, so none takes
/// an answer, or an item of one, whole.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ViewField {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) each: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(crate) take: BTreeMap<String, String>,
}

/// What a view's field takes.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Shown<'a> {
    /// The value at a pointer.
    Value(&'a str),
    /// The list at a pointer, each item as the pointers named in it.
    Each(&'a str, &'a BTreeMap<String, String>),
}

impl ViewField {
    pub(crate) fn shown(&self) -> Option<Shown<'_>> {
        match (&self.path, &self.each) {
            (Some(path), None) if self.take.is_empty() => Some(Shown::Value(path)),
            (None, Some(each)) if !self.take.is_empty() => Some(Shown::Each(each, &self.take)),
            _ => None,
        }
    }
}

impl View {
    /// The SHA-256 of its page's bytes.
    pub(crate) fn sha256(&self) -> String {
        format!("{:x}", Sha256::digest(self.html.as_bytes()))
    }

    /// What the user is shown of it before trying or enabling it: its
    /// page's digest and size, and each value its data takes, by name, with
    /// its pointers.
    pub(crate) fn offered(&self) -> Value {
        serde_json::json!({"sha256": self.sha256(), "bytes": self.html.len(), "fields": self.fields})
    }
}

/// A transform (design r2 §2.2, §4): `code` defines `transform(input)`,
/// called with an object of the `fields` named and nothing else.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Transform {
    pub(crate) lang: String,
    pub(crate) fields: BTreeMap<String, Field>,
    pub(crate) code: String,
}

/// A field of a transform's input: the subtree of the source's answer at
/// `path`, the value a step kept (`keep`, as `step.field`), or the grant's
/// own history (`history: true`). Exactly one of them.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Field {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) keep: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) history: Option<bool>,
}

/// What a field takes.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Takes<'a> {
    Answer(&'a str),
    Kept(&'a str),
    History,
}

impl Field {
    pub(crate) fn takes(&self) -> Option<Takes<'_>> {
        match (&self.path, &self.keep, self.history) {
            (Some(path), None, None) => Some(Takes::Answer(path)),
            (None, Some(kept), None) => Some(Takes::Kept(kept)),
            (None, None, Some(true)) => Some(Takes::History),
            _ => None,
        }
    }
}

impl Transform {
    /// The SHA-256 of its code's bytes, which the user confirms running.
    pub(crate) fn sha256(&self) -> String {
        format!("{:x}", Sha256::digest(self.code.as_bytes()))
    }

    /// What the user is shown of it before trying or enabling it.
    pub(crate) fn view(&self) -> Code {
        Code { sha256: self.sha256(), bytes: self.code.len(), fields: self.fields.keys().cloned().collect() }
    }
}

/// A transform as it is offered: its code's digest and size, and the
/// fields its input takes, by name.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct Code {
    pub(crate) sha256: String,
    pub(crate) bytes: usize,
    pub(crate) fields: Vec<String>,
}

/// A value the definition holds: a text, a number or an integer.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Input {
    #[serde(rename = "type")]
    pub(crate) kind: String,
    pub(crate) value: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) max_length: Option<u32>,
}

/// A read before the source: an `http` source of its own, the values it
/// keeps of its answer, and how long they are cached.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Step {
    pub(crate) id: String,
    pub(crate) source: Source,
    pub(crate) keep: BTreeMap<String, Keep>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) cache_minutes: Option<u32>,
}

/// A value a step keeps: the JSON Pointer it is at, its type and its range.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Keep {
    pub(crate) path: String,
    #[serde(rename = "type")]
    pub(crate) kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) min: Option<serde_json::Number>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) max: Option<serde_json::Number>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) max_length: Option<u32>,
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
    /// The hosts it reads from, as keys are bound to them, in order.
    pub(crate) hosts: Vec<String>,
    /// Each slot whose key it sends, by name.
    pub(crate) slots: BTreeSet<String>,
    /// Each read, in order, the source last.
    pub(crate) steps: Vec<chain::StepView>,
    pub(crate) requests: chain::Requests,
    /// Its scheduled requests a day at most (`requests.scheduledMax`).
    pub(crate) requests_per_day: u32,
    /// The code it runs on its reads, if any.
    pub(crate) transform: Option<Code>,
}

/// A definition a later Core reads and this one cannot, as a later Core may
/// have kept and enabled before a rollback (design r2 §6.5, §8): readable as
/// the error of `parse` (`anyhow::Error::is`), whose text is the refusal
/// drafting gives. Nothing else is one: a definition refused as it is, also
/// with these codes, is not a later definition.
#[derive(Debug)]
pub(crate) enum Unsupported {
    /// A later spec: a whole number above `LATEST` (`spec_version`).
    Spec(u64),
}

impl std::fmt::Display for Unsupported {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Spec(version) => write!(f, "spec_version: this Core reads widget definitions of spec {}, not spec {version}", specs()),
        }
    }
}

impl std::error::Error for Unsupported {}

/// A definition, checked whole. The first refusal found is answered.
pub(crate) fn parse(value: &Value) -> Result<Spec> {
    ensure!(value.is_object(), "spec_invalid: a widget definition is a JSON object");
    let version = match value.get("spec").and_then(Value::as_u64) {
        Some(version) if SPECS.iter().any(|spec| u64::from(*spec) == version) => version,
        Some(version) if version > u64::from(LATEST) => return Err(Unsupported::Spec(version).into()),
        _ => bail!("spec_version: this Core reads widget definitions of spec {}", specs()),
    };
    if version == 1 {
        for field in ["inputs", "before", "transform"] {
            ensure!(value.get(field).is_none(),
                "spec_invalid: a spec 1 definition has no {field}; reads chained on one host and transforms are spec 2");
        }
    }
    if version < 3 {
        ensure!(value.get("view").is_none(), "spec_invalid: a spec {version} definition has no view; a page of its own is spec 3");
        ensure!(value.get("choices").is_none(),
            "spec_invalid: a spec {version} definition has no choices; a list the user chooses is spec 3");
    }
    match value.pointer("/source/type").and_then(Value::as_str) {
        Some("http" | "quota") => {}
        Some(other) => bail!("source: this Core reads only \"http\" and \"quota\" sources, not {other:?}"),
        None => bail!("source: a definition's source has a type"),
    }
    // serde names the field it stopped at; a definition holds no key, so its
    // message quotes nothing secret.
    if let Some(transform) = value.get("transform") {
        Transform::deserialize(transform).map_err(|error| anyhow!(
            "transform: a transform is {{\"lang\": \"js\", \"fields\": {{name: {{\"path\"|\"keep\"|\"history\": …}}}}, \"code\": \
             \"…\"}} ({error})"))?;
    }
    if let Some(view) = value.get("view") {
        View::deserialize(view).map_err(|error| anyhow!(
            "view: a view is {{\"fields\": {{name: {{\"path\": pointer}} | {{\"each\": pointer, \"take\": {{name: pointer}}}}}}, \
             \"html\": \"…\"}} ({error})"))?;
        let mut beside = value.clone();
        beside["view"]["html"] = Value::String(String::new());
        ensure!(serde_json::to_vec(&beside).map_or(usize::MAX, |bytes| bytes.len()) <= MAX_BESIDE_PAGE,
            "view: a definition with a page of its own is at most {} KiB beside its page", MAX_BESIDE_PAGE >> 10);
    }
    if let Some(choices) = value.get("choices") {
        BTreeMap::<String, Choice>::deserialize(choices).map_err(|error| anyhow!(
            "choices: a list is {{name: {{\"search\": {{\"url\", \"each\"}}, \"send\": {{name: {{\"path\", \"min\", \"max\", \
             \"decimals\"}}}}, \"show\": {{name: pointer}}, \"max\": n}}}} ({error})"))?;
    }
    let spec = Spec::deserialize(value).map_err(|error| anyhow!("spec_invalid: {error}"))?;
    spec.check()?;
    Ok(spec)
}

impl Spec {
    fn check(&self) -> Result<()> {
        ensure!(SPECS.contains(&self.spec), "spec_version: this Core reads widget definitions of spec {}", specs());
        let title = self.title.chars().count();
        ensure!((1..=MAX_TITLE).contains(&title) && !self.title.chars().any(char::is_control) && self.title.trim() == self.title,
            "title: a title is 1 to {MAX_TITLE} characters, with no control characters or spaces at its ends");
        ensure!((1..=MAX_INTERVAL).contains(&self.interval_minutes), "interval: intervalMinutes is 1 to {MAX_INTERVAL}");
        ensure!(["small", "wide", "large"].contains(&self.size.as_str()), "size: size is small, wide or large");
        ensure!(!self.is_quota() || self.interval_minutes >= QUOTA_MINUTES,
            "interval: a usage widget reads every {QUOTA_MINUTES} minutes or more, as often as the quota reader reads at most");
        if self.spec == 1 || self.is_quota() {
            self.source.check()?;
        }
        self.check_chain()?;
        if let Some(view) = &self.view {
            ensure!(!self.is_quota(), "view: a usage widget shows the quota reader's readings, never a page");
            ensure!(self.transform.is_none(), "view: a definition shows its page or a transform's output, never both");
            view.check(&chain::reads(self)?)?;
        }
        if !self.choices.is_empty() {
            self.check_choices()?;
        }
        self.display.check(self.is_quota(), self.transform.is_some(), self.view.is_some())?;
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

    /// What enabling this version lets it reach: every read, in order.
    pub(crate) fn needs(&self) -> Result<Needs> {
        let reads = chain::reads(self)?;
        let hosts: BTreeSet<String> = reads.iter().map(|read| read.host().to_owned()).collect();
        let requests = chain::requests(self.interval_minutes, &reads);
        Ok(Needs {
            hosts: hosts.into_iter().collect(),
            slots: reads.iter().flat_map(chain::Read::slots).collect(),
            steps: reads.iter().map(|read| chain::view(read, &self.inputs)).collect(),
            requests,
            requests_per_day: requests.scheduled_max,
            transform: self.transform.as_ref().map(Transform::view),
        })
    }

    /// Spec 2's own rules (design r2 §2.2): its inputs and steps, where each
    /// placeholder may be and what it may take, and that every value kept is
    /// taken, by a step on the host it came from.
    fn check_chain(&self) -> Result<()> {
        // A spec 1 URL is read as written; parse refused its having either.
        if self.spec == 1 {
            return Ok(());
        }
        if self.is_quota() {
            ensure!(self.inputs.is_empty() && self.before.is_empty() && self.transform.is_none(),
                "source: a usage widget shows the quota reader's readings: it has no inputs, no steps before its source and no \
                 transform");
            return Ok(());
        }
        ensure!(self.inputs.len() <= MAX_INPUTS, "inputs: at most {MAX_INPUTS} inputs");
        for (name, input) in &self.inputs {
            ensure!(chain::value_name(name), "inputs: an input is named by 1 to 24 of a-z, 0-9 and _, starting with a letter");
            input.check(name)?;
        }
        ensure!(self.before.len() < chain::MAX_STEPS, "steps: at most {} steps before the source", chain::MAX_STEPS - 1);
        let mut ids = BTreeSet::new();
        for step in &self.before {
            ensure!(chain::step_id(&step.id) && !RESERVED_STEPS.contains(&step.id.as_str()) && !self.inputs.contains_key(&step.id)
                && !self.choices.contains_key(&step.id) && ids.insert(step.id.as_str()),
                "steps: a step's id is 1 to 16 of a-z, 0-9 and -, starting with a letter, its own, and neither an input's name, \
                 source nor history");
            ensure!((1..=MAX_STEP_KEEPS).contains(&step.keep.len()), "keep: step {} keeps 1 to {MAX_STEP_KEEPS} values", step.id);
            for (name, keep) in &step.keep {
                ensure!(chain::value_name(name), "keep: a kept value is named by 1 to 24 of a-z, 0-9 and _, starting with a letter");
                keep.check(&step.id, name)?;
            }
            ensure!(step.cache_minutes.is_none_or(|minutes| CACHE_MINUTES.contains(&minutes)),
                "cache: step {}'s cacheMinutes is a whole number from {} to {}", step.id, CACHE_MINUTES.start(), CACHE_MINUTES.end());
        }
        let kept: usize = self.before.iter().map(|step| step.keep.len()).sum();
        ensure!(kept <= MAX_KEEPS, "keep: a definition keeps at most {MAX_KEEPS} values in all");
        let reads = chain::reads(self)?;
        let (mut taken, mut chosen) = (BTreeSet::new(), BTreeSet::new());
        for (i, read) in reads.iter().enumerate() {
            for (name, value) in &read.source.headers {
                ensure!(!value.contains(['{', '}']), "header: {name}'s value is fixed; a value goes only in a query parameter");
            }
            let mut most = read.template.literal_len();
            for from in read.template.origins() {
                most += match from {
                    chain::Origin::Input(name) => {
                        self.inputs.get(name).with_context(|| format!("reference: {{{name}}} in step {} names no input", read.id))?.most()
                    }
                    chain::Origin::Kept { step, field } => {
                        let (earlier, keep) = reads[..i].iter()
                            .find_map(|earlier| (earlier.id == *step).then(|| earlier.keep.get(field).map(|keep| (earlier, keep))).flatten())
                            .with_context(|| format!("reference: {{{step}.{field}}} in step {} is no value a step before it keeps", read.id))?;
                        ensure!(earlier.host() == read.host(),
                            "flow: {step}.{field} comes from {} and is never sent to {}: a value goes back only to the host it came from, \
                             even when both hosts are granted", earlier.host(), read.host());
                        taken.insert(format!("{step}.{field}"));
                        keep.most()
                    }
                    // The user's list: the source alone sends it, each item's number and a comma.
                    chain::Origin::Choice { choice, field } => {
                        let list = self.choices.get(choice).filter(|list| list.send.contains_key(field)).with_context(|| {
                            format!("reference: {{{choice}.{field}}} in step {} is no number a list the user chooses sends", read.id)
                        })?;
                        ensure!(i + 1 == reads.len(), "flow: {choice}.{field}, a number of the list the user chooses, is sent by the \
                            source alone, never by step {}", read.id);
                        chosen.insert(format!("{choice}.{field}"));
                        list.max * (chain::most("number", 0) + 3)
                    }
                };
            }
            ensure!(most <= address::MAX_URL,
                "url_too_long: step {}'s URL could be {most} bytes once its values are written; a URL is at most {} bytes", read.id,
                address::MAX_URL);
        }
        if let Some(transform) = &self.transform {
            transform.check(&self.before, &mut taken)?;
        }
        for (name, list) in &self.choices {
            for field in list.send.keys() {
                ensure!(chosen.contains(&format!("{name}.{field}")),
                    "choices: {name}.{field} is a number the list sends that the source takes nowhere; the source takes each of them");
            }
        }
        for step in &self.before {
            for field in step.keep.keys() {
                ensure!(taken.contains(&format!("{}.{field}", step.id)),
                    "unused_step: {}.{field} is kept but no later step or transform takes it; keep only what a later step sends \
                     or the transform takes", step.id);
            }
        }
        Ok(())
    }
}

impl Spec {
    /// A list the user chooses (YN-310 PR B): one, for a page of its own;
    /// its search an `https://` GET as a step's is, with no header or key,
    /// whose query takes the text typed (`{query}`) once, may take Home's
    /// language (`{locale}`) and takes nothing else; 1 to `MAX_SENT` numbers
    /// sent, each at a pointer of its own, in a range, with at most
    /// `MAX_SENT_DECIMALS` decimals; 1 to `MAX_SHOW` texts shown, each at a
    /// pointer of its own; 1 to `MAX_CHOSEN` items. The source takes each
    /// number and no other read takes one (`check_chain`), and its page
    /// takes one value of each item, every field by `each`.
    fn check_choices(&self) -> Result<()> {
        let view = self.view.as_ref().context("choices: a list the user chooses is read for a page of its own (view)")?;
        ensure!(self.choices.len() == 1, "choices: a definition has one list the user chooses");
        for (name, choice) in &self.choices {
            ensure!(chain::value_name(name) && !self.inputs.contains_key(name),
                "choices: a list is named by 1 to 24 of a-z, 0-9 and _, starting with a letter, and not as an input is");
            let search = chain::search(choice).map_err(|error| anyhow!("choices: its search is read as a step is ({error:#})"))?;
            let origins: Vec<&chain::Origin> = search.template.origins().collect();
            let named = |wanted: &str| origins.iter().filter(|from| matches!(from, chain::Origin::Input(name) if name == wanted)).count();
            ensure!(named("query") == 1 && named("locale") <= 1 && origins.len() == named("query") + named("locale"),
                "choices: its search's URL takes the text typed as {{query}}, once, may take Home's language as {{locale}}, and \
                 takes nothing else");
            pointer(&choice.search.each, "choices")?;
            ensure!((1..=MAX_SENT).contains(&choice.send.len()), "choices: a list sends 1 to {MAX_SENT} numbers of each item");
            for (field, sent) in &choice.send {
                ensure!(chain::value_name(field), "choices: a number sent is named by 1 to 24 of a-z, 0-9 and _, starting with a letter");
                pointer(&sent.path, "choices")?;
                ensure!(!sent.path.is_empty() && sent.min.is_finite() && sent.max.is_finite() && sent.min < sent.max
                    && sent.decimals <= MAX_SENT_DECIMALS,
                    "choices: {name}.{field} is a number at a pointer of its own, from min to max (min < max), with 0 to \
                     {MAX_SENT_DECIMALS} decimals");
            }
            ensure!((1..=MAX_SHOW).contains(&choice.show.len()), "choices: a list shows 1 to {MAX_SHOW} texts of each item");
            for (field, path) in &choice.show {
                ensure!(chain::value_name(field), "choices: a text shown is named by 1 to 24 of a-z, 0-9 and _, starting with a letter");
                pointer(path, "choices")?;
                ensure!(!path.is_empty(), "choices: {name}'s text {field} is at a pointer of its own");
            }
            ensure!((1..=MAX_CHOSEN).contains(&choice.max), "choices: a list holds 1 to {MAX_CHOSEN} items (max)");
        }
        ensure!(view.fields.values().all(|field| matches!(field.shown(), Some(Shown::Each(..)))),
            "view: the page of a list the user chooses takes one value of each item: every field is {{\"each\", \"take\"}}");
        Ok(())
    }
}

impl Transform {
    /// Its own rules (design r2 §2.2): `js`, 1 to 32 KiB of code, 1 to 16
    /// fields, each naming one thing it takes; a kept value it takes is one
    /// a step keeps, and counts as taken.
    fn check(&self, before: &[Step], taken: &mut BTreeSet<String>) -> Result<()> {
        ensure!(self.lang == LANG, "transform: a transform is written in js (lang \"js\")");
        ensure!((1..=MAX_CODE).contains(&self.code.len()), "transform: its code is 1 to {MAX_CODE} bytes");
        ensure!((1..=MAX_FIELDS).contains(&self.fields.len()), "transform: its input takes 1 to {MAX_FIELDS} fields");
        for (name, field) in &self.fields {
            ensure!(chain::value_name(name), "transform: a field is named by 1 to 24 of a-z, 0-9 and _, starting with a letter");
            match field.takes() {
                Some(Takes::Answer(path)) => pointer(path, "transform")?,
                Some(Takes::Kept(kept)) => {
                    let known = kept.split_once('.').is_some_and(|(step, field)| {
                        before.iter().any(|earlier| earlier.id == step && earlier.keep.contains_key(field))
                    });
                    ensure!(known, "transform: field {name} takes {kept}, which no step before the source keeps");
                    taken.insert(kept.to_owned());
                }
                Some(Takes::History) => {}
                None => bail!("transform: field {name} is {{\"path\": a JSON Pointer into the source's answer}}, {{\"keep\": \
                    \"step.field\"}} or {{\"history\": true}}"),
            }
        }
        Ok(())
    }
}

impl View {
    /// Its own rules (YN-310): no read with a key, before steps' or the
    /// source's (`secretHeaders`): a page is never shown what a key reads,
    /// and a definition without a page keeps its keys as before; 1 to
    /// `MAX_HTML` bytes of page, with no control character but tab, line
    /// feed and carriage return; 1 to `MAX_FIELDS` fields, each a value at a
    /// pointer or a list's items, each item 1 or more values at pointers of
    /// their own, `MAX_VIEW_PATHS` pointers in all.
    ///
    /// And no pointer that ends in the name of a parameter the source sends
    /// from an input or a step's value (`latitude` where the URL has
    /// `latitude={lat}`): a guard against handing the page an answer's echo
    /// of what was sent by that name, and nothing more. It does not tell a
    /// public value from a private one: what the page may be given is what
    /// the user is shown and confirms, each value by its pointer (the
    /// offer's `view`), from a source that holds no key.
    fn check(&self, reads: &[chain::Read]) -> Result<()> {
        if let Some(read) = reads.iter().find(|read| !read.slots().is_empty()) {
            bail!("view: a definition with a page of its own reads no source with a key (secretHeaders), and {} does; keep the \
                   key in a definition without a page", read.named().map_or_else(|| "its source".to_owned(), |step| format!("step {step}")));
        }
        ensure!((1..=MAX_HTML).contains(&self.html.len()), "view: its html is 1 to {MAX_HTML} bytes");
        ensure!(!self.html.chars().any(|c| c.is_control() && !matches!(c, '\t' | '\n' | '\r')),
            "view: its html has no control characters but tab, line feed and carriage return");
        ensure!((1..=MAX_FIELDS).contains(&self.fields.len()), "view: its data takes 1 to {MAX_FIELDS} fields");
        let sent: BTreeSet<&str> = reads.last().map(|source| source.template.sent_params().collect()).unwrap_or_default();
        let named = |path: &str, at: &str| -> Result<()> {
            pointer(path, "view")?;
            ensure!(!path.is_empty(), "view: {at} names a value by a pointer of its own, never the answer or an item whole (\"\")");
            let last = path.rsplit('/').next().unwrap_or_default().replace("~1", "/").replace("~0", "~");
            ensure!(!sent.contains(last.as_str()),
                "view: {at} takes {path:?}, which ends in {last}, the name of a parameter the source sends: a page is not given an \
                 answer's echo of what a read sends by that name");
            Ok(())
        };
        let mut paths = 0;
        for (name, field) in &self.fields {
            ensure!(chain::value_name(name), "view: a field is named by 1 to 24 of a-z, 0-9 and _, starting with a letter");
            match field.shown() {
                Some(Shown::Value(path)) => {
                    named(path, name)?;
                    paths += 1;
                }
                Some(Shown::Each(each, take)) => {
                    pointer(each, "view")?;
                    for (item, path) in take {
                        ensure!(chain::value_name(item),
                            "view: a value of {name}'s items is named by 1 to 24 of a-z, 0-9 and _, starting with a letter");
                        named(path, &format!("{name}.{item}"))?;
                    }
                    paths += 1 + take.len();
                }
                None => bail!("view: field {name} is {{\"path\": pointer}} or {{\"each\": pointer, \"take\": {{name: pointer, …}}}}"),
            }
        }
        ensure!(paths <= MAX_VIEW_PATHS, "view: its fields name at most {MAX_VIEW_PATHS} pointers in all");
        Ok(())
    }
}

/// The specs this Core reads, as a refusal names them.
fn specs() -> String {
    let all: Vec<String> = SPECS.iter().map(u32::to_string).collect();
    match all.split_last() {
        Some((last, [])) => last.clone(),
        Some((last, rest)) => format!("{} and {last}", rest.join(", ")),
        None => String::new(),
    }
}

impl Input {
    fn check(&self, name: &str) -> Result<()> {
        match (self.kind.as_str(), &self.value) {
            ("text", Value::String(text)) => {
                let max = self.max_length.unwrap_or(DEFAULT_TEXT);
                ensure!((1..=MAX_TEXT).contains(&max), "inputs: {name}'s maxLength is 1 to {MAX_TEXT} bytes");
                ensure!(text.len() <= max as usize && !text.chars().any(char::is_control),
                    "inputs: {name} is at most {max} bytes of text, with no control characters");
            }
            ("integer", value) => ensure!(self.max_length.is_none() && value.as_i64().is_some(),
                "inputs: {name} is an integer (a whole JSON number)"),
            ("number", value) => ensure!(self.max_length.is_none() && value.is_number() && self.typed_text().is_some(),
                "inputs: {name} is a finite number written in at most 32 characters"),
            _ => bail!("inputs: {name} is {{\"type\": \"text\"|\"number\"|\"integer\", \"value\": …}} with a value of its type"),
        }
        Ok(())
    }

    fn typed_text(&self) -> Option<String> {
        let value = self.value.as_f64().filter(|value| value.is_finite())?;
        Some(value.to_string()).filter(|text| text.len() <= 32)
    }

    /// As a URL takes it.
    pub(crate) fn typed(&self) -> chain::Typed {
        match (self.kind.as_str(), &self.value) {
            ("integer", value) => chain::Typed::Integer(value.as_i64().unwrap_or_default()),
            ("number", value) => chain::Typed::Number(value.as_f64().unwrap_or_default()),
            (_, value) => chain::Typed::Text(value.as_str().unwrap_or_default().to_owned()),
        }
    }

    fn most(&self) -> usize {
        chain::most(&self.kind, self.max_length.unwrap_or(DEFAULT_TEXT) as usize)
    }
}

impl Keep {
    fn check(&self, step: &str, name: &str) -> Result<()> {
        pointer(&self.path, "keep")?;
        let whole = |number: &Option<serde_json::Number>| number.as_ref().is_none_or(|n| n.as_i64().is_some());
        let finite = |number: &Option<serde_json::Number>| number.as_ref().is_none_or(|n| n.as_f64().is_some_and(f64::is_finite));
        let ordered = match (&self.min, &self.max) {
            (Some(min), Some(max)) => min.as_f64() <= max.as_f64(),
            _ => true,
        };
        match self.kind.as_str() {
            "number" => ensure!(self.max_length.is_none() && finite(&self.min) && finite(&self.max) && ordered,
                "keep: {step}.{name} is a number, with a finite min and max if any, min no more than max"),
            "integer" => ensure!(self.max_length.is_none() && whole(&self.min) && whole(&self.max) && ordered,
                "keep: {step}.{name} is an integer, with a whole min and max if any, min no more than max"),
            "text" => ensure!(self.min.is_none() && self.max.is_none() && self.max_length.is_none_or(|max| (1..=MAX_TEXT).contains(&max)),
                "keep: {step}.{name} is a text of maxLength 1 to {MAX_TEXT} bytes, with no min or max"),
            _ => bail!("keep: {step}.{name}'s type is number, integer or text"),
        }
        Ok(())
    }

    /// A kept text's longest, in bytes.
    pub(crate) fn text_max(&self) -> usize {
        self.max_length.unwrap_or(DEFAULT_TEXT) as usize
    }

    fn most(&self) -> usize {
        chain::most(&self.kind, self.text_max())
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
    fn check(&self, quota: bool, transform: bool, view: bool) -> Result<()> {
        let empty = self.metrics.is_empty() && self.line.is_none() && self.history.is_none() && self.quota.is_none();
        if transform {
            ensure!(empty, "transform: a definition with a transform shows what it returns, so its display is {{}}");
            return Ok(());
        }
        if view {
            ensure!(empty, "view: a definition with a view shows its page, so its display is {{}}");
            return Ok(());
        }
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
            pointer(&metric.path, "display")?;
            unit(metric.unit.as_deref())?;
            ensure!(metric.decimals.is_none_or(|d| d <= MAX_DECIMALS), "display: decimals is 0 to {MAX_DECIMALS}");
        }
        if let Some(line) = &self.line {
            label(&line.label)?;
            pointer(&line.x, "display")?;
            pointer(&line.y, "display")?;
            unit(line.unit.as_deref())?;
        }
        if let Some(history) = &self.history {
            label(&history.label)?;
            pointer(&history.path, "display")?;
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
/// only `~0` or `~1`. Refused with `code`.
fn pointer(path: &str, code: &str) -> Result<()> {
    let escapes = path.split('~').skip(1).all(|after| after.starts_with('0') || after.starts_with('1'));
    ensure!(path.len() <= MAX_POINTER && (path.is_empty() || path.starts_with('/')) && escapes
        && !path.chars().any(char::is_control),
        "{code}: {path:?} is not a JSON Pointer (RFC 6901) of at most {MAX_POINTER} bytes");
    Ok(())
}
