//! A report put again whole keeps what its last version showed (YN-248 ①).
//!
//! A put replaces a section whole. Revising a report's words that way can
//! lose, without anyone meaning to, the figure its card showed and the
//! structured blocks of its body: YN-246's v6 had a Table on its card and
//! Findings in its body, and v7, put again to change some words, was one
//! Markdown block with attachments. So a put of a report over the report's
//! last version is refused with `visual_dropped` when it leaves out
//!
//! - the card's figure: the last version named a `summary.visual`, and this
//!   one names none (a picture among its files still counts, when the last
//!   figure was one); or
//! - a structured block (a table, a chart, Metrics, Findings, a Plan, ...)
//!   nothing in this put stands for: no structured block with its id, none of
//!   its type, and none of a kind that shows the same (a chart for a table).
//!
//! The last version is the live report under the key, or, with none live, the
//! one the user marked seen or whose task ended, which a put under its key
//! continues; history keeps it for 30 days. The rejection says what would go
//! and how to keep it: edit or patch to change words only (they keep every
//! other block, the details, sources and files), or those blocks in the put.
//! `drops` names what the author leaves out on purpose; the put is then
//! accepted. A report that was text stays free to be text, and a new report
//! is never judged, least of all by its length.
use super::{sections::Row, update::problem, *};

/// What `drops` names for the card's figure; a block id never has a dot.
pub(super) const FIGURE: &str = "summary.visual";
/// Entries `drops` takes: a body has at most 32 components.
pub(super) const MAX_DROPS: usize = 33;

/// The structured blocks a report's put is held to, and what else stands for
/// each: one of its own type first, else one sharing one of its kinds.
const STRUCTURED: [(&str, &[&str]); 17] = [
    ("Table", &["data", "items"]),
    ("LineChart", &["data"]),
    ("BarChart", &["data"]),
    ("ScatterChart", &["data"]),
    ("Metrics", &["data"]),
    ("ResearchDesk", &["data"]),
    ("Calc", &["data"]),
    ("Findings", &["items"]),
    ("Checklist", &["items"]),
    ("Plan", &["items"]),
    ("Steps", &["items"]),
    ("Timeline", &["items"]),
    ("Figure", &["picture"]),
    ("Diagram", &["picture"]),
    ("Collection", &["picture"]),
    ("Math", &[]),
    ("Sources", &[]),
];

fn kinds(kind: &str) -> Option<&'static [&'static str]> {
    STRUCTURED.iter().find(|(name, _)| *name == kind).map(|(_, kinds)| *kinds)
}

/// One block: its id and type.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Block {
    pub id: String,
    pub kind: String,
}

/// What a put leaves out of the last version.
#[derive(Debug, Default, PartialEq)]
pub(super) struct Lost {
    /// The last version's figure, when this put names none.
    pub figure: Option<Block>,
    /// Its structured blocks nothing in this put stands for, in its order.
    pub blocks: Vec<Block>,
}

impl Lost {
    fn is_empty(&self) -> bool {
        self.figure.is_none() && self.blocks.is_empty()
    }

    /// Less what `drops` names: the figure by FIGURE or its block's id, a block by its id.
    fn without(mut self, drops: &[String]) -> Lost {
        let named = |id: &str| drops.iter().any(|drop| drop == id);
        if self.figure.as_ref().is_some_and(|figure| named(FIGURE) || named(&figure.id)) {
            self.figure = None;
        }
        self.blocks.retain(|block| !named(&block.id));
        self
    }

    /// Every name `drops` would need, the figure first.
    fn names(&self) -> Vec<String> {
        self.figure.iter().map(|_| FIGURE.to_owned()).chain(self.blocks.iter().map(|block| block.id.clone())).collect()
    }
}

/// A body's structured blocks in the order the page shows them: depth first
/// from its root. A body that is no tree is read as far as it is one.
fn structured(body: &Value) -> Vec<Block> {
    let elements = &body["elements"];
    let mut found = vec![];
    let mut seen = std::collections::HashSet::new();
    let mut stack: Vec<(String, usize)> = body["root"].as_str().map(|root| vec![(root.to_owned(), 0)]).unwrap_or_default();
    while let Some((id, depth)) = stack.pop() {
        if depth > 8 || !seen.insert(id.clone()) {
            continue;
        }
        let element = &elements[&id];
        let kind = element["type"].as_str().unwrap_or_default();
        if kinds(kind).is_some() {
            found.push(Block { id: id.clone(), kind: kind.to_owned() });
        }
        let children = element["children"].as_array().into_iter().flatten().filter_map(Value::as_str);
        let children: Vec<&str> = children.collect();
        stack.extend(children.into_iter().rev().map(|child| (child.to_owned(), depth + 1)));
    }
    found
}

/// The block a body names as its card's figure.
fn figure(body: &Value) -> Option<Block> {
    let root = body["root"].as_str()?;
    let id = body["elements"][root]["props"]["summary"]["visual"].as_str()?;
    let kind = body["elements"][id]["type"].as_str()?;
    Some(Block { id: id.to_owned(), kind: kind.to_owned() })
}

/// What `section`, a report's put (body or markdown), leaves out of `last`, the
/// data of that report's last version.
pub(super) fn lost(last: &Value, section: &Value) -> Lost {
    let (before, after) = (&last["body"], &section["body"]);
    let files = section["attachments"].as_array().is_some_and(|files| !files.is_empty());
    let figure = figure(before).filter(|was| figure(after).is_none() && !(was.kind == "Attachments" && files));
    let mut left: Vec<Option<Block>> = structured(after).into_iter().map(Some).collect();
    let mut take = |kept: &dyn Fn(&Block) -> bool| -> bool {
        match left.iter_mut().find(|one| one.as_ref().is_some_and(kept)) {
            Some(one) => {
                *one = None;
                true
            }
            None => false,
        }
    };
    // By id (whatever it shows now), then by type, then by kind.
    let mut missing: Vec<Block> = structured(before).into_iter().filter(|was| !take(&|now| now.id == was.id)).collect();
    missing.retain(|was| !take(&|now| now.kind == was.kind));
    missing.retain(|was| {
        let theirs = kinds(&was.kind).unwrap_or_default();
        !take(&|now| kinds(&now.kind).unwrap_or_default().iter().any(|kind| theirs.contains(kind)))
    });
    Lost { figure, blocks: missing }
}

/// The report a put under `key` writes over: the live section when it is a
/// report, else, with none live, the key's last report when it left because
/// the user marked it seen or its task ended (a put continues it), while
/// history keeps it. A key removed, resolved or left by a lead starts afresh.
fn last_version(db: &Connection, project: &str, key: &str, live: Option<&Row>) -> Result<Option<Row>> {
    if let Some(row) = live {
        return Ok((row.kind == "report").then(|| row.clone()));
    }
    let ending: Option<String> = db
        .query_row("SELECT reason FROM project_brief_endings WHERE project_id=?1 AND key=?2", params![project, key], |r| r.get(0))
        .optional()?;
    if !matches!(ending.as_deref(), Some("seen" | "archived")) {
        return Ok(None);
    }
    Ok(sections::find(db, project, key, None)?.filter(|row| !row.live && row.kind == "report"))
}

fn listed(lost: &Lost) -> String {
    let mut parts = vec![];
    if let Some(figure) = &lost.figure {
        parts.push(format!("the card's figure (summary.visual: {} {})", figure.kind, figure.id));
    }
    parts.extend(lost.blocks.iter().map(|block| format!("{} {}", block.kind, block.id)));
    parts.join(", ")
}

fn quoted(names: &[String]) -> String {
    names.iter().map(|name| format!("\"{name}\"")).collect::<Vec<_>>().join(",")
}

/// The rejection of change `index`, a put of a report under `key` that leaves
/// out what its last version showed and `drops` does not name; None when it
/// keeps it all, or writes no report over one.
pub(super) fn check(
    db: &Connection,
    project: &str,
    index: usize,
    key: &str,
    section: &Value,
    drops: &[String],
    live: Option<&Row>,
) -> Result<Option<Value>> {
    if section["kind"] != "report" {
        return Ok(None);
    }
    let Some(last) = last_version(db, project, key, live)? else { return Ok(None) };
    let lost = lost(&last.data, section).without(drops);
    if lost.is_empty() {
        return Ok(None);
    }
    let field = if section.get("markdown").is_some_and(|text| !text.is_null()) { "markdown" } else { "body" };
    let names = lost.names();
    let (state, keep) = if last.live {
        (
            String::new(),
            format!(
                "To change only words, edit or patch those blocks instead, e.g. {{op:\"edit\", key:\"{key}\", elements:{{<id>: block}}}}: \
                 every other block, the details, sources and files stay."
            ),
        )
    } else {
        let why = if last.history_reason.as_deref() == Some("archived") { "left with its task" } else { "marked seen" };
        (
            format!(", {why}"),
            format!(
                "brief_get keys:[\"{key}\"] returns that version under left (history keeps it {HISTORY_DAYS} days): \
                 copy the blocks you keep from it."
            ),
        )
    };
    let reason = format!(
        "This put replaces report {key} whole, and its last version ({}{state}) showed what this one leaves out: {}. {keep} \
         To keep them, put them in this body again{}. To leave them out on purpose, send this put again with drops:[{}].",
        last.version,
        listed(&lost),
        if lost.figure.is_some() { " and name the figure as summary.visual" } else { "" },
        quoted(&names),
    );
    Ok(Some(problem("visual_dropped", format!("changes[{index}].{field}"), reason, "sections")))
}

/// A put's `drops`: the names, or the problem with it.
pub(super) fn parse_drops(at: &str, object: &serde_json::Map<String, Value>, problems: &mut Vec<Value>) -> Result<Vec<String>, ()> {
    let Some(sent) = object.get("drops").filter(|sent| !sent.is_null()) else { return Ok(vec![]) };
    let names = sent.as_array().filter(|names| names.len() <= MAX_DROPS).and_then(|names| {
        names.iter().map(|name| name.as_str().filter(|name| !name.is_empty() && name.len() <= 64).map(str::to_owned)).collect::<Option<Vec<_>>>()
    });
    names.ok_or_else(|| {
        problems.push(problem("invalid_change", format!("{at}.drops"), format!(
            "drops lists what this put leaves out of the report's last version on purpose: up to {MAX_DROPS} block ids, \
             and \"{FIGURE}\" for the card's figure, e.g. [\"{FIGURE}\",\"findings\"]."), "sections"));
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body(root: Value, elements: Value) -> Value {
        let mut elements = elements;
        elements["body"] = root;
        json!({"body":{"root":"body","elements":elements}})
    }

    /// YN-246 v6, in synthetic form: a Table on the card, Findings and Sources in the body.
    fn v6() -> Value {
        body(
            json!({"type":"BriefBody","props":{"summary":{"lead":"lead","visual":"table","size":"wide"},"details":["more"]},
                "children":["lead","table","more","sources"]}),
            json!({
                "lead":{"type":"Markdown","props":{"text":"Seven items, three structural."}},
                "table":{"type":"Table","props":{"id":"items","columns":[{"key":"n","label":"Item"}],"rows":[{"id":"r1","cells":{"n":"P1"}}]}},
                "more":{"type":"Group","props":{"title":"Details"},"children":["findings"]},
                "findings":{"type":"Findings","props":{"items":[{"id":"f1","source":"x.rs:1","severity":"high","text":"A gap."}]}},
                "sources":{"type":"Sources","props":{"items":[{"id":"s1","label":"Code","href":"https://example.com"}]}},
            }),
        )
    }

    fn names(lost: &Lost) -> Vec<String> {
        lost.names()
    }

    #[test]
    fn a_markdown_put_over_v6_loses_the_figure_and_every_structured_block() {
        let v7 = json!({"kind":"report","markdown":"Seven items.","attachments":[{"name":"report.md","path":"/x/report.md"}]});
        assert_eq!(names(&lost(&v6(), &v7)), ["summary.visual", "table", "findings", "sources"]);
    }

    #[test]
    fn a_kept_card_figure_still_reports_a_block_only_in_the_body() {
        let mut next = v6();
        let root = &mut next["body"]["elements"]["body"];
        root["children"] = json!(["lead", "table", "sources"]);
        root["props"]["details"] = json!([]);
        next["body"]["elements"].as_object_mut().unwrap().remove("more");
        next["body"]["elements"].as_object_mut().unwrap().remove("findings");
        assert_eq!(names(&lost(&v6(), &next)), ["findings"]);
    }

    #[test]
    fn an_equivalent_form_keeps_what_it_stands_for() {
        // The table became a chart under another id; the findings a checklist.
        let next = body(
            json!({"type":"BriefBody","props":{"summary":{"lead":"lead","visual":"chart","size":"wide"}},"children":["lead","chart","list","sources"]}),
            json!({
                "lead":{"type":"Markdown","props":{"text":"Seven items."}},
                "chart":{"type":"BarChart","props":{"id":"c"}},
                "list":{"type":"Checklist","props":{"items":[]}},
                "sources":{"type":"Sources","props":{"items":[]}},
            }),
        );
        assert_eq!(lost(&v6(), &next), Lost::default());
        // The same id showing another structured type keeps it too.
        let mut renamed = v6();
        renamed["body"]["elements"]["findings"]["type"] = json!("Table");
        assert_eq!(lost(&v6(), &renamed), Lost::default());
    }

    #[test]
    fn a_text_report_stays_free_to_be_text() {
        let text = json!({"kind":"report","markdown":"Short note."});
        assert_eq!(lost(&text, &json!({"kind":"report","markdown":"A longer note."})), Lost::default());
        assert_eq!(lost(&json!({}), &v6()), Lost::default());
    }

    #[test]
    fn drops_name_what_goes_on_purpose() {
        let v7 = json!({"kind":"report","markdown":"Seven items."});
        let all = lost(&v6(), &v7);
        assert_eq!(all.without(&["summary.visual".into(), "table".into(), "findings".into(), "sources".into()]), Lost::default());
        // The figure's own block id names the figure too.
        let some = lost(&v6(), &v7).without(&["table".into()]);
        assert_eq!(names(&some), ["findings", "sources"]);
    }

    #[test]
    fn a_picture_figure_is_kept_by_a_picture_among_the_files() {
        let last = body(
            json!({"type":"BriefBody","props":{"summary":{"lead":"lead","visual":"shot"}},"children":["lead","shot"]}),
            json!({"lead":{"type":"Markdown","props":{"text":"x"}},"shot":{"type":"Attachments","props":{"items":[{"name":"a.png"}]}}}),
        );
        let next = json!({"kind":"report","markdown":"x","attachments":[{"name":"a.png","path":"/x/a.png"}]});
        assert_eq!(lost(&last, &next), Lost::default());
        assert_eq!(names(&lost(&last, &json!({"kind":"report","markdown":"x"}))), ["summary.visual"]);
    }
}
