//! R-118 (YN-298, design v3 §5): a front desk note's `detail`. The note stays
//! the one short line that Home's overview, mail, the pending list and older
//! clients show; its detail is the whole answer under it, opened in place on
//! the request's card: Markdown text, numbered points the user decides by,
//! one small display-only yuzuno-ui block, and a link to an Ask on one of the
//! request's cards, where the decision itself is made.
//!
//! Core refuses only what passes a hard limit (`parse`), a ui block the result
//! validator finds invalid, or one with a part that acts. When the validator
//! cannot answer, the reply is kept without its ui (`check_ui`); an Ask Core
//! cannot link is left out (`link`). The text is kept as given: Core neither
//! renders nor cleans Markdown, which Home does when it draws it.
//!
//! Only the request's page reads a detail (progress.rs `notes`, Home's own
//! routes): no receipt, pending list, task view, message or mail repeats it.
use super::routes::MAX_LINE;
use crate::results::{Checked, Validator};
use anyhow::{bail, ensure, Context, Result};
use rusqlite::Connection;
use serde_json::{json, Map, Value};
use std::sync::Arc;

/// The most characters (Unicode code points) of text and of the points'
/// titles and texts together: the Markdown a Brief section holds before
/// Home advises it is too long (web/src/intelligent-ui/brief-contract.ts
/// `sectionMarkdownChars`). More is a report.
pub(super) const MAX_CHARS: usize = 3000;
/// The most points: as many as one Ask field has options (clarification.ts,
/// 2 to 12), so an Ask can offer each point.
pub(super) const MAX_POINTS: usize = 12;
/// A point's number, as the user answers by it: 1 to 20, Home drawing ① to ⑳.
pub(super) const MAX_NUMBER: i64 = 20;
/// The ui block's most components and compact JSON in UTF-8 bytes (design v3
/// §9.4): what one screen of the card shows. More is a report.
pub(super) const MAX_UI_COMPONENTS: usize = 12;
pub(super) const MAX_UI_BYTES: usize = 6000;
/// What a point's verdict says: do it, later, or not.
const VERDICTS: [&str; 3] = ["yes", "later", "no"];
/// The components a reply's yuzuno-ui block shows, and the parts that act,
/// which it never has (web/src/intelligent-ui/contract.ts FENCE_COMPONENTS,
/// ACT_COMPONENTS; a test reads them there).
pub(super) const DISPLAY: [&str; 7] = ["Result", "Section", "Text", "Metrics", "Table", "BarChart", "Sources"];
pub(super) const ACT: [&str; 3] = ["Continue", "Clarification", "TaskStatus"];

/// A detail as `parse` checked it, before its ui is checked and its Ask
/// linked.
#[derive(Clone, Debug)]
pub(super) struct Detail {
    text: Option<String>,
    ui: Option<Value>,
    /// Each {n, title, verdict?, text}, by n.
    points: Vec<Value>,
    /// The Ask's key, as given.
    ask: Option<String>,
}

/// `detail` of project_route: none when left out (or null), else checked
/// against the hard limits; refused whole, nothing done, past one.
pub(super) fn parse(given: Option<&Value>) -> Result<Option<Detail>> {
    let object = match given {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::Object(object)) => object,
        Some(_) => bail!("invalid_input: detail is an object {{text?, points?, ui?, ask?}}. Nothing was routed"),
    };
    if let Some(key) = object.keys().find(|key| !matches!(key.as_str(), "text" | "points" | "ui" | "ask")) {
        bail!("invalid_input: detail.{key} is not a field; detail is {{text?, points?, ui?, ask?}}. Nothing was routed");
    }
    let text = match object.get("text") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(text.clone()).filter(|text| !text.trim().is_empty()),
        Some(_) => bail!("invalid_input: detail.text is Markdown, as text. Nothing was routed"),
    };
    let points = match object.get("points") {
        None | Some(Value::Null) => vec![],
        Some(Value::Array(given)) => points(given)?,
        Some(_) => bail!("invalid_input: detail.points is a list of points {{n, title, verdict?, text}}. Nothing was routed"),
    };
    let ui = match object.get("ui") {
        None | Some(Value::Null) => None,
        Some(given) => Some(ui(given)?),
    };
    let ask = match object.get("ask") {
        None | Some(Value::Null) => None,
        Some(Value::String(key)) if !key.trim().is_empty() => Some(key.trim().to_owned()),
        Some(_) => bail!("invalid_input: detail.ask is the key of an Ask on one of this request's cards, e.g. yn-12/pick. Nothing was routed"),
    };
    ensure!(
        text.is_some() || ui.is_some() || !points.is_empty(),
        "invalid_input: detail has no text, points or ui; leave detail out when the note says it all. Nothing was routed"
    );
    let chars = text.as_deref().map_or(0, |text| text.chars().count())
        + points.iter().map(|point| ["title", "text"].iter().map(|key| point[key].as_str().unwrap_or_default().chars().count()).sum::<usize>()).sum::<usize>();
    ensure!(chars <= MAX_CHARS, "invalid_input: detail is {chars} characters; at most {MAX_CHARS}: deliver it as a report. Nothing was routed");
    Ok(Some(Detail { text, ui, points, ask }))
}

/// The points, each checked, by their numbers.
fn points(given: &[Value]) -> Result<Vec<Value>> {
    ensure!(
        (1..=MAX_POINTS).contains(&given.len()),
        "invalid_input: detail.points has 1 to {MAX_POINTS} points, not {}; more is a report. Nothing was routed",
        given.len()
    );
    let mut points = Vec::with_capacity(given.len());
    for (index, point) in given.iter().enumerate() {
        let at = format!("detail.points[{index}]");
        let object = point.as_object().with_context(|| format!("invalid_input: {at} is {{n, title, verdict?, text}}. Nothing was routed"))?;
        if let Some(key) = object.keys().find(|key| !matches!(key.as_str(), "n" | "title" | "verdict" | "text")) {
            bail!("invalid_input: {at}.{key} is not a field; a point is {{n, title, verdict?, text}}. Nothing was routed");
        }
        let n = object.get("n").and_then(Value::as_i64).filter(|n| (1..=MAX_NUMBER).contains(n)).with_context(|| {
            format!("invalid_input: {at}.n is the number the user answers by, a whole number from 1 to {MAX_NUMBER}. Nothing was routed")
        })?;
        ensure!(
            !points.iter().any(|kept: &Value| kept["n"] == n),
            "invalid_input: detail.points numbers two points {n}; give each its own number. Nothing was routed"
        );
        let title = object.get("title").and_then(Value::as_str).map(str::trim).unwrap_or_default();
        ensure!(!title.is_empty(), "invalid_input: {at}.title is required: the point in a few words. Nothing was routed");
        let length = title.encode_utf16().count();
        ensure!(length <= MAX_LINE, "invalid_input: {at}.title is {length} characters; at most {MAX_LINE}. Nothing was routed");
        let text = match object.get("text") {
            Some(Value::String(text)) if !text.trim().is_empty() => text.clone(),
            _ => bail!("invalid_input: {at}.text is required: what the point is for and what it costs, in Markdown. Nothing was routed"),
        };
        let mut kept = json!({"n":n,"title":title,"text":text});
        match object.get("verdict") {
            None | Some(Value::Null) => {}
            Some(Value::String(verdict)) if VERDICTS.contains(&verdict.as_str()) => kept["verdict"] = json!(verdict),
            Some(given) => bail!("invalid_input: {at}.verdict is {given}; it is yes, later or no, or left out. Nothing was routed"),
        }
        points.push(kept);
    }
    points.sort_by_key(|point| point["n"].as_i64());
    Ok(points)
}

/// The ui block within its limits and display only, a Table's selectable
/// taken off (nothing in a reply uses a selection); the validator checks the
/// rest (`check_ui`).
fn ui(given: &Value) -> Result<Value> {
    let mut ui = given.as_object().cloned().context("invalid_input: detail.ui is a yuzuno-ui spec {root, elements}. Nothing was routed")?;
    let bytes = serde_json::to_string(given)?.len();
    ensure!(
        bytes <= MAX_UI_BYTES,
        "invalid_input: detail.ui is {bytes} bytes of compact JSON; at most {MAX_UI_BYTES}: deliver it as a report. Nothing was routed"
    );
    if let Some(Value::Object(elements)) = ui.get_mut("elements") {
        ensure!(
            elements.len() <= MAX_UI_COMPONENTS,
            "invalid_input: detail.ui has {} components; at most {MAX_UI_COMPONENTS}: deliver it as a report. Nothing was routed",
            elements.len()
        );
        for (key, element) in elements.iter_mut() {
            let Some(kind) = element.get("type").and_then(Value::as_str) else { continue };
            ensure!(
                !ACT.contains(&kind),
                "invalid_input: detail.ui only displays; forms, choices and status changes go to a Home Ask (detail.ui.elements.{key}.type is \
                 {kind}). Nothing was routed"
            );
            ensure!(
                DISPLAY.contains(&kind),
                "invalid_input: detail.ui.elements.{key}.type is {kind}, which a reply's block does not show; it shows {}. Nothing was routed",
                DISPLAY.join(", ")
            );
            if kind == "Table" {
                if let Some(Value::Object(props)) = element.get_mut("props") {
                    props.remove("selectable");
                }
            }
        }
    }
    Ok(Value::Object(ui))
}

impl Detail {
    /// Whether nothing of it is left to show.
    fn is_empty(&self) -> bool {
        self.text.is_none() && self.ui.is_none() && self.points.is_empty()
    }

    /// Its ui checked by the result validator, outside any database lock,
    /// and kept as it accepted it (display defaults filled in). One it finds
    /// invalid refuses the call with its problems, by path. One it cannot
    /// check is no fault of the front desk's: it is dropped, and the rest of
    /// the reply kept, as the answer's notice says. A detail without ui waits
    /// for no validator. None once nothing of it is left.
    pub(super) async fn check_ui(mut self, validator: &Arc<Validator>, notices: &mut Vec<String>) -> Result<Option<Self>> {
        let Some(ui) = self.ui.take() else { return Ok(Some(self)) };
        let reason = match validator.check(&ui).await {
            Ok(Checked::Accepted { spec, .. }) => {
                self.ui = Some(spec);
                return Ok(Some(self));
            }
            Ok(Checked::Rejected { problems }) => bail!(
                "invalid_input: detail.ui is no valid yuzuno-ui block (yuzuno_guide topic results): {}. Fix it, or leave ui out. \
                 Nothing was routed",
                problems_text(&problems)
            ),
            Ok(Checked::Answers { .. }) => "the validator answered another operation".to_owned(),
            Err(reason) => reason,
        };
        let kept = if self.is_empty() { "the note is kept without detail" } else { "the note and the rest of detail are kept" };
        notices.push(format!("detail.ui dropped: the result validator could not check it ({reason}); {kept}"));
        Ok(Some(self).filter(|detail| !detail.is_empty()))
    }

    /// Its Ask linked to the round the user answers now, read in the
    /// transaction that records the note: the live section `key`
    /// (project_brief::live_card), an Ask not resolved that R-`n`'s page
    /// shows (`shown_asks`); else no link, and why in `notices`. Never an
    /// Ask only an earlier request sharing the card shows, nor one history
    /// keeps (answered before its task ended, or resolved). The link names
    /// that Ask's identity on Home and when its round began, so a later round
    /// of it is never taken for this one.
    fn link(&self, db: &Connection, project: &str, request: &str, n: i64, notices: &mut Vec<String>) -> Result<Option<Value>> {
        let Some(key) = &self.ask else { return Ok(None) };
        let asks = shown_asks(db, project, request, n)?;
        let live = crate::project_brief::live_card(db, project, key)?;
        let found = asks.iter().find(|(_, ask)| live.as_ref().is_some_and(|card| ask["sectionId"] == card.identity));
        let why = match found {
            Some((true, ask)) if matches!(ask["state"].as_str(), Some("open" | "replied")) => {
                return Ok(Some(json!({"key":key,"sectionId":ask["sectionId"],"since":ask["at"],"title":ask["title"]})));
            }
            Some((true, _)) => format!("{key} is resolved; link an Ask the user still answers, or leave ask out"),
            Some((false, _)) => format!(
                "{key} is shown under an earlier request that shares its card, not under R-{n}; answer there, or leave ask out"
            ),
            None => match asks.iter().find(|(_, ask)| ask["key"] == key.as_str()) {
                Some((_, ask)) if ask["state"] == "resolved" => {
                    format!("{key} is resolved; link an Ask the user still answers, or leave ask out")
                }
                Some(_) => format!("{key} is no longer live on Home: it was answered and its task ended; link an Ask the user still \
                    answers, or leave ask out"),
                None => format!("{key} is no Ask on R-{n}'s cards; open it under one of their cards first, then link it"),
            },
        };
        notices.push(format!("detail.ask dropped: {why}"));
        Ok(None)
    }

    /// As the note keeps it: what it shows, with its Ask's link.
    fn stored(&self, link: Option<Value>) -> Value {
        let mut kept = Map::new();
        if let Some(text) = &self.text {
            kept.insert("text".into(), json!(text));
        }
        if !self.points.is_empty() {
            kept.insert("points".into(), json!(self.points));
        }
        if let Some(ui) = &self.ui {
            kept.insert("ui".into(), ui.clone());
        }
        if let Some(link) = link {
            kept.insert("ask".into(), link);
        }
        Value::Object(kept)
    }

    /// The detail a new note keeps, its Ask linked (`link`).
    pub(super) fn kept(&self, db: &Connection, project: &str, request: &str, n: i64, notices: &mut Vec<String>) -> Result<Value> {
        let link = self.link(db, project, request, n, notices)?;
        Ok(self.stored(link))
    }
}

/// The validator's problems as one line, each at its path under detail.ui.
fn problems_text(problems: &Value) -> String {
    let problems = problems.as_array().map(Vec::as_slice).unwrap_or_default();
    problems
        .iter()
        .take(5)
        .map(|problem| {
            let reason = problem["reason"].as_str().unwrap_or("invalid");
            match problem["path"].as_str().filter(|path| !path.is_empty()) {
                Some(path) => format!("detail.ui.{path}: {reason}"),
                None => format!("detail.ui: {reason}"),
            }
        })
        .collect::<Vec<_>>()
        .join("; ")
}

/// The Asks on the cards of request `request`'s tasks, live ones first, and
/// those history keeps (project_brief::asks_of): where a kept link's Ask
/// stands now, whichever request's page shows it (`shown`).
pub(super) fn asks(db: &Connection, project: &str, request: &str) -> Result<Vec<Value>> {
    Ok(shown_asks(db, project, request, 0)?.into_iter().map(|(_, ask)| ask).collect())
}

/// As `asks`, each with whether R-`n`'s page shows it: a card routed to
/// several requests shows its Asks under the first of them only
/// (progress.rs `show`, `shown_under`).
fn shown_asks(db: &Connection, project: &str, request: &str, n: i64) -> Result<Vec<(bool, Value)>> {
    let mut asks = vec![];
    for task in super::progress::routed_tasks(db, request)? {
        let shown = super::progress::shown_under(db, &task, n)?;
        asks.extend(crate::project_brief::asks_of(db, project, &task)?.into_iter().map(|ask| (shown, ask)));
    }
    Ok(asks)
}

/// A kept detail as the request's page shows it: as kept, its Ask's link
/// {key, sectionId, since, title, state} with where the round it linked
/// stands now (`asks`, read once per request by the caller): open, replied
/// or resolved in that round, under the Ask's title now; `reasked` once a
/// newer round asks something else, however that one stands; or `gone`, no
/// longer kept on Home. Past its round, the link keeps the title it was
/// linked with and its round's start (`since`), so a reply is never shown as
/// one to a newer question: Home matches sectionId and since against the
/// Ask it shows. A link never reads as needing no decision. None for a
/// detail that cannot be read, which leaves its note as a note alone.
pub(super) fn shown(raw: &str, asks: &mut dyn FnMut() -> Result<Vec<Value>>) -> Result<Option<Value>> {
    let mut detail = match serde_json::from_str::<Value>(raw) {
        Ok(detail) if detail.is_object() => detail,
        _ => return Ok(None),
    };
    let Some(link) = detail.get("ask").filter(|link| link.is_object()).cloned() else { return Ok(Some(detail)) };
    let asks = asks()?;
    let (state, title) = match asks.iter().find(|ask| ask["sectionId"] == link["sectionId"]) {
        Some(ask) if ask["at"] == link["since"] => (ask["state"].as_str().unwrap_or("open"), &ask["title"]),
        Some(_) => ("reasked", &link["title"]),
        None => ("gone", &link["title"]),
    };
    detail["ask"] = json!({"key":link["key"],"sectionId":link["sectionId"],"since":link["since"],"title":title,"state":state});
    Ok(Some(detail))
}
