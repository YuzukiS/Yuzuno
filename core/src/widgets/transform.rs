//! A widget's transform (YN-296 phase 2, design r2 §4.2–4.3, §4.8, §4.10,
//! PR 2-4): what the runner is given, what Core takes back, and whether a
//! transform may run on this Core at all.
//!
//! - **The input is the fields named, nothing else** (§4.2). Core writes an
//!   object of the definition's `fields` alone: the subtree of the source's
//!   answer at a `path` (redacted as every answer is: a key it echoed is
//!   `[redacted]`), a value a step kept, or the grant's own history as
//!   `[[observedAt, value], …]`, oldest first. A trial reads under no grant,
//!   so its history is empty, as a version enabled anew starts with none.
//!   No URL, header, key, slot, account, other widget or Brief is in it. It
//!   goes to the runner as canonical JSON (store.rs `canonical`), at most
//!   `transformInputKiB` (`transform_input` otherwise).
//! - **The output is checked and shown by Core** (§4.3). The runner's JSON
//!   is redacted with the keys of the whole chain, then must be exactly
//!   `{metrics, line?, point?}` within the Brief's bounds (`transform_output`
//!   otherwise); Core builds the snapshot from it as a mapping's (map.rs
//!   `body`), filling each metric's `previous` itself, and the point is the
//!   one the history keeps.
//! - **Failures** (§4.8, `Failed`): the runner's own codes and classes
//!   (runner.rs `Failure`), and `transform_input` and `transform_output`
//!   permanent; `transforms_off` (`Closed`) pauses at once. A detail is for a
//!   trial alone, redacted and at most 200 characters.
//! - **Whether one may run** (§4.10, `Capability`): this Core's platform is
//!   open (runner.rs `TRANSFORM_PLATFORMS`: Linux x86_64 alone), the user's
//!   switch is on (limits.rs `RunLimits::transforms`), and the runner is
//!   there with its trusted bytes, checked in that order; the first that
//!   fails is the answer. A platform that is not open checks nothing
//!   further, so it never reads the runner's file.
use super::{
    chain::Values,
    map::{self, Mapped, MAX_POINTS, MAX_X_TEXT},
    runner::{Class, Failure},
    secrets::Redactor,
    spec::{Takes, Transform},
    store::{self, Point},
};
use serde::Serialize;
use serde_json::{json, Map, Value};

/// `transforms_off`: no transform runs on this Core now.
pub(crate) const OFF: &str = "transforms_off";
const MAX_METRICS: usize = 6;
const MAX_LABEL: usize = 40;
const MAX_UNIT: usize = 16;
const MAX_DECIMALS: u64 = 6;
/// A trial's detail, at most, in characters.
const DETAIL_CHARS: usize = 200;

/// Whether transforms may run on this Core now (design r2 §4.10).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Capability {
    /// This platform is not open.
    Unsupported,
    /// The user turned transforms off.
    Off,
    /// There is no runner, or its file cannot be read.
    Missing,
    /// The runner's bytes are not the ones this Core trusts.
    Untrusted,
    Ready,
}

/// Why no transform runs now: the platform is not open or the user's switch
/// is off (`transforms_off`), or the runner's check failed (`runner_missing`,
/// `runner_untrusted`, `runner_launch`).
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Closed {
    Unsupported,
    Off,
    Runner(Failure),
}

impl Closed {
    pub(crate) fn code(&self) -> &'static str {
        match self {
            Closed::Unsupported | Closed::Off => OFF,
            Closed::Runner(failure) => failure.code(),
        }
    }

    pub(crate) fn capability(&self) -> Capability {
        match self {
            Closed::Unsupported => Capability::Unsupported,
            Closed::Off => Capability::Off,
            Closed::Runner(Failure::Untrusted(_)) => Capability::Untrusted,
            Closed::Runner(_) => Capability::Missing,
        }
    }

    /// A refusal of a trial, an enable or a resume of a version that runs
    /// one, starting with its code.
    pub(crate) fn refusal(&self, what: &str) -> anyhow::Error {
        let why = match self {
            Closed::Unsupported => "this Core runs no transform on this platform".to_owned(),
            Closed::Off => "transforms are off in the widget run limits".to_owned(),
            Closed::Runner(failure) => failure.detail().unwrap_or("the runner cannot be used").to_owned(),
        };
        anyhow::anyhow!("{}: {why}; {what} runs a transform, so it is drafted and shown but not tried, enabled or resumed", self.code())
    }
}

/// Why a transform that could run showed nothing (design r2 §4.8); one
/// that could not is `Closed`.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Failed {
    /// Its input, as Core writes it, is over `transformInputKiB`.
    Input,
    /// The runner gave no output.
    Runner(Failure),
    /// What it returned is not an output Home shows.
    Output(String),
    /// The user turned transforms off before it started: nothing started.
    Off,
}

impl Failed {
    pub(crate) fn code(&self) -> &'static str {
        match self {
            Failed::Input => "transform_input",
            Failed::Runner(failure) => failure.code(),
            Failed::Output(_) => "transform_output",
            Failed::Off => OFF,
        }
    }

    pub(crate) fn class(&self) -> Class {
        match self {
            Failed::Input | Failed::Output(_) => Class::Permanent,
            Failed::Runner(failure) => failure.class(),
            Failed::Off => Class::Pause,
        }
    }

    /// What a trial shows of it beside its code: the engine's or the start's
    /// words, or what of the output broke the contract, redacted with the
    /// chain's keys, at most 200 characters. A run keeps none.
    pub(crate) fn detail(&self, redactor: &Redactor) -> Option<String> {
        let detail = match self {
            Failed::Runner(failure) => failure.detail()?,
            Failed::Output(detail) => detail.as_str(),
            Failed::Input | Failed::Off => return None,
        };
        Some(redactor.text(detail).chars().take(DETAIL_CHARS).collect())
    }
}

/// A transform's input (design r2 §4.2) as the runner is given it: the
/// object of its fields alone, as canonical JSON, at most `most` bytes.
/// `answer` is the source's answer as read (redacted), `kept` the values
/// the steps kept, `history` the grant's, oldest first, of which it takes
/// the newest `points`. A path with nothing at it is `null`.
pub(crate) fn input(transform: &Transform, answer: &Value, kept: &Values, history: &[Point], points: usize, most: usize)
    -> Result<String, Failed> {
    let mut fields = Map::new();
    for (name, field) in &transform.fields {
        let value = match field.takes() {
            Some(Takes::Answer(path)) => answer.pointer(path).cloned().unwrap_or(Value::Null),
            Some(Takes::Kept(kept_as)) => kept.get(kept_as).map_or(Value::Null, |kept| json!(kept.value)),
            Some(Takes::History) => {
                let newest = &history[history.len().saturating_sub(points)..];
                Value::Array(newest.iter().map(|point| json!([point.observed_at, point.value])).collect())
            }
            // A definition parse checked has none of these.
            None => Value::Null,
        };
        fields.insert(name.clone(), value);
    }
    let text = store::canonical(&Value::Object(fields));
    if text.len() > most {
        return Err(Failed::Input);
    }
    Ok(text)
}

/// What a transform returned, as Core shows it (design r2 §4.3): its JSON,
/// redacted with the chain's keys, and the snapshot and history point
/// built from it, each metric with its value in `previous`. `transform_output`
/// for anything but `{metrics, line?, point?}` within its bounds, or text
/// over `most` bytes.
pub(crate) fn shown(text: &str, previous: Option<&Value>, redactor: &Redactor, most: usize) -> Result<(Value, Mapped), Failed> {
    let refused = |why: String| Failed::Output(why);
    if text.len() > most {
        return Err(refused(format!("the output is {} bytes, over {most}", text.len())));
    }
    let mut output: Value = serde_json::from_str(text).map_err(|_| refused("the output is not JSON".into()))?;
    redactor.json(&mut output);
    let object = output.as_object().ok_or_else(|| refused("the output is an object {metrics, line, point}".into()))?;
    only(object, &["metrics", "line", "point"], "the output")?;
    let metrics = object.get("metrics").and_then(Value::as_array)
        .filter(|metrics| (1..=MAX_METRICS).contains(&metrics.len()))
        .ok_or_else(|| refused(format!("metrics is an array of 1 to {MAX_METRICS} metrics")))?;
    let mut items = Vec::with_capacity(metrics.len());
    for (i, metric) in metrics.iter().enumerate() {
        let at = format!("metrics[{i}]");
        let metric = metric.as_object().ok_or_else(|| refused(format!("{at} is an object {{label, value, unit, decimals}}")))?;
        only(metric, &["label", "value", "unit", "decimals"], &at)?;
        let label = text_of(metric.get("label"), 1, MAX_LABEL).ok_or_else(|| refused(format!("{at}.label is 1 to {MAX_LABEL} characters")))?;
        let unit = optional_text(metric.get("unit"), MAX_UNIT).map_err(|()| refused(format!("{at}.unit is at most {MAX_UNIT} characters")))?;
        let decimals = match metric.get("decimals") {
            None => None,
            Some(value) => Some(value.as_u64().filter(|d| *d <= MAX_DECIMALS)
                .ok_or_else(|| refused(format!("{at}.decimals is 0 to {MAX_DECIMALS}")))? as u8),
        };
        let value = match metric.get("value") {
            Some(Value::Number(number)) => json!(map::rounded(finite(number).ok_or_else(|| refused(format!("{at}.value is finite")))?, decimals)),
            Some(value @ Value::String(_)) if text_of(Some(value), 1, MAX_LABEL).is_some() => value.clone(),
            _ => return Err(refused(format!("{at}.value is a finite number or 1 to {MAX_LABEL} characters"))),
        };
        items.push(map::item(previous, i, label, value, unit));
    }
    let chart = object.get("line").map(|line| line_chart(line)).transpose()?;
    let point = match object.get("point") {
        None => None,
        Some(Value::Number(number)) => Some(finite(number).ok_or_else(|| refused("point is finite".into()))?),
        Some(_) => return Err(refused("point is a finite number".into())),
    };
    Ok((output, Mapped { body: map::body(items, chart), point }))
}

fn line_chart(line: &Value) -> Result<Value, Failed> {
    let refused = |why: &str| Failed::Output(format!("line.{why}"));
    let line = line.as_object().ok_or_else(|| Failed::Output("line is an object {label, unit, points}".into()))?;
    only(line, &["label", "unit", "points"], "line")?;
    let label = text_of(line.get("label"), 1, MAX_LABEL).ok_or_else(|| refused("label is 1 to 40 characters"))?;
    let unit = optional_text(line.get("unit"), MAX_UNIT).map_err(|()| refused("unit is at most 16 characters"))?;
    let points = line.get("points").and_then(Value::as_array).filter(|points| (1..=MAX_POINTS).contains(&points.len()))
        .ok_or_else(|| refused("points is an array of 1 to 500 [x, y]"))?;
    let mut shown = Vec::with_capacity(points.len());
    for point in points {
        let pair = point.as_array().filter(|pair| pair.len() == 2).ok_or_else(|| refused("points are each [x, y]"))?;
        let x = match &pair[0] {
            Value::Number(number) if finite(number).is_some() => pair[0].clone(),
            x @ Value::String(_) if text_of(Some(x), 1, MAX_X_TEXT).is_some() => pair[0].clone(),
            _ => return Err(refused("points' x is a finite number or 1 to 64 characters")),
        };
        let y = match &pair[1] {
            Value::Number(number) => finite(number).ok_or_else(|| refused("points' y is finite"))?,
            _ => return Err(refused("points' y is a finite number")),
        };
        shown.push(json!([x, y]));
    }
    Ok(map::line_chart(label, label, label, unit, shown))
}

/// Refused unless `object` has only the keys `allowed`. A key it has that is
/// not one is not named: it is the code's, and could be anything.
fn only(object: &Map<String, Value>, allowed: &[&str], what: &str) -> Result<(), Failed> {
    match object.keys().all(|key| allowed.contains(&key.as_str())) {
        true => Ok(()),
        false => Err(Failed::Output(format!("{what} has a key that is not one of {}", allowed.join(", ")))),
    }
}

fn finite(number: &serde_json::Number) -> Option<f64> {
    number.as_f64().filter(|value| value.is_finite())
}

/// A text of `least` to `most` characters, with no control character.
fn text_of(value: Option<&Value>, least: usize, most: usize) -> Option<&str> {
    let text = value?.as_str()?;
    let length = text.chars().count();
    ((least..=most).contains(&length) && !text.chars().any(char::is_control)).then_some(text)
}

fn optional_text(value: Option<&Value>, most: usize) -> Result<Option<&str>, ()> {
    match value {
        None => Ok(None),
        Some(value) => text_of(Some(value), 0, most).map(Some).ok_or(()),
    }
}
