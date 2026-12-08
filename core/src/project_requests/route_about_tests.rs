//! YN-269 (R-82): a follow-up written while reading a report names the
//! version on the user's screen (`about`). Core checks it is a report of the
//! Project it still keeps, live or in history, keeps it with the follow-up as
//! that version was, names it in the front desk's head and shows it under the
//! follow-up. The same client ID again names the same version or none. A
//! request takes none. Every name and report here is synthetic.
use super::*;
use crate::project_requests::{migrate, ReportRef};

impl Lab {
    /// Lead puts the report `key` (a new one, or its next version).
    async fn about_report(&self, key: &str, title: &str) {
        self.brief("lead", json!({"op":"put","key":key,"kind":"report","title":title,"markdown":"六项改进，按证据与验收排序。"})).await;
    }

    /// The live section `key`'s identity on Home and version.
    fn about_live(&self, key: &str) -> (i64, i64) {
        self.ws.store.db.read().unwrap().query_row(
            "SELECT COALESCE(lineage,seq),version FROM project_brief_sections WHERE project_id=?1 AND key=?2 AND live=1",
            params![self.project, key], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
    }

    /// The user marks the report `key` seen at its current version on Home: it moves to history.
    async fn about_seen(&self, key: &str) {
        let (_, version) = self.about_live(key);
        let app = crate::project_brief::router().with_state(self.ws.clone());
        let request = HttpRequest::builder().method("POST").uri(format!("/api/projects/{}/brief/seen", self.project))
            .header("content-type", "application/json")
            .body(Body::from(json!({"sections":[{"key":key,"version":version}]}).to_string())).unwrap();
        assert_eq!(app.oneshot(request).await.unwrap().status(), StatusCode::OK);
    }

    fn about_words(&self, text: &str, id: &str, about: Option<(i64, i64)>) -> Words {
        Words { about: about.map(|(section_id, version)| ReportRef { section_id, version }), ..self.words(text, id) }
    }

    /// The user's page posts `body` as a follow-up to R-n: Core's status and answer.
    async fn about_post(&self, n: i64, body: Value) -> (StatusCode, String) {
        let request = HttpRequest::builder().method("POST").uri(format!("/api/projects/{}/requests/{n}/replies", self.project))
            .header("content-type", "application/json").body(Body::from(body.to_string())).unwrap();
        let answer = crate::project_requests::router().with_state(self.ws.clone()).oneshot(request).await.unwrap();
        let status = answer.status();
        let bytes = axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap();
        (status, String::from_utf8(bytes.to_vec()).unwrap())
    }

    fn about_replies(&self) -> i64 {
        self.count("SELECT COUNT(*) FROM project_request_replies")
    }
}

/// Refused before anything was kept or sent, with this code.
fn about_refused(error: anyhow::Error, code: &str) {
    assert!(error.is::<crate::collaboration_credentials::MessageNotSubmitted>(), "nothing was sent: {error}");
    assert!(error.to_string().starts_with(code), "{error}");
}

// §2.6: the version on the screen is kept with the follow-up as it was then
// (its key and title), named in the front desk's head before the user's
// words, and shown under the follow-up; a version in history as well as the
// live one. The page reads `followUpAbout` before it sends one.
#[tokio::test]
async fn a_follow_up_names_the_report_version_it_was_written_beside() {
    let lab = lab();
    let listed = page(&lab.ws.store.db.read().unwrap(), &lab.project, None, None).unwrap();
    assert_eq!(listed["followUpAbout"], json!(true), "the capability, before any request");
    let n = lab.say("导出按钮放到右上角", "m1").await;
    lab.about_report("yn-1-review", "导出按钮评审").await;
    let (id, first) = lab.about_live("yn-1-review");
    let words = "手机上还是看不到。";
    let answer = follow_up(&lab.ws, &lab.project, n, lab.about_words(words, "f1", Some((id, first)))).await.unwrap();
    let kept = json!({"sectionId":id,"key":"yn-1-review","version":first,"title":"导出按钮评审"});
    assert_eq!(answer["reply"]["about"], kept, "{answer}");
    assert_eq!(lab.request(n)["replies"][0]["about"], kept);
    let text = lab.receipt("desk", "f1").unwrap().input.text;
    assert!(text.contains(&format!("Written while reading report “导出按钮评审” (`yn-1-review` version {first}). The user's words, verbatim:")),
        "{text}");
    assert!(text.ends_with(&format!("\n\n{words}")), "the user's words stay as they wrote them: {text}");

    // Seen, the report moves to history; put again, it goes on under its identity, a version up.
    lab.about_seen("yn-1-review").await;
    lab.about_report("yn-1-review", "导出按钮评审（二）").await;
    let (again, second) = lab.about_live("yn-1-review");
    assert_eq!(again, id, "the same report on Home");
    assert!(second > first);
    let past = follow_up(&lab.ws, &lab.project, n, lab.about_words("第一版里的第三条呢？", "f2", Some((id, first)))).await.unwrap();
    assert_eq!(past["reply"]["about"]["title"], "导出按钮评审", "the version in history, as it was");
    let live = follow_up(&lab.ws, &lab.project, n, lab.about_words("新版看过了", "f3", Some((id, second)))).await.unwrap();
    assert_eq!((live["reply"]["about"]["version"].clone(), live["reply"]["about"]["title"].clone()), (json!(second), json!("导出按钮评审（二）")));
    let title = lab.receipt("desk", "f3").unwrap().input.text;
    assert!(title.contains(&format!("“导出按钮评审（二）” (`yn-1-review` version {second})")), "{title}");

    // Without one, none: null under it, nothing in the head.
    let plain = follow_up(&lab.ws, &lab.project, n, lab.about_words("还有一句", "f4", None)).await.unwrap();
    assert_eq!(plain["reply"]["about"], Value::Null);
    assert!(!lab.receipt("desk", "f4").unwrap().input.text.contains("Written while reading"));
    let replies = lab.request(n)["replies"].clone();
    assert_eq!(replies.as_array().unwrap().iter().map(|r| r["about"]["version"].clone()).collect::<Vec<_>>(),
        [json!(first), json!(first), json!(second), Value::Null]);
}

// §2.6 S4: a version Core does not keep is refused before anything is kept
// or sent, and the page keeps the words: an unknown identity or version,
// another Project's report, or an Ask.
#[tokio::test]
async fn an_unknown_report_version_is_refused_and_nothing_is_kept() {
    let lab = lab();
    let n = lab.say("导出按钮放到右上角", "m1").await;
    lab.about_report("yn-1-review", "导出按钮评审").await;
    let (id, version) = lab.about_live("yn-1-review");
    for (about, case) in [((id, version + 1), "a version not written"), ((id + 1000, version), "an identity not on Home")] {
        let error = follow_up(&lab.ws, &lab.project, n, lab.about_words("看不到", "f1", Some(about))).await.unwrap_err();
        about_refused(error, "report_not_found");
        assert!(lab.receipt("desk", "f1").is_none(), "{case}: not sent");
        assert_eq!(lab.about_replies(), 0, "{case}: not kept");
    }
    // Another Project's report, and an Ask of this one (not a report the page opens), by identity and version.
    let other = lab.ws.store.create_project("Ops", BTreeMap::new()).unwrap().id;
    for (project, key, kind) in [(other.as_str(), "ops-review", "report"), (lab.project.as_str(), "pick", "ask")] {
        lab.ws.store.db.write().unwrap().execute(
            "INSERT INTO project_brief_sections(project_id,key,live,kind,version,owner_id,owner_name,data,updated_at)
             VALUES(?1,?2,1,?3,1,'lead','Lead',?4,?5)",
            params![project, key, kind, json!({"title":"别的","body":{},"attachments":[]}).to_string(), crate::model::now()]).unwrap();
    }
    for (key, id) in [("ops-review", "f2"), ("pick", "f3")] {
        let seq = lab.count(&format!("SELECT seq FROM project_brief_sections WHERE key='{key}'"));
        about_refused(follow_up(&lab.ws, &lab.project, n, lab.about_words("看不到", id, Some((seq, 1)))).await.unwrap_err(),
            "report_not_found");
    }
    assert_eq!(lab.about_replies(), 0);
    // The words are fine: sent without it, the follow-up is kept.
    follow_up(&lab.ws, &lab.project, n, lab.about_words("看不到", "f4", None)).await.unwrap();
    assert_eq!(lab.about_replies(), 1);
}

// §2.6: the same clientMessageId is the same follow-up: sent again with the
// same version it is the one kept; with another version, or none where it
// named one (and one where it named none), it is refused and nothing more is
// kept or sent. A request names no report.
#[tokio::test]
async fn the_same_client_id_names_the_same_version_and_a_request_names_none() {
    let lab = lab();
    let n = lab.say("导出按钮放到右上角", "m1").await;
    lab.about_report("yn-1-review", "导出按钮评审").await;
    let (id, first) = lab.about_live("yn-1-review");
    lab.about_report("yn-1-review", "导出按钮评审（改）").await;
    let (_, second) = lab.about_live("yn-1-review");
    let sent = follow_up(&lab.ws, &lab.project, n, lab.about_words("看不到", "f1", Some((id, second)))).await.unwrap();
    assert_eq!(follow_up(&lab.ws, &lab.project, n, lab.about_words("看不到", "f1", Some((id, second)))).await.unwrap(), sent);
    for about in [Some((id, first)), None] {
        let error = follow_up(&lab.ws, &lab.project, n, lab.about_words("看不到", "f1", about)).await.unwrap_err();
        assert!(error.to_string().contains("already used for another message"), "{about:?}: {error}");
    }
    follow_up(&lab.ws, &lab.project, n, lab.about_words("另一句", "f2", None)).await.unwrap();
    let error = follow_up(&lab.ws, &lab.project, n, lab.about_words("另一句", "f2", Some((id, second)))).await.unwrap_err();
    assert!(error.to_string().contains("already used for another message"), "{error}");
    assert_eq!(lab.about_replies(), 2);
    assert_eq!(lab.sent("desk"), 3, "the request and two follow-ups, each once");
    // A request names no report: refused, nothing kept.
    let error = submit(&lab.ws, &lab.project, Words { about: Some(ReportRef { section_id: id, version: second }), ..lab.words("新需求", "m2") })
        .await.unwrap_err();
    about_refused(error, "about_not_for_requests");
    assert_eq!(lab.count("SELECT COUNT(*) FROM project_requests"), 1);
}

// §2.6 on the wire: the page sends `about` as {sectionId, version}; anything
// else in it is refused before anything is read. An older Core refuses the
// field itself the same way, before anything is kept (Words takes no unknown
// field): 4xx with "unknown field `…`", which the page tells apart from every
// other failure.
#[tokio::test]
async fn the_route_takes_about_as_the_page_sends_it() {
    let lab = lab();
    let n = lab.say("导出按钮放到右上角", "m1").await;
    lab.about_report("yn-1-review", "导出按钮评审").await;
    let (id, version) = lab.about_live("yn-1-review");
    let body = |id: &str, about: Value| json!({"workspaceId":lab.workspace,"text":"看不到","clientMessageId":id,"about":about});
    let (status, answer) = lab.about_post(n, body("f1", json!({"sectionId":id,"version":version}))).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(serde_json::from_str::<Value>(&answer).unwrap()["reply"]["about"]["key"], "yn-1-review");
    let (status, answer) = lab.about_post(n, body("f2", json!({"sectionId":id,"version":version,"key":"yn-1-review"}))).await;
    assert!(status.is_client_error() && answer.contains("unknown field `key`"), "{status} {answer}");
    let (status, answer) = lab.about_post(n, json!({"workspaceId":lab.workspace,"text":"看不到","clientMessageId":"f3","aboutX":1})).await;
    assert!(status.is_client_error() && answer.contains("unknown field `aboutX`"), "as an older Core refuses `about`: {status} {answer}");
    let (status, answer) = lab.about_post(n, body("f4", Value::Null)).await;
    assert_eq!(status, StatusCode::OK, "null is none: {answer}");
    assert_eq!(lab.about_replies(), 2);
}

// Migration: an older database gets the column once, and its follow-ups
// read with none; a follow-up an older Core kept beside a newer one's reads
// the same.
#[tokio::test]
async fn an_older_database_gets_the_about_column_and_its_follow_ups_name_none() {
    let lab = lab();
    let n = lab.say("导出按钮放到右上角", "m1").await;
    follow_up(&lab.ws, &lab.project, n, lab.words("旧的跟进", "f1")).await.unwrap();
    let columns = |db: &Connection| -> i64 {
        db.query_row("SELECT COUNT(*) FROM pragma_table_info('project_request_replies') WHERE name='about'", [], |r| r.get(0)).unwrap()
    };
    {
        let db = lab.ws.store.db.write().unwrap();
        db.execute_batch("ALTER TABLE project_request_replies DROP COLUMN about").unwrap();
        assert_eq!(columns(&db), 0, "as an older Core left it");
        migrate(&db).unwrap();
        migrate(&db).unwrap();
        assert_eq!(columns(&db), 1);
    }
    assert_eq!(lab.request(n)["replies"][0]["about"], Value::Null);
    lab.about_report("yn-1-review", "导出按钮评审").await;
    let (id, version) = lab.about_live("yn-1-review");
    follow_up(&lab.ws, &lab.project, n, lab.about_words("新的跟进", "f2", Some((id, version)))).await.unwrap();
    // A row an older Core wrote, then, beside it: no about.
    let request: String = lab.ws.store.db.read().unwrap()
        .query_row("SELECT id FROM project_requests WHERE project_id=?1 AND n=?2", params![lab.project, n], |r| r.get(0)).unwrap();
    lab.ws.store.db.write().unwrap().execute(
        "INSERT INTO project_request_replies(request_id,n,text,text_blocks,at,message_id,delivered_to,images,files)
         VALUES(?1,3,'旧 Core 的跟进',NULL,?2,'old','[\"desk\"]',NULL,NULL)", params![request, crate::model::now()]).unwrap();
    let replies = lab.request(n)["replies"].clone();
    assert_eq!(replies.as_array().unwrap().iter().map(|r| r["about"]["version"].clone()).collect::<Vec<_>>(),
        [Value::Null, json!(version), Value::Null]);
}
