//! What a widget shows, mapped from what its source answered (design §5.3):
//! Core builds the snapshot itself, from the definition's JSON Pointers,
//! as the Brief's own Metrics and LineChart (web/src/intelligent-ui/
//! brief-contract.ts), never from any text a model wrote.
//!
//! Every value a metric, a line's y or the history takes must be a finite
//! JSON number. Anything else fails the read as `mapping_type`, and a path
//! with nothing at it as `mapping_missing`; the widget keeps its last good
//! snapshot. So a key a source echoed, which the reader has already replaced
//! with the string `[redacted]` (secrets.rs `Redactor`), is never shown as a
//! value and never written to history (lead comments 15612, 15640).
use super::{
    spec::{Display, Line, Spec},
    weather,
};
use serde_json::{json, Map, Value};

/// The Brief's limit on a chart's points (`chartPoints`).
pub(crate) const MAX_POINTS: usize = 500;
/// The Brief's limit on a chart's text x value.
pub(crate) const MAX_X_TEXT: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MapFailure {
    /// Nothing is at a path the definition names.
    Missing,
    /// Something is there, but not what the definition shows: a value that is
    /// not a finite number, a line whose x and y are not arrays of the same
    /// length of at most `MAX_POINTS`, or an x that is neither a number nor a
    /// short text.
    Type,
}

impl MapFailure {
    pub(crate) fn code(self) -> &'static str {
        match self {
            MapFailure::Missing => "mapping_missing",
            MapFailure::Type => "mapping_type",
        }
    }
}

/// A snapshot's body and the value its history keeps from this read.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Mapped {
    pub(crate) body: Value,
    pub(crate) point: Option<f64>,
}

/// `answer` as `spec` shows it without a transform: a weather widget's
/// places as weather.rs checks them, any other's display.
pub(crate) fn shown(spec: &Spec, answer: &Value, previous: Option<&Value>) -> Result<Mapped, MapFailure> {
    if spec.is_weather() {
        return weather::map(&spec.source.places, answer);
    }
    map(&spec.display, answer, previous)
}

/// `answer` as `display` shows it. Each metric's `previous` is its value in
/// `previous`, the snapshot shown before, when that has the same metric.
pub(crate) fn map(display: &Display, answer: &Value, previous: Option<&Value>) -> Result<Mapped, MapFailure> {
    let mut items = Vec::new();
    for (i, metric) in display.metrics.iter().enumerate() {
        let value = rounded(number(answer, &metric.path)?, metric.decimals);
        items.push(item(previous, i, &metric.label, json!(value), metric.unit.as_deref()));
    }
    let chart = display.line.as_ref().map(|line| chart(line, answer)).transpose()?;
    let point = display.history.as_ref().map(|history| number(answer, &history.path)).transpose()?;
    Ok(Mapped { body: body(items, chart), point })
}

/// Metric `i` of a snapshot: its label, value and unit, with its value in
/// `previous`, the snapshot shown before, when that has a number for the
/// same metric there.
pub(crate) fn item(previous: Option<&Value>, i: usize, label: &str, value: Value, unit: Option<&str>) -> Value {
    let mut item = json!({"label": label, "value": value});
    if let Some(unit) = unit {
        item["unit"] = json!(unit);
    }
    let before = previous.and_then(|body| body.pointer("/elements/m/props/items")).and_then(Value::as_array);
    let earlier = before.and_then(|items| items.get(i)).filter(|earlier| earlier["label"] == item["label"]);
    if let Some(earlier) = earlier.and_then(|earlier| earlier.get("value")).filter(|value| value.is_number()) {
        item["previous"] = earlier.clone();
    }
    item
}

/// A snapshot's body: a Group of its Metrics `items` (`m`), then its line
/// chart (`c`) if it has one; whether a mapping or a transform made it
/// (transform.rs), it is the same few Brief components.
pub(crate) fn body(items: Vec<Value>, chart: Option<Value>) -> Value {
    let mut elements = Map::new();
    let mut children = vec![json!("m")];
    elements.insert("m".into(), json!({"type": "Metrics", "props": {"items": items}}));
    if let Some(chart) = chart {
        elements.insert("c".into(), chart);
        children.push(json!("c"));
    }
    let mut body = Map::new();
    body.insert("root".into(), json!("r"));
    let mut all = Map::new();
    all.insert("r".into(), json!({"type": "Group", "props": {}, "children": children}));
    all.extend(elements);
    body.insert("elements".into(), Value::Object(all));
    Value::Object(body)
}

/// A line chart of one series, `points` each `[x, y]`, named `title`.
pub(crate) fn line_chart(title: &str, x: &str, y: &str, unit: Option<&str>, points: Vec<Value>) -> Value {
    let mut y_axis = json!({"label": y});
    if let Some(unit) = unit {
        y_axis["unit"] = json!(unit);
    }
    json!({"type": "LineChart", "props": {"id": "c", "title": title, "x": {"label": x}, "y": y_axis,
        "series": [{"name": title, "points": points}]}})
}

fn at<'a>(answer: &'a Value, path: &str) -> Result<&'a Value, MapFailure> {
    answer.pointer(path).ok_or(MapFailure::Missing)
}

/// The finite number at `path`; a text, `[redacted]` included, is no number.
fn number(answer: &Value, path: &str) -> Result<f64, MapFailure> {
    match at(answer, path)? {
        Value::Number(number) => number.as_f64().filter(|value| value.is_finite()).ok_or(MapFailure::Type),
        _ => Err(MapFailure::Type),
    }
}

pub(crate) fn rounded(value: f64, decimals: Option<u8>) -> f64 {
    match decimals {
        None => value,
        Some(decimals) => {
            let scale = 10f64.powi(decimals.into());
            let scaled = (value * scale).round() / scale;
            if scaled.is_finite() { scaled } else { value }
        }
    }
}

fn chart(line: &Line, answer: &Value) -> Result<Value, MapFailure> {
    let (Value::Array(xs), Value::Array(ys)) = (at(answer, &line.x)?, at(answer, &line.y)?) else {
        return Err(MapFailure::Type);
    };
    if xs.len() != ys.len() || xs.is_empty() || xs.len() > MAX_POINTS {
        return Err(MapFailure::Type);
    }
    let mut points = Vec::with_capacity(xs.len());
    for (x, y) in xs.iter().zip(ys) {
        let x = match x {
            Value::Number(number) if number.as_f64().is_some_and(f64::is_finite) => x.clone(),
            Value::String(text) if !text.is_empty() && text.chars().count() <= MAX_X_TEXT => x.clone(),
            _ => return Err(MapFailure::Type),
        };
        let y = match y {
            Value::Number(number) => number.as_f64().filter(|value| value.is_finite()).ok_or(MapFailure::Type)?,
            _ => return Err(MapFailure::Type),
        };
        points.push(json!([x, y]));
    }
    Ok(line_chart(&line.label, &axis_label(&line.x, &line.label), &axis_label(&line.y, &line.label), line.unit.as_deref(), points))
}

/// An axis is named by the last part of its path (`/hourly/time` is "time").
fn axis_label(path: &str, otherwise: &str) -> String {
    let last = path.rsplit('/').next().unwrap_or_default().replace("~1", "/").replace("~0", "~");
    if last.is_empty() { otherwise.into() } else { last.chars().take(40).collect() }
}
