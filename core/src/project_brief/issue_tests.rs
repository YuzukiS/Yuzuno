//! Issues of a report that comes out in issues (YN-289): which version is the
//! card's newest published issue, when the user has read it, and what that
//! changes (only the issue's own read mark, and the refresh's "refreshed"
//! notice). Synthetic cards and dates; the design's acceptance numbers (§8)
//! are named where a test covers one.
use super::{
    refresh,
    tests::lab,
    update::{self, Checker},
    *,
};
use crate::model::MessageReceipt;
use tower::ServiceExt;

const KEY: &str = "digest/weekly";

fn accept(section: &Value) -> Result<Value, Value> {
    Ok(section.clone())
}

/// A body whose summary names `edition` (none when null), and whose figure
/// is the cover image.
fn body(text: &str, edition: Value) -> Value {
    let mut summary = json!({"lead":"lead","visual":"cover"});
    if !edition.is_null() {
        summary["edition"] = edition;
    }
    json!({"root":"body","elements":{
        "body":{"type":"BriefBody","props":{"summary":summary},"children":["cover","lead"]},
        "cover":{"type":"Figure","props":{"image":"cover.png","alt":"A synthetic cover","hotspots":[]}},
        "lead":{"type":"Markdown","props":{"text":text}}}})
}

fn edition(id: &str, state: &str) -> Value {
    json!({"id":id,"state":state,"title":format!("Issue {id}")})
}

/// `a` starts Turn `turn` from the user's own message, so it may make a refresh.
fn user_turn(ws: &Workspace, turn: &str) {
    let input = crate::model::MessageInput { client_message_id: format!("a-{turn}"), text: "Synthetic request.".into(), text_blocks: None,
        images: vec![], expected_turn_id: None, question: None, clarification: None };
    let receipt = serde_json::from_value::<MessageReceipt>(json!({"input":input,"origin":{"kind":"client"},"status":"accepted","turnId":turn})).unwrap();
    let id = turn.to_owned();
    ws.store.update("a", "test/turn", &json!({}), move |d| {
        for t in &mut d.turns {
            t["status"] = json!("completed");
        }
        d.turns.push(json!({"id":id,"status":"inProgress","items":[]}));
        d.message_receipts.push(receipt);
        d.agent.status = "working".into();
        d.agent.connection_state = "connected".into();
    }).unwrap();
}

fn version(ws: &Workspace, project: &str) -> i64 {
    sections::brief_version(&ws.store.db.read().unwrap(), project).unwrap()
}

async fn write(ws: &Arc<Workspace>, project: &str, change: Value) {
    let expected = version(ws, project);
    let input = json!({"requestId":format!("u-{}", uuid::Uuid::new_v4()),"expectedVersion":expected,"changes":[change]});
    let answer = update::update(ws, &Checker::Fake(accept), "a", input).await.unwrap();
    assert!(answer.is_ok(), "{answer:?}");
}

/// The cover image's file, beside the Workspace's data.
fn cover_file(ws: &Workspace) -> std::path::PathBuf {
    ws.data_dir.parent().unwrap().join("cover.png")
}

/// `a` puts the card with this text and edition (the cover kept as an image).
async fn put(ws: &Arc<Workspace>, project: &str, text: &str, edition: Value) {
    let change = json!({"op":"put","key":KEY,"kind":"report","title":"Synthetic weekly · Code","body":body(text, edition),
        "attachments":[{"name":"cover.png","path":cover_file(ws)}]});
    write(ws, project, change).await;
}

/// A Project whose lead `a` put the weekly, without an edition yet, and made
/// it refresh itself every week; its identity on Home.
async fn weekly() -> (tempfile::TempDir, Arc<Workspace>, String, i64) {
    let (dir, ws, project) = lab();
    std::fs::write(cover_file(&ws), b"synthetic cover bytes").unwrap();
    user_turn(&ws, "u1");
    let change = json!({"op":"put","key":KEY,"kind":"report","title":"Synthetic weekly · Code","body":body("The first issue.", Value::Null),
        "refresh":{"every":"week","days":[1],"at":"09:00","instruction":"Write this week's synthetic issue."}});
    write(&ws, &project, change).await;
    let identity = live(&ws, &project).identity;
    (dir, ws, project, identity)
}

fn live(ws: &Workspace, project: &str) -> sections::Row {
    sections::live_key(&ws.store.db.read().unwrap(), project, KEY).unwrap().unwrap()
}

/// The card's issue as Home's main page reads it (GET /api/brief-refreshes).
fn issue(ws: &Workspace, identity: i64) -> Value {
    let list = refresh::list(&ws.store).unwrap();
    list["items"].as_array().unwrap().iter().find(|item| item["identity"] == identity).unwrap()["issue"].clone()
}

fn issued(ws: &Workspace, identity: i64) -> bool {
    refresh::notice_states(&ws.store).unwrap().iter().find(|state| state.identity == identity).unwrap().issued
}

/// The browser's receipt that it showed the live version whole.
fn open(ws: &Workspace, project: &str) -> Value {
    let row = live(ws, project);
    let opened = sections::Opened { workspace_id: ws.store.workspace_id().unwrap(), section_id: row.identity, key: KEY.into(), version: row.version };
    sections::mark_opened(&ws.store, project, &opened).unwrap()
}

fn reads(ws: &Workspace) -> Vec<(String, i64)> {
    let db = ws.store.db.read().unwrap();
    let mut query = db.prepare("SELECT issue,version FROM project_brief_issue_reads ORDER BY version").unwrap();
    query.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().collect::<rusqlite::Result<_>>().unwrap()
}

fn rows(ws: &Workspace, sql: &str) -> i64 {
    ws.store.db.read().unwrap().query_row(sql, [], |r| r.get(0)).unwrap()
}

/// §8 #1, #2, #6, #10: a card has an issue only once a version says it is a
/// published one; it is that issue's newest version. Shown whole, it is read,
/// and stays read through its revisions (edit, or a put that keeps its
/// edition while the next issue is prepared). A new id is a new issue.
#[tokio::test(flavor = "multi_thread")]
async fn the_newest_published_edition_is_the_issue_and_its_revisions_stay_read() {
    let (_dir, ws, project, identity) = weekly().await;
    assert_eq!(issue(&ws, identity), Value::Null, "#10: no edition, no issue");
    assert!(!issued(&ws, identity));

    put(&ws, &project, "The Dec 21 issue.", edition("2026-12-21", "published")).await;
    let first = issue(&ws, identity);
    assert_eq!(first, json!({"id":"2026-12-21","title":"Issue 2026-12-21","version":2,"live":true,"read":false,
        "cardTitle":"Synthetic weekly · Code","cover":"cover.png","lead":"The Dec 21 issue.","past":1}), "#1");
    assert!(issued(&ws, identity));
    // An edit of the same issue changes it in place: the same issue, its newer version.
    write(&ws, &project, json!({"op":"edit","key":KEY,"elements":{"lead":{"type":"Markdown","props":{"text":"The Dec 21 issue, fixed."}}}})).await;
    assert_eq!((issue(&ws, identity)["id"].clone(), issue(&ws, identity)["version"].clone()), (json!("2026-12-21"), json!(3)));

    let opened = open(&ws, &project);
    assert_eq!((opened["recorded"].clone(), opened["issueRead"].clone()), (json!(true), json!(true)), "{opened}");
    assert_eq!(issue(&ws, identity)["read"], true);
    assert_eq!(reads(&ws), [("2026-12-21".to_owned(), 3)]);
    // #6 and #2: a revision after reading, and the put that keeps the issue while the next is prepared.
    put(&ws, &project, "The Dec 21 issue. Next issue in preparation.", edition("2026-12-21", "published")).await;
    let kept = issue(&ws, identity);
    assert_eq!((kept["id"].clone(), kept["version"].clone(), kept["read"].clone(), kept["past"].clone()),
        (json!("2026-12-21"), json!(4), json!(true), json!(1)));
    let again = open(&ws, &project);
    assert_eq!((again["recorded"].clone(), again["issueRead"].clone()), (json!(true), json!(false)), "read before: nothing new");
    // The project page's changed mark is as before: each version counts until opened.
    put(&ws, &project, "The Dec 28 issue.", edition("2026-12-28", "published")).await;
    let next = issue(&ws, identity);
    assert_eq!((next["id"].clone(), next["version"].clone(), next["read"].clone(), next["past"].clone()),
        (json!("2026-12-28"), json!(5), json!(false), json!(4)), "a new id is a new issue");
}

/// §8 #3 (counterexample 1) and #8: a draft that took the live place is no
/// issue. Opening it whole records it opened, never the issue read; the issue
/// is still the published version history keeps. Seen on a draft reads no
/// issue; Seen on a published live version reads it.
#[tokio::test(flavor = "multi_thread")]
async fn a_draft_in_the_live_place_is_never_read_as_an_issue_and_seen_reads_only_a_published_one() {
    let (_dir, ws, project, identity) = weekly().await;
    put(&ws, &project, "The Dec 28 issue.", edition("2026-12-28", "published")).await;
    put(&ws, &project, "Draft of the next issue.", edition("2027-01-04", "editing")).await;
    let shown = issue(&ws, identity);
    assert_eq!((shown["id"].clone(), shown["version"].clone(), shown["live"].clone(), shown["read"].clone()),
        (json!("2026-12-28"), json!(2), json!(false), json!(false)), "{shown}");
    let opened = open(&ws, &project);
    assert_eq!((opened["recorded"].clone(), opened["issueRead"].clone()), (json!(true), json!(false)), "{opened}");
    assert_eq!(issue(&ws, identity)["read"], false);
    // A draft without any edition is no issue either.
    put(&ws, &project, "Another draft.", Value::Null).await;
    assert_eq!((issue(&ws, identity)["version"].clone(), issue(&ws, identity)["past"].clone()), (json!(2), json!(1)));
    let marked = sections::mark_seen(&ws.store, &project, &[(KEY.to_owned(), 4)]).unwrap();
    assert_eq!(marked["archived"], json!([KEY]));
    assert!(reads(&ws).is_empty(), "Seen on a draft reads no issue");
    assert_eq!(issue(&ws, identity)["read"], false);

    // Its owner writes it again after the Seen (the same card): published and marked seen at that version.
    put(&ws, &project, "The Jan 4 issue.", edition("2027-01-04", "published")).await;
    let next = live(&ws, &project);
    assert_eq!(next.identity, identity);
    sections::mark_seen(&ws.store, &project, &[(KEY.to_owned(), next.version - 1)]).unwrap();
    assert!(reads(&ws).is_empty(), "an older version than the live one reads no issue");
    sections::mark_seen(&ws.store, &project, &[(KEY.to_owned(), next.version)]).unwrap();
    assert_eq!(reads(&ws), [("2027-01-04".to_owned(), next.version)]);
    let read = issue(&ws, identity);
    assert_eq!((read["id"].clone(), read["read"].clone(), read["live"].clone()), (json!("2027-01-04"), json!(true), json!(false)),
        "#8: read; the card is in Home's history now");
}

/// §8 #7 and #13 (counterexample 3): with two issues missed, only the newest
/// is given; reading it never marks the older one read, and the older one
/// never comes back. Read is the Core's, so every device reads the same.
#[tokio::test(flavor = "multi_thread")]
async fn after_two_missed_issues_only_the_newest_is_given_and_reading_it_reads_only_it() {
    let (_dir, ws, project, identity) = weekly().await;
    put(&ws, &project, "The Dec 21 issue.", edition("2026-12-21", "published")).await;
    put(&ws, &project, "The Dec 28 issue.", edition("2026-12-28", "published")).await;
    assert_eq!((issue(&ws, identity)["id"].clone(), issue(&ws, identity)["past"].clone()), (json!("2026-12-28"), json!(2)));
    open(&ws, &project);
    assert_eq!(reads(&ws), [("2026-12-28".to_owned(), 3)], "the Dec 21 issue is not read");
    assert_eq!((issue(&ws, identity)["id"].clone(), issue(&ws, identity)["read"].clone()), (json!("2026-12-28"), json!(true)));
}

/// §8 #4: a past issue has no receipt to give: a receipt for a version that is
/// not live records nothing, and the issue Home gives is as it was.
#[tokio::test(flavor = "multi_thread")]
async fn a_receipt_for_a_past_issue_records_nothing() {
    let (_dir, ws, project, identity) = weekly().await;
    put(&ws, &project, "The Dec 21 issue.", edition("2026-12-21", "published")).await;
    put(&ws, &project, "The Dec 28 issue.", edition("2026-12-28", "published")).await;
    let opened = sections::Opened { workspace_id: ws.store.workspace_id().unwrap(), section_id: identity, key: KEY.into(), version: 2 };
    assert!(sections::mark_opened(&ws.store, &project, &opened).is_err());
    assert!(reads(&ws).is_empty());
    assert_eq!(issue(&ws, identity)["read"], false);
}

/// The browser's route announces a receipt that read an issue, as one that
/// recorded a newer version, so every page reads Home again.
#[tokio::test(flavor = "multi_thread")]
async fn the_opened_route_answers_and_announces_an_issue_read() {
    let (_dir, ws, project, _) = weekly().await;
    put(&ws, &project, "The Dec 28 issue.", edition("2026-12-28", "published")).await;
    let row = live(&ws, &project);
    let body = json!({"workspaceId":ws.store.workspace_id().unwrap(),"sectionId":row.identity,"key":KEY,"version":row.version});
    let mut events = ws.changes.subscribe(None);
    let request = axum::http::Request::builder().method("POST").uri(format!("/api/projects/{project}/brief/opened"))
        .header("content-type", "application/json").body(axum::body::Body::from(body.to_string())).unwrap();
    let response = super::router().with_state(ws.clone()).oneshot(request).await.unwrap();
    assert_eq!(response.status().as_u16(), 200);
    let answer: Value = serde_json::from_slice(&axum::body::to_bytes(response.into_body(), 1 << 20).await.unwrap()).unwrap();
    assert_eq!(answer["issueRead"], true, "{answer}");
    let announced: Value = serde_json::from_str(&events.try_next().expect("announced").data).unwrap();
    assert_eq!((announced["scope"].clone(), announced["projectId"].clone()), (json!("brief"), json!(project)));
}

/// The read marks are a table of their own: opening a Workspace again keeps
/// every row there and elsewhere, and one made before it gains it empty.
#[tokio::test(flavor = "multi_thread")]
async fn the_read_marks_are_a_new_table_and_opening_again_keeps_every_row() {
    let (_dir, ws, project, _) = weekly().await;
    put(&ws, &project, "The Dec 28 issue.", edition("2026-12-28", "published")).await;
    open(&ws, &project);
    let counts = |ws: &Workspace| ["project_brief_sections", "project_brief_opened", "project_brief_seen", "project_brief_refreshes", "project_brief_issue_reads"]
        .map(|table| rows(ws, &format!("SELECT COUNT(*) FROM {table}")));
    let before = counts(&ws);
    assert_eq!(before[4], 1);
    super::migrate(&ws.store.db.write().unwrap()).unwrap();
    assert_eq!(counts(&ws), before, "opened again: every row kept");
    // A database from before this table: it is added, empty, and nothing else changes.
    ws.store.db.write().unwrap().execute_batch("DROP TABLE project_brief_issue_reads").unwrap();
    super::migrate(&ws.store.db.write().unwrap()).unwrap();
    let after = counts(&ws);
    assert_eq!((&after[..4], after[4]), (&before[..4], 0));
}

/// R-107 §2.7: an issue that asks the user to check it is not in the issue
/// strip (`pending`): Needs you is its one entry. Answered, it is read at the
/// version answered and still waits for its owner; resolved, it is an issue
/// like any other.
#[tokio::test(flavor = "multi_thread")]
async fn an_issue_asking_for_a_check_is_pending_and_read_once_answered() {
    let (_dir, ws, project, identity) = weekly().await;
    write(&ws, &project, json!({"op":"put","key":KEY,"kind":"report","title":"Synthetic weekly · Code",
        "body":body("The Dec 21 issue.", edition("2026-12-21", "published")),"check":{},
        "attachments":[{"name":"cover.png","path":cover_file(&ws)}]})).await;
    let shown = issue(&ws, identity);
    assert_eq!((shown["pending"].clone(), shown["read"].clone()), (json!(true), json!(false)), "{shown}");
    let version = live(&ws, &project).version;
    let reply = || super::home::ReplyInput { key: Some(KEY.into()), agent_id: "a".into(), text: String::new(), client_message_id: "c1".into(),
        choice: Some("ok".into()), version: None, title: None, ask_version: Some(version), shown_version: Some(version), about_version: Some(version),
        workspace_id: Some(ws.store.workspace_id().unwrap()), form: None, images: vec![], files: vec![], intent: Default::default(), note: None };
    super::home::reply(&ws, project.clone(), reply()).await.unwrap();
    ws.store.update_receipt_picking("a", "test/accepted", &json!({}), "c1", |meta| {
        for receipt in meta.message_receipts.iter_mut().filter(|r| r.input.client_message_id == "c1") {
            receipt.status = "accepted".into();
            receipt.error = None;
        }
    }, |_| ()).unwrap();
    super::home::reply(&ws, project.clone(), reply()).await.unwrap();
    let shown = issue(&ws, identity);
    assert_eq!((shown["pending"].clone(), shown["read"].clone()), (json!(true), json!(true)), "{shown}");
    write(&ws, &project, json!({"op":"resolve","key":KEY})).await;
    assert!(issue(&ws, identity).get("pending").is_none());
}
