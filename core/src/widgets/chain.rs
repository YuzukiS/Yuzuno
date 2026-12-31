//! A widget's reads: one, or a chain of them on one host (YN-296 phase 2,
//! design r2 §§1–3, PR 2-1, with the lead's decisions in task comment 15806).
//!
//! A definition of spec 2 may read up to `MAX_STEPS − 1` steps (`before`)
//! before its source, each an HTTPS GET planned and checked as any read is
//! (fetch.rs `plan`). A step keeps a few typed values of its answer (`keep`);
//! a later step's URL takes them, or one of the definition's own `inputs`,
//! as the whole value of a query parameter (`name={city}`,
//! `latitude={geo.lat}`). Nothing else of an answer goes on: the rest of it
//! is dropped when its step ends and kept nowhere.
//!
//! - **A value goes back only to the host it came from** (15806 D1). A value
//!   kept from a step's answer carries that step's host, and only a step
//!   whose URL names the very same host (name and port, over HTTPS) takes
//!   it, through any steps between and from the cache alike. Drafting
//!   refuses a definition that would send one elsewhere (spec.rs, `flow`),
//!   and every URL written asserts it again. Two hosts both granted are two
//!   places a widget reads, never a way to pass a value between them. An
//!   input, which the definition itself holds, may go to any step.
//! - **A value never changes a URL's shape.** A placeholder is only a query
//!   parameter's whole value; the path, host and port are fixed. A value is
//!   written as RFC 3986 unreserved characters, every other byte `%XX`, so a
//!   `/`, `?`, `&`, `=` or `#` in it is data. The URL written is checked
//!   again: at most 2048 bytes (`url_too_long`), and the step's own host
//!   (`destination_refused`).
//! - **Typed values.** A value kept is a finite number in its range, an
//!   integer in its range, or a short text with no control character and no
//!   redacted key (`keep_missing`, `keep_type`); a number that would be
//!   written longer than 32 characters is not sent (`keep_format`).
//!
//! A spec 1 definition is one read of its URL exactly as written: nothing in
//! it is a placeholder.
use super::{
    address,
    fetch::{Class, Failure},
    secrets::REDACTED,
    spec::{Choice, Input, Keep, Source, Spec},
    store,
};
use anyhow::{bail, ensure, Result};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

/// The most reads a definition makes, its source included: the top of
/// `maxSteps`' range (limits.rs `RunLimits`).
pub(crate) const MAX_STEPS: usize = 5;
/// A chain's last read, the one Home shows: a step's failure is named after
/// it (`http_500@geo`) except this one's.
pub(crate) const SOURCE: &str = "source";
/// A list's search (choices.rs), as its read is named.
pub(crate) const SEARCH: &str = "search";
/// The longest a number or an integer is written in a URL (design r2 §3.2).
const MAX_NUMBER: usize = 32;
const MAX_INTEGER: usize = 20;
const MINUTES_PER_DAY: u32 = 1440;
const PLACEHOLDER: &str = "url: a placeholder is a query parameter's whole value, as name={city} or latitude={geo.lat}; the \
    scheme, host, port, path and parameter names are fixed";

/// What a URL's placeholder takes: one of the definition's inputs, or a value
/// a step before it kept.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Origin {
    Input(String),
    Kept { step: String, field: String },
    /// A number of the list the user chose on Home (choices.rs): each
    /// item's, in the list's order, joined by commas. Only a source takes
    /// one (spec.rs).
    Choice { choice: String, field: String },
}

impl Origin {
    /// As the offer names it: `inputs.city`, `geo.lat`.
    pub(crate) fn name(&self) -> String {
        match self {
            Origin::Input(name) => format!("inputs.{name}"),
            Origin::Kept { step, field } => format!("{step}.{field}"),
            Origin::Choice { choice, field } => format!("{choice}.{field}"),
        }
    }
}

#[derive(Clone, Debug)]
enum Part {
    /// A query part as written, `count=1`.
    Literal(String),
    /// `param={…}`: the parameter, and what its value takes.
    Value { param: String, from: Origin },
}

/// A read's URL as the definition writes it: fixed, but for the query values
/// its placeholders name.
#[derive(Clone, Debug)]
pub(crate) struct Template {
    base: String,
    query: Option<Vec<Part>>,
    host: String,
    path: String,
}

impl Template {
    /// `url`, with its placeholders when `placeholders` (spec 2), or exactly
    /// as written. Refused as `url` (a placeholder anywhere but a whole
    /// query value) or as the URL itself is (address.rs).
    pub(crate) fn parse(url: &str, placeholders: bool) -> Result<Template> {
        let (base, query) = match url.split_once('?') {
            Some((base, query)) => (base, Some(query)),
            None => (url, None),
        };
        ensure!(!placeholders || !base.contains(['{', '}']), "{PLACEHOLDER}");
        let query = query.map(|query| query.split('&').map(|part| part_of(part, placeholders)).collect::<Result<Vec<_>>>()).transpose()?;
        let mut template = Template { base: base.into(), query, host: String::new(), path: String::new() };
        let (uri, host) = address::url(&template.sample())?;
        template.host = host.authority();
        template.path = uri.path().into();
        Ok(template)
    }

    /// The host it reads, as a grant and a key's binding name it.
    pub(crate) fn host(&self) -> &str {
        &self.host
    }

    /// The path it reads.
    pub(crate) fn path(&self) -> &str {
        &self.path
    }

    /// Each query parameter that takes a number of list `name`, with the
    /// number it takes, in order.
    pub(crate) fn chosen(&self, name: &str) -> Vec<(String, String)> {
        self.query.iter().flatten().filter_map(|part| match part {
            Part::Value { param, from: Origin::Choice { choice, field } } if choice == name => Some((param.clone(), field.clone())),
            _ => None,
        }).collect()
    }

    /// A placeholder that names a list the user chooses (`place.lat`, as a
    /// step's value is named: no step has a list's name, spec.rs) takes that
    /// list's numbers.
    fn choose(&mut self, names: &BTreeSet<&str>) {
        for part in self.query.iter_mut().flatten() {
            if let Part::Value { from, .. } = part {
                if let Origin::Kept { step, field } = from {
                    if names.contains(step.as_str()) {
                        let (choice, field) = (std::mem::take(step), std::mem::take(field));
                        *from = Origin::Choice { choice, field };
                    }
                }
            }
        }
    }

    /// Every value its URL takes, in order.
    pub(crate) fn origins(&self) -> impl Iterator<Item = &Origin> {
        self.query.iter().flatten().filter_map(|part| match part {
            Part::Value { from, .. } => Some(from),
            Part::Literal(_) => None,
        })
    }

    /// The query parameters whose value it takes from an input or a step,
    /// by name, as written.
    pub(crate) fn sent_params(&self) -> impl Iterator<Item = &str> {
        self.query.iter().flatten().filter_map(|part| match part {
            Part::Value { param, .. } => Some(param.as_str()),
            Part::Literal(_) => None,
        })
    }

    /// Its URL with each placeholder written as `value` says.
    fn write(&self, mut value: impl FnMut(&Origin) -> String) -> String {
        let mut url = self.base.clone();
        if let Some(parts) = &self.query {
            url.push('?');
            for (i, part) in parts.iter().enumerate() {
                if i > 0 {
                    url.push('&');
                }
                match part {
                    Part::Literal(raw) => url.push_str(raw),
                    Part::Value { param, from } => {
                        url.push_str(param);
                        url.push('=');
                        url.push_str(&value(from));
                    }
                }
            }
        }
        url
    }

    /// The URL a draft is checked as: each value `0`.
    pub(crate) fn sample(&self) -> String {
        self.write(|_| "0".into())
    }

    /// Its bytes without the values its placeholders take.
    pub(crate) fn literal_len(&self) -> usize {
        self.write(|_| String::new()).len()
    }

    /// The URL to send: each value written in its place, from `inputs` or
    /// from `kept`, each kept value only if it came from this very host.
    pub(crate) fn url(&self, inputs: &Inputs, kept: &Values) -> Result<String, Fault> {
        let mut fault = None;
        let url = self.write(|from| {
            let written = match from {
                Origin::Input(name) => inputs.get(name).ok_or(Fault::Reference).and_then(Typed::text),
                Origin::Kept { step, field } => match kept.get(&format!("{step}.{field}")) {
                    None => Err(Fault::Reference),
                    Some(value) if value.host != self.host => Err(Fault::Flow),
                    Some(value) => value.value.text(),
                },
                // The user's input to this card, which its chain holds as `place.lat` (authorize.rs `Chain`).
                Origin::Choice { choice, field } => inputs.get(&format!("{choice}.{field}")).ok_or(Fault::Reference).and_then(Typed::text),
            };
            written.map(|text| encode(&text)).unwrap_or_else(|error| {
                fault.get_or_insert(error);
                String::new()
            })
        });
        if let Some(fault) = fault {
            return Err(fault);
        }
        if url.len() > address::MAX_URL {
            return Err(Fault::UrlTooLong);
        }
        match address::url(&url) {
            Ok((_, host)) if host.authority() == self.host => Ok(url),
            _ => Err(Fault::Read(Failure::DestinationRefused)),
        }
    }

    /// Each query parameter it sends and where its value comes from, as the
    /// offer shows them.
    fn sends(&self, inputs: &BTreeMap<String, Input>) -> Vec<Send> {
        self.query.iter().flatten().map(|part| match part {
            Part::Literal(raw) => match raw.split_once('=') {
                Some((param, value)) => Send { param: param.into(), from: None, value: Some(json!(value)) },
                None => Send { param: raw.clone(), from: None, value: None },
            },
            Part::Value { param, from } => Send {
                param: param.clone(),
                from: Some(from.name()),
                value: match from {
                    Origin::Input(name) => inputs.get(name).map(|input| input.value.clone()),
                    Origin::Kept { .. } | Origin::Choice { .. } => None,
                },
            },
        }).collect()
    }
}

fn part_of(part: &str, placeholders: bool) -> Result<Part> {
    if !placeholders || !part.contains(['{', '}']) {
        return Ok(Part::Literal(part.into()));
    }
    let Some((param, value)) = part.split_once('=') else { bail!("{PLACEHOLDER}") };
    let inner = value.strip_prefix('{').and_then(|value| value.strip_suffix('}')).filter(|inner| !inner.contains(['{', '}']));
    let (Some(inner), false) = (inner, param.contains(['{', '}'])) else { bail!("{PLACEHOLDER}") };
    let from = match inner.split_once('.') {
        Some((step, field)) if step_id(step) && value_name(field) => Origin::Kept { step: step.into(), field: field.into() },
        None if value_name(inner) => Origin::Input(inner.into()),
        _ => bail!("url: {{{inner}}} names no input (a-z, 0-9 and _) or a step's kept value (step.name)"),
    };
    Ok(Part::Value { param: param.into(), from })
}

/// An input's or a kept value's name: `[a-z][a-z0-9_]{0,23}`.
pub(crate) fn value_name(name: &str) -> bool {
    (1..=24).contains(&name.len()) && name.as_bytes()[0].is_ascii_lowercase()
        && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

/// A step's id: `[a-z][a-z0-9-]{0,15}`.
pub(crate) fn step_id(id: &str) -> bool {
    (1..=16).contains(&id.len()) && id.as_bytes()[0].is_ascii_lowercase()
        && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// RFC 3986: unreserved characters as they are, every other byte `%XX`.
pub(crate) fn encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// A value a URL takes.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(untagged)]
pub(crate) enum Typed {
    Integer(i64),
    Number(f64),
    Text(String),
}

impl Typed {
    /// As a URL writes it, before encoding.
    fn text(&self) -> Result<String, Fault> {
        match self {
            Typed::Integer(value) => Ok(value.to_string()),
            Typed::Number(value) => Some(value.to_string()).filter(|text| text.len() <= MAX_NUMBER).ok_or(Fault::KeepFormat),
            Typed::Text(text) => Ok(text.clone()),
        }
    }
}

/// A value kept from a step's answer, with the host that answered it.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Kept {
    pub(crate) value: Typed,
    pub(crate) host: String,
}

/// The values a run kept so far, by `step.field`.
pub(crate) type Values = BTreeMap<String, Kept>;
/// A definition's inputs, by name.
pub(crate) type Inputs = BTreeMap<String, Typed>;

/// Why a step of a chain gave nothing. Its text is its code.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Fault {
    Read(Failure),
    /// Nothing at a kept value's pointer.
    KeepMissing,
    /// Something there, but not a value of the kept type and range.
    KeepType,
    /// A number written longer than `MAX_NUMBER` characters.
    KeepFormat,
    UrlTooLong,
    /// A value the URL takes is not there (a definition that bypassed its
    /// checks: never one drafted).
    Reference,
    /// A value would go to another host than the one it came from.
    Flow,
    RunTimeout,
    RunTooLarge,
    /// More reads than the user's `maxSteps`.
    Steps,
}

impl Fault {
    pub(crate) fn code(&self) -> String {
        match self {
            Fault::Read(failure) => failure.code(),
            Fault::KeepMissing => "keep_missing".into(),
            Fault::KeepType => "keep_type".into(),
            Fault::KeepFormat => "keep_format".into(),
            Fault::UrlTooLong => "url_too_long".into(),
            Fault::Reference => "reference".into(),
            Fault::Flow => "flow".into(),
            Fault::RunTimeout => "run_timeout".into(),
            Fault::RunTooLarge => "run_too_large".into(),
            Fault::Steps => "steps".into(),
        }
    }

    pub(crate) fn class(&self) -> Class {
        match self {
            Fault::Read(failure) => failure.class(),
            Fault::RunTimeout => Class::Temporary,
            _ => Class::Permanent,
        }
    }
}

/// One read of a definition, in order: each step before its source, then
/// the source (`SOURCE`).
#[derive(Clone, Debug)]
pub(crate) struct Read {
    pub(crate) id: String,
    pub(crate) source: Source,
    pub(crate) template: Template,
    pub(crate) keep: BTreeMap<String, Keep>,
    pub(crate) cache_minutes: Option<u32>,
}

impl Read {
    pub(crate) fn host(&self) -> &str {
        self.template.host()
    }

    /// The key slots it sends.
    pub(crate) fn slots(&self) -> BTreeSet<String> {
        self.source.secret_headers.values().cloned().collect()
    }

    /// Its source, reading `url`.
    pub(crate) fn at(&self, url: String) -> Source {
        Source { url, ..self.source.clone() }
    }

    /// Its id where a failure names it: none for the source.
    pub(crate) fn named(&self) -> Option<&str> {
        (self.id != SOURCE).then_some(self.id.as_str())
    }

    /// Whether its URL takes a value of a step before it.
    pub(crate) fn takes_kept(&self) -> bool {
        self.template.origins().any(|from| matches!(from, Origin::Kept { .. }))
    }

    /// What it keeps of an answer and for how long, as its cached values are
    /// kept apart by (design r2 §3.4).
    pub(crate) fn mapping(&self) -> String {
        store::digest(&json!({"keep": self.keep, "cacheMinutes": self.cache_minutes}))
    }

    /// Its kept values from `answer`, each with this host, into `kept`.
    pub(crate) fn keep_from(&self, answer: &Value, kept: &mut Values) -> Result<(), Fault> {
        for (field, keep) in &self.keep {
            let value = take(keep, answer)?;
            kept.insert(format!("{}.{field}", self.id), Kept { value, host: self.host().into() });
        }
        Ok(())
    }

    /// The values of `kept` this step kept.
    pub(crate) fn kept_of(&self, kept: &Values) -> Values {
        let prefix = format!("{}.", self.id);
        kept.iter().filter(|(name, _)| name.starts_with(&prefix)).map(|(name, value)| (name.clone(), value.clone())).collect()
    }
}

/// Every read of an `http` definition, in order, each URL checked as a
/// draft is (spec.rs).
pub(crate) fn reads(spec: &Spec) -> Result<Vec<Read>> {
    let chained = spec.spec >= 2;
    let mut reads = Vec::with_capacity(spec.before.len() + 1);
    for step in &spec.before {
        reads.push(read(&step.id, &step.source, step.keep.clone(), step.cache_minutes, true)?);
    }
    reads.push(read(SOURCE, &spec.source, BTreeMap::new(), None, chained)?);
    let lists: BTreeSet<&str> = spec.choices.keys().map(String::as_str).collect();
    for read in &mut reads {
        read.template.choose(&lists);
    }
    Ok(reads)
}

/// What list `choice`'s search reads (choices.rs): an HTTPS GET with no
/// header or key, its URL checked as a step's is.
pub(crate) fn search(choice: &Choice) -> Result<Read> {
    let source = Source { kind: "http".into(), url: choice.search.url.clone(), headers: BTreeMap::new(), secret_headers: BTreeMap::new(),
        show: Vec::new() };
    read(SEARCH, &source, BTreeMap::new(), None, true)
}

fn read(id: &str, source: &Source, keep: BTreeMap<String, Keep>, cache_minutes: Option<u32>, placeholders: bool) -> Result<Read> {
    ensure!(source.kind == "http", "source: a step reads an \"http\" source");
    let template = Template::parse(&source.url, placeholders)?;
    Source { url: template.sample(), ..source.clone() }.check()?;
    Ok(Read { id: id.into(), source: source.clone(), template, keep, cache_minutes })
}

/// A definition's inputs as its URLs take them.
pub(crate) fn inputs(spec: &Spec) -> Inputs {
    spec.inputs.iter().map(|(name, input)| (name.clone(), input.typed())).collect()
}

/// The value `keep` names in `answer`, of its type and range.
fn take(keep: &Keep, answer: &Value) -> Result<Typed, Fault> {
    let found = answer.pointer(&keep.path).ok_or(Fault::KeepMissing)?;
    let within = |value: f64| keep.min.as_ref().and_then(serde_json::Number::as_f64).is_none_or(|min| value >= min)
        && keep.max.as_ref().and_then(serde_json::Number::as_f64).is_none_or(|max| value <= max);
    match keep.kind.as_str() {
        "number" => match found.as_f64() {
            Some(value) if found.is_number() && value.is_finite() && within(value) => Ok(Typed::Number(value)),
            _ => Err(Fault::KeepType),
        },
        "integer" => {
            let value = found.as_i64().ok_or(Fault::KeepType)?;
            let low = keep.min.as_ref().and_then(serde_json::Number::as_i64).is_none_or(|min| value >= min);
            let high = keep.max.as_ref().and_then(serde_json::Number::as_i64).is_none_or(|max| value <= max);
            if low && high { Ok(Typed::Integer(value)) } else { Err(Fault::KeepType) }
        }
        _ => match found {
            Value::String(text) if (1..=keep.text_max()).contains(&text.len()) && !text.chars().any(char::is_control)
                && !text.contains(REDACTED) => Ok(Typed::Text(text.clone())),
            _ => Err(Fault::KeepType),
        },
    }
}

/// The most bytes a value of `kind` (with `max_length`) is written as once
/// encoded: each byte of a text may be `%XX`.
pub(crate) fn most(kind: &str, text_max: usize) -> usize {
    match kind {
        "integer" => MAX_INTEGER,
        "number" => MAX_NUMBER,
        _ => 3 * text_max,
    }
}

/// How many requests a definition's reads make (design r2 §3.7): a day on
/// schedule while a step's kept values are cached (about) and while none is
/// (at most), and for each trial and refresh, which read every step.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Requests {
    pub(crate) scheduled_expected: u32,
    pub(crate) scheduled_max: u32,
    pub(crate) per_trial: u32,
    pub(crate) per_refresh: u32,
}

pub(crate) fn requests(interval_minutes: u32, reads: &[Read]) -> Requests {
    let interval = interval_minutes.max(1);
    let per_day = MINUTES_PER_DAY.div_ceil(interval);
    let expected = reads.iter().map(|read| match read.cache_minutes {
        Some(cache) => MINUTES_PER_DAY.div_ceil(cache.max(interval)),
        None => per_day,
    }).sum();
    let steps = reads.len() as u32;
    Requests { scheduled_expected: expected, scheduled_max: steps * per_day, per_trial: steps, per_refresh: steps }
}

/// A read as the offer shows it: where it goes, what it sends and from
/// where, what it keeps and for how long.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StepView {
    pub(crate) id: String,
    pub(crate) host: String,
    pub(crate) path: String,
    pub(crate) slots: Vec<String>,
    pub(crate) sends: Vec<Send>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) keeps: Vec<KeepView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) cache_minutes: Option<u32>,
}

/// A query parameter a read sends: a value as written, or where it comes
/// from (`inputs.city` with its value, `geo.lat`).
#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct Send {
    pub(crate) param: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) value: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KeepView {
    pub(crate) name: String,
    #[serde(rename = "type")]
    pub(crate) kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) min: Option<serde_json::Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) max: Option<serde_json::Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) max_length: Option<usize>,
}

pub(crate) fn view(read: &Read, inputs: &BTreeMap<String, Input>) -> StepView {
    StepView {
        id: read.id.clone(),
        host: read.host().into(),
        path: read.template.path.clone(),
        slots: read.slots().into_iter().collect(),
        sends: read.template.sends(inputs),
        keeps: read.keep.iter().map(|(name, keep)| KeepView {
            name: name.clone(),
            kind: keep.kind.clone(),
            min: keep.min.clone(),
            max: keep.max.clone(),
            max_length: (keep.kind == "text").then(|| keep.text_max()),
        }).collect(),
        cache_minutes: read.cache_minutes,
    }
}
