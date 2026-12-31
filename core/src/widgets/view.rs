//! A page's data (YN-310, spec 3): the values a view's fields name, each
//! taken from the source's answer by a pointer of its own, and nothing else
//! of it (spec.rs `View`).
//!
//! - **A value is a value, never a subtree.** Each is null, a boolean, a
//!   number, a text, or a list of those. An object there, or a list holding
//!   one or another list, is refused (`view_type`): so nothing reaches the
//!   page that the definition did not name, such as the coordinates a source
//!   echoes beside the values asked for.
//! - **A list's items** (`each`): the list at the pointer, an object there
//!   as a list of one (a source may answer one place with an object and
//!   several with a list of them). Each item is the values its `take` names
//!   in it, null where an item has none, so the items keep their places;
//!   a value no item has is a pointer that names nothing (`view_missing`), as
//!   a field's own value missing is.
//! - **One item for each the user chose** (choices.rs): a definition with a
//!   list the user chooses takes an answer with as many items in each field
//!   as the list read holds, and a value of its own for each of them in
//!   some field (`view_items`, lead comment 17196 §3): so each item's values
//!   are its own, a place answered with nothing at all is no answer for it,
//!   though one missing some values (an hour, say) is, and the snapshot
//!   names the items read (`chosen`). A definition with no list takes its
//!   items as they come.
//! - **Bounded as a transform's output is**: the data, as Core writes it, is
//!   at most `transformOutputKiB` (limits.rs `RunLimits`), the bound on what
//!   a snapshot shows however it was made (`view_too_large`).
//!
//! The answer is the one a read returns, a key it echoed already redacted
//! (secrets.rs `Redactor`). The snapshot is `{"view": data}`; Home gives
//! the page that alone, with the widget's own state (the page bridge).
use super::{
    choices::Chosen,
    spec::{self, Shown, View},
    store,
};
use anyhow::{Context as _, Result};
use serde_json::{json, Map, Value};

/// The page version `version` of widget `widget_id` shows its data in, as
/// drafted and checked (previews.rs `Source::WidgetView`); none when it has
/// no view, or is a definition this Core does not read (a later Core's, or
/// an experiment's that named the same spec), whose bytes it never serves.
pub(crate) fn page(db: &rusqlite::Connection, widget_id: &str, version: i64) -> Result<Option<String>> {
    let stored = store::version(db, widget_id, version)?.with_context(|| format!("not_found: widget {widget_id} has no version {version}"))?;
    Ok(spec::parse(&stored.spec).ok().and_then(|spec| spec.view).map(|view| view.html))
}

/// Why a page's data could not be taken from an answer: the run fails as a
/// mapping does, and the widget keeps its last good snapshot.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ViewFailure {
    /// Nothing is at a field's pointer, or at an item's in any item.
    Missing,
    /// Something there that is not a value or a list of values; or no list
    /// or object where a field takes items.
    Type,
    /// More than the bound, as Core writes it.
    TooLarge,
    /// Not one item for each of the list's, or one with no value in any
    /// field.
    Items,
}

impl ViewFailure {
    pub(crate) fn code(self) -> &'static str {
        match self {
            ViewFailure::Missing => "view_missing",
            ViewFailure::Type => "view_type",
            ViewFailure::TooLarge => "view_too_large",
            ViewFailure::Items => "view_items",
        }
    }
}

/// The snapshot of `answer` that a page shows: `{"view": data}`, with the
/// items of the list read (`chosen`, choices.rs) beside it, each field one
/// value of each; at most `max_bytes` of canonical JSON.
pub(crate) fn snapshot(view: &View, answer: &Value, max_bytes: usize, chosen: Option<&Chosen>) -> Result<Value, ViewFailure> {
    let mut data = Map::new();
    for (name, field) in &view.fields {
        let value = match field.shown().ok_or(ViewFailure::Type)? {
            Shown::Value(path) => value(answer.pointer(path).ok_or(ViewFailure::Missing)?)?,
            Shown::Each(each, take) => items(answer.pointer(each).ok_or(ViewFailure::Missing)?, take)?,
        };
        if chosen.is_some_and(|chosen| value.as_array().map(Vec::len) != Some(chosen.ids.len())) {
            return Err(ViewFailure::Items);
        }
        data.insert(name.clone(), value);
    }
    if let Some(chosen) = chosen {
        if (0..chosen.ids.len()).any(|at| !data.values().any(|values| values.get(at).is_some_and(usable))) {
            return Err(ViewFailure::Items);
        }
    }
    let mut body = json!({"view": data});
    if let Some(chosen) = chosen {
        body["chosen"] = json!({chosen.name.clone(): chosen.ids});
    }
    if store::canonical(&body).len() > max_bytes {
        return Err(ViewFailure::TooLarge);
    }
    Ok(body)
}

/// Whether an item's place holds a value: anything but null, or a list or
/// an item holding one.
fn usable(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Array(list) => list.iter().any(usable),
        Value::Object(item) => item.values().any(usable),
        _ => true,
    }
}

fn scalar(value: &Value) -> bool {
    !matches!(value, Value::Array(_) | Value::Object(_))
}

/// A value, or a list of values, as it is.
fn value(at: &Value) -> Result<Value, ViewFailure> {
    match at {
        Value::Array(list) if list.iter().all(scalar) => Ok(at.clone()),
        Value::Array(_) | Value::Object(_) => Err(ViewFailure::Type),
        _ => Ok(at.clone()),
    }
}

/// The items of the list at `at` (an object, a list of one), each as the
/// values `take` names in it.
fn items(at: &Value, take: &std::collections::BTreeMap<String, String>) -> Result<Value, ViewFailure> {
    let list: Vec<&Value> = match at {
        Value::Array(list) => list.iter().collect(),
        Value::Object(_) => vec![at],
        _ => return Err(ViewFailure::Type),
    };
    let mut found: std::collections::BTreeSet<&str> = std::collections::BTreeSet::new();
    let mut shown = Vec::with_capacity(list.len());
    for item in list {
        let mut values = Map::new();
        for (name, path) in take {
            let taken = match item.pointer(path) {
                Some(at) => {
                    found.insert(name);
                    value(at)?
                }
                None => Value::Null,
            };
            values.insert(name.clone(), taken);
        }
        shown.push(Value::Object(values));
    }
    // A pointer that names nothing in any item is a pointer that names nothing.
    if !shown.is_empty() && found.len() < take.len() {
        return Err(ViewFailure::Missing);
    }
    Ok(Value::Array(shown))
}
