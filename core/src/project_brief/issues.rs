//! Issues of a report that comes out in issues (YN-289): which issue each
//! version's body is, the card's newest published issue, and whether the
//! user has read it.
//!
//! A version names its issue in its BriefBody summary's `edition {id, state,
//! title?}` (brief-contract.ts). Only a `published` edition is an issue; a
//! revision keeps its id; a draft (`editing`, or no edition) is no issue. An
//! issue is read, per card identity and edition id, when the user's browser
//! showed a live published version of it whole (sections::mark_opened) or
//! the user marked that live version seen (sections::mark_seen): never by a
//! draft, a past issue or a page that did not draw. A revision of an issue
//! read keeps it read. Nothing here changes a section, its version, the
//! Brief's version, Seen or opened.
use super::*;

/// What a version says of its issue.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Edition {
    pub id: String,
    pub published: bool,
    pub title: Option<String>,
}

/// The edition a section body names, as the validator accepted it; None
/// without one, or with one that does not read as one.
pub(super) fn of_body(body: &Value) -> Option<Edition> {
    let root = body["root"].as_str()?;
    of_value(&body["elements"][root]["props"]["summary"]["edition"])
}

fn of_value(edition: &Value) -> Option<Edition> {
    let id = edition["id"].as_str().filter(|id| !id.is_empty() && id.len() <= 40)?;
    let published = match edition["state"].as_str()? {
        "published" => true,
        "editing" => false,
        _ => return None,
    };
    Some(Edition { id: id.to_owned(), published, title: edition["title"].as_str().map(str::to_owned) })
}

/// The issue a version of a report is, when it is a published one.
fn published(row: &sections::Row) -> Option<Edition> {
    if row.kind != "report" {
        return None;
    }
    of_body(&row.data["body"]).filter(|edition| edition.published)
}

/// Records that the user read the issue `row` is, a live report's version
/// they were shown whole or marked seen: nothing for a version that is no
/// published issue. True when this recorded it; an issue read before stays
/// as it was.
pub(super) fn mark_read(tx: &Connection, project: &str, row: &sections::Row, at: &str) -> Result<bool> {
    let Some(edition) = published(row) else { return Ok(false) };
    let changed = tx.execute(
        "INSERT INTO project_brief_issue_reads(project_id,section_id,issue,version,at) VALUES(?1,?2,?3,?4,?5)
         ON CONFLICT(project_id,section_id,issue) DO NOTHING",
        params![project, row.identity, edition.id, row.version, at],
    )?;
    Ok(changed == 1)
}

/// A kept version of a card, by its identity: what finding its issue reads.
struct Kept {
    version: i64,
    live: bool,
    edition: Option<Edition>,
}

/// Every version of the card with this identity that is live or history
/// still keeps, newest first, with only the edition of each read from its
/// body (sections::of_identity reads them whole).
fn kept(db: &Connection, project: &str, identity: i64) -> Result<Vec<Kept>> {
    let mut query = db.prepare_cached(
        "SELECT version,live,json_extract(data,'$.body.elements.'||json_quote(json_extract(data,'$.body.root'))||'.props.summary.edition')
         FROM project_brief_sections WHERE project_id=?1 AND COALESCE(lineage,seq)=?2 AND kind='report' AND (live=1 OR history_at>=?3)
         AND json_valid(data) ORDER BY version DESC, seq DESC",
    )?;
    let rows = query.query_map(params![project, identity, sections::history_cutoff()], |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, bool>(1)?, r.get::<_, Option<String>>(2)?))
    })?;
    rows.map(|row| {
        let (version, live, edition) = row?;
        let edition = edition.and_then(|text| serde_json::from_str::<Value>(&text).ok()).and_then(|value| of_value(&value));
        Ok(Kept { version, live, edition })
    })
    .collect()
}

/// A card's newest published issue: its id, its newest version, and the
/// newest version before it that is not this issue nor a draft (a past
/// issue to open, if any).
struct Latest {
    edition: Edition,
    version: i64,
    live: bool,
    past: Option<i64>,
}

fn latest_in(kept: &[Kept]) -> Option<Latest> {
    let at = kept.iter().position(|version| version.edition.as_ref().is_some_and(|edition| edition.published))?;
    let newest = &kept[at];
    let edition = newest.edition.clone()?;
    let past = kept[at + 1..]
        .iter()
        .find(|older| older.edition.as_ref().is_none_or(|other| other.published && other.id != edition.id))
        .map(|older| older.version);
    Some(Latest { edition, version: newest.version, live: newest.live, past })
}

/// Whether the card with this identity has a published issue among the
/// versions kept now: its refresh's "refreshed" run is then no notice, as
/// Home shows the issue itself (YN-289 R6).
pub(super) fn issued(db: &Connection, project: &str, identity: i64) -> Result<bool> {
    Ok(latest_in(&kept(db, project, identity)?).is_some())
}

fn was_read(db: &Connection, project: &str, identity: i64, issue: &str) -> Result<bool> {
    Ok(db
        .query_row(
            "SELECT 1 FROM project_brief_issue_reads WHERE project_id=?1 AND section_id=?2 AND issue=?3",
            params![project, identity, issue],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

/// The image a version's summary shows as its figure, by its attachment's
/// name: a Figure's image, a Collection's first item with one, or the first
/// item of Attachments, when the section keeps it as an image.
fn cover(data: &Value) -> Option<String> {
    let body = &data["body"];
    let root = body["root"].as_str()?;
    let visual = body["elements"][root]["props"]["summary"]["visual"].as_str()?;
    let block = &body["elements"][visual];
    let props = &block["props"];
    let name = match block["type"].as_str()? {
        "Figure" => props["image"].as_str(),
        "Collection" => props["items"].as_array()?.iter().find_map(|item| item["image"].as_str()),
        "Attachments" => props["items"][0]["name"].as_str(),
        _ => None,
    }?;
    data["attachments"]
        .as_array()?
        .iter()
        .any(|file| file["name"] == name && file["kind"] == "image")
        .then(|| name.to_owned())
}

/// The card's newest published issue as Home's main page reads it, or null
/// without one: its edition id and title, the version to open (`live`: the
/// card's live version; else one history keeps), whether the user read it,
/// the card's title, cover image and lead in that version, and `past`, the
/// newest earlier version that is another issue, to open its past issues;
/// `pending` while the user is asked to check or decide on it (R-107).
pub(super) fn view(db: &Connection, project: &str, identity: i64) -> Result<Value> {
    let Some(latest) = latest_in(&kept(db, project, identity)?) else { return Ok(Value::Null) };
    let row = sections::identity_version(db, project, identity, latest.version)?;
    let data = row.as_ref().map(|row| &row.data);
    // An issue whose check or a decision on it waits for the user (R-107) is in Needs you instead: one entry for it.
    let pending = match row.as_ref().filter(|row| row.live) {
        Some(row) => sections::waits_for_user(db, row)?,
        None => false,
    };
    let mut view = json!({
        "id":latest.edition.id,
        "title":latest.edition.title,
        "version":latest.version,
        "live":latest.live,
        "read":was_read(db, project, identity, &latest.edition.id)?,
        "cardTitle":data.and_then(|data| data["title"].as_str()),
        "cover":data.and_then(cover),
        "lead":data.and_then(|data| super::refresh_writes::lead(&data["body"])),
        "past":latest.past,
    });
    if pending {
        view["pending"] = json!(true);
    }
    Ok(view)
}
