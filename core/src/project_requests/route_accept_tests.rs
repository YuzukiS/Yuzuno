//! YN-241 (R-56 follow-up #1): a request that waits for the user to accept
//! it is in Home's Needs you, across Projects, once however many tasks,
//! results and reports it has: settled and not confirmed since its newest
//! change, by the rule its Project's page applies. A stage report or a task
//! still going on brings none; reading a report clears none; confirming it,
//! or following it up, takes it out, and after a follow-up only a new
//! delivery brings it back, never a reply (R-61); anything delivered after a
//! confirmation brings it back. An open Ask of its own, or a
//! lead's proposal under it, stands in Needs you instead. Every name and
//! text here is synthetic.
use super::*;

impl Lab {
    /// Needs you as the user's Home reads it alone (`GET /api/home/needs`), held to Home's whole read.
    async fn needs(&self) -> Vec<Value> {
        let app = crate::project_brief::router().with_state(self.ws.clone());
        let read = |uri: &str| {
            let app = app.clone();
            let uri = uri.to_owned();
            async move {
                let answer = app.oneshot(HttpRequest::builder().uri(uri).body(Body::empty()).unwrap()).await.unwrap();
                assert_eq!(answer.status(), StatusCode::OK);
                let bytes = axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap();
                serde_json::from_slice::<Value>(&bytes).unwrap()
            }
        };
        let alone = read("/api/home/needs").await;
        let whole = read("/api/home?history=index").await;
        assert_eq!(alone["needsYou"], whole["needsYou"], "Needs you alone is Home's");
        // What a push read compares (web_push): the same requests, by Project and number.
        let listed: Vec<(String, i64)> = alone["needsYou"].as_array().unwrap().iter().filter(|item| item["kind"] == "request")
            .map(|item| (item["projectId"].as_str().unwrap().to_owned(), item["n"].as_i64().unwrap())).collect();
        let mut pushed = crate::web_push::requests_read(&self.ws.store);
        let mut sorted = listed.clone();
        pushed.sort();
        sorted.sort();
        assert_eq!(pushed, sorted, "a push read finds what Needs you lists");
        alone["needsYou"].as_array().unwrap().clone()
    }

    /// The request items in Needs you, by number.
    async fn accepting(&self) -> Vec<i64> {
        self.needs().await.iter().filter(|item| item["kind"] == "request").map(|item| item["n"].as_i64().unwrap()).collect()
    }

    /// `agent` submits a result on task `key` (its dispatch, if any, as given), with `extra`.
    fn hand_in(&self, agent: &str, key: &str, id: &str, extra: Value) {
        let task = self.task(key);
        let mut input = json!({"requestId":id,"taskId":key,"expectedVersion":task["version"],"summary":"交付","status":"review"});
        if let Some(dispatch) = task["dispatch"]["id"].as_str() {
            input["dispatchId"] = json!(dispatch);
        }
        for (field, value) in extra.as_object().unwrap() {
            input[field] = value.clone();
        }
        self.ws.store.collaboration_call(Some(agent), "task_submit_result", input).unwrap();
    }

    /// The user marks the report `key` read (Seen) on Home.
    async fn mark_seen(&self, key: &str) {
        let version = self.section(key).await.unwrap()["version"].clone();
        let app = crate::project_brief::router().with_state(self.ws.clone());
        let request = HttpRequest::builder().method("POST").uri(format!("/api/projects/{}/brief/seen", self.project))
            .header("content-type", "application/json")
            .body(Body::from(json!({"sections":[{"key":key,"version":version}]}).to_string())).unwrap();
        assert_eq!(app.oneshot(request).await.unwrap().status(), StatusCode::OK);
    }

    async fn confirm_done(&self, n: i64) {
        let (status, answer) = self.confirm_with(n, json!({"workspaceId":self.workspace})).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
    }

    /// The user's page confirms R-n with `body`: Core's status and answer.
    async fn confirm_with(&self, n: i64, body: Value) -> (StatusCode, Value) {
        let app = crate::project_requests::router().with_state(self.ws.clone());
        let request = HttpRequest::builder().method("POST").uri(format!("/api/projects/{}/requests/{n}/confirm", self.project))
            .header("content-type", "application/json").body(Body::from(body.to_string())).unwrap();
        let answer = app.oneshot(request).await.unwrap();
        let status = answer.status();
        let bytes = axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    /// The task archived, its status left as it is.
    fn archive(&self, key: &str) {
        let version = self.task(key)["version"].clone();
        self.ws.store.collaboration_call(None, "task_update", json!({"requestId":format!("archive {key}"),"taskId":key,
            "expectedVersion":version,"patch":{"archived":true}})).unwrap();
    }

    /// R-n routed to one new card of the lead's: its task.
    async fn routed(&self, n: i64, title: &str) -> String {
        self.route("desk", n, title, "好。", vec![to_agent(title, "lead", "开发")]).await.unwrap()["routes"][0]["task"]
            .as_str().unwrap().to_owned()
    }

    /// R-n's tasks as older records have them: no change of their status on record.
    fn forget_status(&self, n: i64) {
        self.ws.store.db.write().unwrap().execute(
            "DELETE FROM collaboration_task_activity WHERE json_type(data,'$.changes.status') IS NOT NULL AND task_id IN
               (SELECT r.task_id FROM project_routes r JOIN project_requests q ON q.id=r.request_id WHERE q.project_id=?1 AND q.n=?2)",
            params![self.project, n]).unwrap();
    }

    /// Whether R-n was settled when the user wrote its follow-up #m, as Core kept it.
    fn kept_settled(&self, n: i64, m: i64) -> Option<bool> {
        self.ws.store.db.read().unwrap().query_row(
            "SELECT settled FROM project_request_replies WHERE n=?3 AND request_id=(SELECT id FROM project_requests WHERE project_id=?1 AND n=?2)",
            params![self.project, n, m], |r| r.get(0)).unwrap()
    }

    /// R-n's follow-ups as a Core before R-61 kept them: whether the request was settled then is not recorded.
    fn unrecorded(&self, n: i64) {
        self.ws.store.db.write().unwrap().execute(
            "UPDATE project_request_replies SET settled=NULL WHERE request_id=(SELECT id FROM project_requests WHERE project_id=?1 AND n=?2)",
            params![self.project, n]).unwrap();
    }

    fn archive_project(&self, archived: bool) {
        self.ws.store.update_project(&self.project, crate::projects::ProjectChange {
            name: None, key: None, default_dirs: std::collections::BTreeMap::new(), archived: Some(archived) }).unwrap();
    }

    fn reopen(&self, key: &str, status: &str) {
        let version = self.task(key)["version"].clone();
        self.ws.store.collaboration_call(None, "task_update", json!({"requestId":format!("{status} again {key}"),"taskId":key,
            "expectedVersion":version,"patch":{"status":status}})).unwrap();
    }
}

/// A Markdown body for an Ask.
fn ask_body(text: &str) -> Value {
    json!({"root":"body","elements":{"body":{"type":"BriefBody","props":{},"children":["t"]},"t":{"type":"Markdown","props":{"text":text}}}})
}

// R-1 went to two cards. While one task goes on, its report and its
// executor's result in the meantime bring nothing: the request is not the
// user's yet. Once both ended, R-1 is one item, with its project, number,
// title and newest delivered report, however many results and revisions it
// had. Reading the report clears nothing; confirming takes it out; a card's
// task that ends again brings it back.
#[tokio::test]
async fn a_settled_request_is_one_item_in_needs_you_until_the_user_confirms_it() {
    let lab = lab();
    let n = lab.say("导出 CSV 和 JSON", "m1").await;
    lab.words_reached();
    let made = lab.route("desk", n, "导出两种格式", "好。", vec![to_agent("导出 CSV", "lead", "开发"), to_agent("导出 JSON", "member", "开发")])
        .await.unwrap();
    let (csv, json_task) = (made["routes"][0]["task"].as_str().unwrap().to_owned(), made["routes"][1]["task"].as_str().unwrap().to_owned());
    lab.brief("lead", json!({"op":"put","key":"csv-report","kind":"report","title":"CSV 导出可用","markdown":"CSV 导出已合入。"})).await;
    lab.hand_in("lead", &csv, "r1", json!({"deliverables":[{"kind":"report","key":"csv-report"}]}));
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "a stage report while its tasks go on");
    lab.end(&csv, "done");
    lab.hand_in("member", &json_task, "r2", json!({"deliverables":[{"kind":"answer","text":"JSON 先不做。"}]}));
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "an executor's result while its task goes on");
    lab.end(&json_task, "done");
    lab.brief("lead", json!({"op":"put","key":"csv-report","kind":"report","title":"CSV 导出可用（修订）","markdown":"CSV 导出已合入，含表头。"})).await;
    lab.hand_in("lead", &csv, "r3", json!({"status":"done","deliverables":[{"kind":"report","key":"csv-report"}]}));

    let needs = lab.needs().await;
    let items: Vec<&Value> = needs.iter().filter(|item| item["kind"] == "request").collect();
    assert_eq!(items.len(), 1, "one item for the request, whatever its tasks and results: {needs:?}");
    let item = items[0];
    assert_eq!((item["projectId"].clone(), item["projectName"].clone(), item["n"].clone(), item["title"].clone(), item["untitled"].clone()),
        (json!(lab.project), json!("Code"), json!(n), json!("导出两种格式"), json!(false)));
    assert_eq!(item["agentId"], json!("desk"), "its front desk");
    // Since its newest delivery: its revised result, submitted as done after its last task ended.
    let shown = lab.request(n);
    assert_eq!((item["since"].clone(), item["deliveredAt"].clone()), (shown["deliveredAt"].clone(), shown["deliveredAt"].clone()));
    assert!(shown["deliveredAt"].as_str() >= shown["lines"].as_array().unwrap().last().unwrap()["at"].as_str(), "{shown}");
    let result = &item["result"];
    assert_eq!((result["kind"].clone(), result["title"].clone(), result["task"].clone(), result["key"].clone()),
        (json!("report"), json!("CSV 导出可用（修订）"), json!(csv), json!("csv-report")), "its newest report: {result}");
    assert!(item.get("sectionKey").is_none() && item.get("requestId").is_none(), "no Ask's or approval's fields: {item}");

    lab.mark_seen("csv-report").await;
    assert_eq!(lab.accepting().await, vec![n], "reading its report is no confirmation");
    lab.confirm_done(n).await;
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "confirmed");
    lab.reopen(&csv, "doing");
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "going on again");
    lab.reopen(&csv, "done");
    assert_eq!(lab.accepting().await, vec![n], "delivered again: the user's again");
}

// R-61: a follow-up Core kept takes back what was delivered before it. The
// front desk's reply to it ("I'll redo it"), a note naming none, or the
// follow-up's message delivered after all brings nothing back, and the
// user's page confirms nothing meanwhile; no Agent changes anything for
// that. A new delivery does: a card's task that ends again, or the front
// desk's direct answer (an answer route). A page that still shows the
// delivery before confirms nothing. With no card, the front desk's note is
// the request's answer, as before.
#[tokio::test]
async fn a_follow_up_takes_back_what_was_delivered_until_something_new_is() {
    let lab = lab();
    // As a request answered before this Core closed answers on its own (R-124; route_close_tests has the rule since).
    lab.ws.store.db.write().unwrap().execute("UPDATE workspace_meta SET value='9999-12-31T00:00:00Z' WHERE key=?1",
        [crate::project_requests::closing::AUTO_FROM]).unwrap();
    let n = lab.say("导出 CSV", "m1").await;
    lab.words_reached();
    let routes = vec![to_agent("导出代码", "lead", "开发")];
    let code = lab.route("desk", n, "导出", "好。", routes.clone()).await.unwrap()["routes"][0]["task"].as_str().unwrap().to_owned();
    lab.end(&code, "done");
    assert_eq!(lab.accepting().await, vec![n]);
    let first = lab.request(n)["deliveredAt"].clone();
    assert!(first.is_string() && lab.request(n)["reopenedBy"].is_null(), "{first}");
    let seen = |delivered: &Value| json!({"workspaceId":lab.workspace,"deliveredAt":delivered});
    // Another request's task, ended before R-1 is followed up (confirmed, out of the way).
    let other = lab.say("旧的导出", "m0").await;
    lab.words_reached();
    let old = lab.route("desk", other, "旧导出", "好。", vec![to_agent("旧导出代码", "lead", "开发")]).await.unwrap()["routes"][0]["task"]
        .as_str().unwrap().to_owned();
    lab.end(&old, "done");
    lab.confirm_done(other).await;

    follow_up(&lab.ws, &lab.project, n, lab.words("要按项目分十种，不要让我挑 CSS", "f1")).await.unwrap();
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "its follow-up, not sent yet");
    assert_eq!((lab.request(n)["reopenedBy"].clone(), lab.request(n)["state"].clone()), (json!(1), json!("ended")));
    lab.words_reached();
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "delivered to the front desk: the same");
    lab.ws.collaboration_call(Some("desk"), TOOL, json!({"request":format!("R-{n}"),"note":"我会重做十版。","replyTo":[1]})).await.unwrap();
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "a reply delivers nothing");
    lab.route("desk", n, "导出", "收到。", routes.clone()).await.unwrap();
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "nor does a note naming no follow-up, or a route sent again");
    // The Lead on YN-241 (13108): joined to a task that ended before, or that task archived, delivers nothing new.
    let mut joined = routes.clone();
    joined.push(join(&old.to_lowercase(), "旧导出已做过"));
    lab.route("desk", n, "导出", "并到旧卡。", joined.clone()).await.unwrap();
    assert_eq!(lab.request(n)["state"], json!("ended"));
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "a task that ended before, joined: nothing new");
    lab.archive(&old);
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "that task archived: nothing new");
    assert_eq!(lab.request(n)["deliveredAt"], first, "still the delivery before the follow-up");
    for body in [json!({"workspaceId":lab.workspace}), seen(&first)] {
        let (status, refused) = lab.confirm_with(n, body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(refused["error"].as_str().unwrap().starts_with("request_followed_up: you followed R-1 up (#1)"), "{refused}");
    }
    assert_eq!(lab.request(n)["confirmedAt"], Value::Null, "nothing confirmed");

    // Its card's task taken on again and ended: a new delivery, the user's again.
    lab.reopen(&code, "doing");
    assert_eq!(lab.accepting().await, Vec::<i64>::new());
    lab.reopen(&code, "done");
    assert_eq!(lab.accepting().await, vec![n], "delivered after the follow-up");
    let second = lab.request(n)["deliveredAt"].clone();
    assert!(second.as_str() > first.as_str() && lab.request(n)["reopenedBy"].is_null(), "{first} {second}");
    let (status, refused) = lab.confirm_with(n, seen(&first)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "a page left on the delivery before");
    assert!(refused["error"].as_str().unwrap().starts_with("request_changed: R-1 was delivered again"), "{refused}");
    assert_eq!(lab.request(n)["confirmedAt"], Value::Null);

    // Followed up again, then answered directly: an answer route is a delivery too.
    follow_up(&lab.ws, &lab.project, n, lab.words("表头要中文吗？", "f2")).await.unwrap();
    assert_eq!(lab.accepting().await, Vec::<i64>::new());
    let mut answered = joined.clone();
    answered.push(answer("一句话能答"));
    lab.route("desk", n, "导出", "表头已是中文。", answered).await.unwrap();
    assert_eq!(lab.accepting().await, vec![n], "answered directly");
    let third = lab.request(n)["deliveredAt"].clone();
    let (status, confirmed) = lab.confirm_with(n, seen(&third)).await;
    assert_eq!((status, confirmed["request"]["state"].clone()), (StatusCode::OK, json!("done")), "{confirmed}");

    // With no card (YN-136): a follow-up takes it out; a reply that names the user's newest follow-up is the answer to
    // it and brings it back, a note naming none or only an earlier follow-up does not (the Lead, 13127).
    let asked = lab.say("CSV 支持 Excel 吗？", "m2").await;
    lab.words_reached();
    let once = vec![answer("只问一句")];
    lab.route("desk", asked, "Excel 兼容", "支持，带 BOM。", once.clone()).await.unwrap();
    let needs = lab.needs().await;
    let item = needs.iter().find(|item| item["kind"] == "request" && item["n"] == asked).unwrap();
    assert_eq!(item["result"], json!({"kind":"note","text":"支持，带 BOM。"}), "answered with no card: the front desk's answer");
    assert_eq!((item["deliveredAt"].clone(), item["since"].clone()), (lab.request(asked)["deliveredAt"].clone(), lab.request(asked)["deliveredAt"].clone()));
    follow_up(&lab.ws, &lab.project, asked, lab.words("WPS 呢？", "f3")).await.unwrap();
    assert_eq!(lab.accepting().await, Vec::<i64>::new());
    lab.route("desk", asked, "Excel 兼容", "顺带一提：BOM 可关。", once.clone()).await.unwrap();
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "a note naming no follow-up answers none");
    follow_up(&lab.ws, &lab.project, asked, lab.words("LibreOffice 呢？", "f3b")).await.unwrap();
    let reply = |note: &str, to: Value| {
        lab.ws.collaboration_call(Some("desk"), TOOL, json!({"request":format!("R-{asked}"),"note":note,"replyTo":to}))
    };
    reply("WPS 也行。", json!([1])).await.unwrap();
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "only the earlier follow-up answered");
    assert_eq!(lab.request(asked)["reopenedBy"], json!(2));
    reply("LibreOffice 也行。", json!([2])).await.unwrap();
    assert_eq!(lab.accepting().await, vec![asked], "the newest answered, in a sentence");
    // Work to do instead: routed to a card with an "I'll do it", nothing is delivered until the card's task ends.
    follow_up(&lab.ws, &lab.project, asked, lab.words("Numbers 也要支持", "f4")).await.unwrap();
    let mut work = once.clone();
    work.push(to_agent("Numbers 兼容", "lead", "要做"));
    let made = lab.ws.collaboration_call(Some("desk"), TOOL, json!({"request":format!("R-{asked}"),"title":"Excel 兼容",
        "note":"我来做 Numbers 兼容。","routes":work,"replyTo":[3]})).await.unwrap();
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "an \"I'll do it\" is no delivery");
    lab.end(made["routes"][1]["task"].as_str().unwrap(), "done");
    assert_eq!(lab.accepting().await, vec![asked], "delivered by its card");
}

// Review 6b6397ca (the Lead, 13153): a page that showed no delivery yet
// sends deliveredAt null, held like a time: what was delivered since refuses
// it, and none since lets it confirm. A page from before, which sends none,
// is held by the follow-up rule alone, and a follow-up still takes it out.
#[tokio::test]
async fn a_page_that_showed_no_delivery_confirms_none_delivered_after() {
    let lab = lab();
    let n = lab.say("清理旧导出", "m1").await;
    lab.words_reached();
    let routes = vec![to_agent("清理", "lead", "开发")];
    let code = lab.route("desk", n, "清理", "好。", routes.clone()).await.unwrap()["routes"][0]["task"].as_str().unwrap().to_owned();
    lab.archive(&code);
    assert_eq!(lab.accepting().await, vec![n], "ended by archiving alone: the user's to accept");
    assert_eq!(lab.request(n)["deliveredAt"], Value::Null, "nothing delivered");
    let none = json!({"workspaceId":lab.workspace,"deliveredAt":null});
    let mut answered = routes.clone();
    answered.push(answer("一句话"));
    lab.route("desk", n, "清理", "旧导出已清。", answered).await.unwrap();
    assert!(lab.request(n)["deliveredAt"].is_string());
    let (status, refused) = lab.confirm_with(n, none.clone()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
    assert!(refused["error"].as_str().unwrap().starts_with("request_changed: R-1 was delivered again"), "{refused}");
    assert_eq!(lab.request(n)["confirmedAt"], Value::Null);
    // A page from before sends none: confirmed.
    lab.confirm_done(n).await;
    assert_eq!(lab.request(n)["state"], json!("done"));
    // Followed up after: out again, and a page from before is refused by the follow-up rule.
    follow_up(&lab.ws, &lab.project, n, lab.words("还有 tmp 目录", "f1")).await.unwrap();
    assert_eq!(lab.accepting().await, Vec::<i64>::new());
    let (status, refused) = lab.confirm_with(n, json!({"workspaceId":lab.workspace})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(refused["error"].as_str().unwrap().starts_with("request_followed_up: you followed R-1 up (#1)"), "{refused}");

    // Null it showed, and still none delivered: it confirms.
    let other = lab.say("清理缓存", "m2").await;
    lab.words_reached();
    let cache = lab.route("desk", other, "清理缓存", "好。", vec![to_agent("清缓存", "lead", "开发")]).await.unwrap()["routes"][0]["task"]
        .as_str().unwrap().to_owned();
    lab.archive(&cache);
    let (status, confirmed) = lab.confirm_with(other, none).await;
    assert_eq!((status, confirmed["request"]["state"].clone()), (StatusCode::OK, json!("done")), "{confirmed}");
}

// Review 5af882c8 (the Lead, 13205): a follow-up takes back only what was
// delivered while the request was settled. One written while its work went
// on takes nothing back: once its task ends, however it ends (archived
// alone, or done with no status change on record), the request is the
// user's to accept. One written after it settled takes it back, and neither
// archiving that long-ended task, joining an old card nor a reply brings it
// back, its task's status change on record or not. A follow-up kept before
// Core recorded which it was is read from the records of its time. A page
// that showed no delivery confirms with null only while none came since.
// Needs you and a push read agree at every step (`needs`), and a request of
// an archived Project is in neither, however its task ends meanwhile.
#[tokio::test]
async fn a_follow_up_while_the_work_goes_on_takes_nothing_back() {
    let lab = lab();
    let none = json!({"workspaceId":lab.workspace,"deliveredAt":null});
    let reply = |n: i64, m: i64| {
        lab.ws.collaboration_call(Some("desk"), TOOL, json!({"request":format!("R-{n}"),"note":"一起做。","replyTo":[m]}))
    };

    // Followed up while its task goes on, then the task archived alone: nothing delivered, the user's to accept.
    let n = lab.say("清理旧导出", "m1").await;
    lab.words_reached();
    let code = lab.routed(n, "清理").await;
    follow_up(&lab.ws, &lab.project, n, lab.words("顺便清 tmp", "f1")).await.unwrap();
    assert_eq!(lab.kept_settled(n, 1), Some(false), "written while its work went on");
    reply(n, 1).await.unwrap();
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "its work goes on");
    lab.archive(&code);
    assert_eq!(lab.accepting().await, vec![n], "settled after the follow-up: the user's to accept");
    assert_eq!((lab.request(n)["deliveredAt"].clone(), lab.request(n)["reopenedBy"].clone()), (Value::Null, Value::Null));
    // The page showed no delivery: its null is refused once something is delivered, and the newest confirms.
    lab.end(&code, "done");
    let delivered = lab.request(n)["deliveredAt"].clone();
    assert!(delivered.is_string(), "{delivered}");
    let (status, refused) = lab.confirm_with(n, none.clone()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
    assert!(refused["error"].as_str().unwrap().starts_with("request_changed: R-1 was delivered again"), "{refused}");
    let (status, confirmed) = lab.confirm_with(n, json!({"workspaceId":lab.workspace,"deliveredAt":delivered})).await;
    assert_eq!((status, confirmed["request"]["state"].clone()), (StatusCode::OK, json!("done")), "{confirmed}");
    // Followed up once settled: taken back, and a reply brings nothing back.
    follow_up(&lab.ws, &lab.project, n, lab.words("tmp 还在", "f2")).await.unwrap();
    assert_eq!(lab.kept_settled(n, 2), Some(true), "written once settled");
    reply(n, 2).await.unwrap();
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "taken back");
    assert_eq!(lab.request(n)["reopenedBy"], json!(2));

    // Followed up while its task goes on, then the task done with no status change on record: the user's to accept,
    // and a page that showed null confirms, none delivered since.
    let pdf = lab.say("导出 PDF", "m2").await;
    lab.words_reached();
    let pdf_task = lab.routed(pdf, "导出 PDF").await;
    follow_up(&lab.ws, &lab.project, pdf, lab.words("要 A4", "f3")).await.unwrap();
    lab.end(&pdf_task, "done");
    lab.forget_status(pdf);
    assert_eq!(lab.accepting().await, vec![pdf], "settled after the follow-up, however its record reads");
    assert_eq!((lab.request(pdf)["deliveredAt"].clone(), lab.request(pdf)["reopenedBy"].clone()), (Value::Null, Value::Null));
    let (status, confirmed) = lab.confirm_with(pdf, none.clone()).await;
    assert_eq!((status, confirmed["request"]["state"].clone()), (StatusCode::OK, json!("done")), "{confirmed}");

    // Delivered with no status change on record, then followed up: taken back. Archiving that long-ended task,
    // joining an old card or a reply brings nothing back.
    let xls = lab.say("导出 XLS", "m3").await;
    lab.words_reached();
    let xls_task = lab.routed(xls, "导出 XLS").await;
    lab.end(&xls_task, "done");
    lab.forget_status(xls);
    assert_eq!(lab.accepting().await, vec![xls]);
    follow_up(&lab.ws, &lab.project, xls, lab.words("要冻结首行", "f4")).await.unwrap();
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "taken back");
    lab.archive(&xls_task);
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "a long-ended task archived: nothing new");
    let joined = vec![to_agent("导出 XLS", "lead", "开发"), join(&pdf_task.to_lowercase(), "PDF 已做过")];
    lab.route("desk", xls, "导出 XLS", "并到旧卡。", joined).await.unwrap();
    assert_eq!(lab.request(xls)["state"], json!("ended"));
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "an old card joined: nothing new");
    reply(xls, 1).await.unwrap();
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "a reply: nothing new");
    let (status, refused) = lab.confirm_with(xls, none.clone()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(refused["error"].as_str().unwrap().starts_with(&format!("request_followed_up: you followed R-{xls} up (#1)")), "{refused}");

    // Follow-ups kept before Core recorded whether the request was settled: one while its task went on, the task
    // archived after, takes nothing back; one after its task ended, with no status change on record since, takes
    // it back, and that task archived after brings nothing back.
    let tsv = lab.say("导出 TSV", "m4").await;
    lab.words_reached();
    let tsv_task = lab.routed(tsv, "导出 TSV").await;
    follow_up(&lab.ws, &lab.project, tsv, lab.words("用制表符", "f5")).await.unwrap();
    lab.unrecorded(tsv);
    lab.archive(&tsv_task);
    assert_eq!(lab.kept_settled(tsv, 1), None);
    assert_eq!(lab.accepting().await, vec![tsv], "followed up before it settled");
    lab.confirm_done(tsv).await;
    let xml = lab.say("导出 XML", "m5").await;
    lab.words_reached();
    let xml_task = lab.routed(xml, "导出 XML").await;
    lab.end(&xml_task, "done");
    lab.forget_status(xml);
    follow_up(&lab.ws, &lab.project, xml, lab.words("要带 schema", "f6")).await.unwrap();
    lab.unrecorded(xml);
    lab.archive(&xml_task);
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "followed up once settled");
    assert_eq!(lab.request(xml)["reopenedBy"], json!(1));

    // A request of an archived Project: in neither Needs you nor a push read, though its task ends meanwhile.
    let ods = lab.say("导出 ODS", "m6").await;
    lab.words_reached();
    let ods_task = lab.routed(ods, "导出 ODS").await;
    lab.archive_project(true);
    lab.end(&ods_task, "done");
    assert_eq!(lab.request(ods)["state"], json!("ended"));
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "its Project archived");
    lab.archive_project(false);
    assert_eq!(lab.accepting().await, vec![ods], "its Project active again");
}

// An open Ask of the request's own task, outliving it, is the user's to
// answer first: Needs you lists that Ask, not the request. So is a lead's
// proposal made under it. Each resolved, the request is the user's to accept.
#[tokio::test]
async fn an_open_ask_of_its_own_or_a_proposal_under_it_stands_in_needs_you_instead() {
    let lab = lab();
    let n = lab.say("导出 CSV", "m1").await;
    lab.words_reached();
    let code = lab.route("desk", n, "导出", "好。", vec![to_agent("导出代码", "lead", "开发")]).await.unwrap()["routes"][0]["task"]
        .as_str().unwrap().to_owned();
    let pick = format!("{}/pick", code.to_lowercase());
    lab.brief("lead", json!({"op":"put","key":pick,"kind":"ask","title":"选一种","body":ask_body("两种做法"),
        "ask":{"question":"选哪种？","reply":{"options":[{"id":"a","label":"A"},{"id":"b","label":"B"}]}},"task":code})).await;
    lab.end(&code, "done");
    let kinds = |needs: Vec<Value>| needs.iter().map(|item| item["kind"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    assert_eq!(kinds(lab.needs().await), ["ask"], "its Ask, not the request");
    lab.brief("lead", json!({"op":"resolve","key":pick})).await;
    assert_eq!(lab.accepting().await, vec![n]);

    lab.brief("lead", json!({"op":"put","key":"r1/split","kind":"ask","title":"拆出一项新请求？","body":ask_body("顺带发现"),
        "ask":{"question":"要不要单独做？","reply":{"options":[{"id":"new","label":"新建"},{"id":"merge","label":"并入"},{"id":"later","label":"先记下"}]},
            "proposal":{"request":n,"title":"单独做","text":"单独做这一项。"}}})).await;
    assert_eq!(kinds(lab.needs().await), ["ask"], "the proposal under it, not the request");
    lab.brief("lead", json!({"op":"resolve","key":"r1/split"})).await;
    assert_eq!(lab.accepting().await, vec![n]);
}

// R-107: a report of the request's own task asking the user to check it
// stands in Needs you as an open Ask does, as a check of that request: the
// request is not the user's to accept while it waits. Resolved, it is.
#[tokio::test]
async fn an_open_check_of_its_own_stands_in_needs_you_instead() {
    let lab = lab();
    let n = lab.say("导出 CSV", "m1").await;
    lab.words_reached();
    let code = lab.route("desk", n, "导出", "好。", vec![to_agent("导出代码", "lead", "开发")]).await.unwrap()["routes"][0]["task"]
        .as_str().unwrap().to_owned();
    let rail = format!("{}/rail", code.to_lowercase());
    lab.brief("lead", json!({"op":"put","key":rail,"kind":"report","title":"导出第一版","body":ask_body("第一版已能导出"),
        "check":{},"task":code})).await;
    lab.end(&code, "done");
    let needs = lab.needs().await;
    assert_eq!(needs.iter().map(|item| (item["kind"].clone(), item["mode"].clone(), item["request"].clone())).collect::<Vec<_>>(),
        [(json!("ask"), json!("check"), json!(n))], "its check, not the request: {needs:?}");
    lab.brief("lead", json!({"op":"resolve","key":rail})).await;
    assert_eq!(lab.accepting().await, vec![n]);
}

// A request settled and confirmed before Core asked for confirmations
// (CONFIRM_FROM after its every change) is done: none of those is listed.
// Without a title yet, a request is named by its first words.
#[tokio::test]
async fn a_request_settled_before_confirmations_is_not_listed_and_an_untitled_one_is_named_by_its_words() {
    let lab = lab();
    let n = lab.say("把导出改成流式写入，避免大表内存峰值", "m1").await;
    let code = lab.route("desk", n, "流式导出", "好。", vec![to_agent("导出代码", "lead", "开发")]).await.unwrap()["routes"][0]["task"]
        .as_str().unwrap().to_owned();
    lab.end(&code, "done");
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "its words not known to have reached the front desk: the page offers to send them again");
    lab.words_reached();
    // As one routed before titles were kept.
    lab.ws.store.db.write().unwrap().execute("UPDATE project_requests SET title=NULL WHERE n=?1", [n]).unwrap();
    let needs = lab.needs().await;
    let item = needs.iter().find(|item| item["kind"] == "request").unwrap();
    assert_eq!((item["title"].clone(), item["untitled"].clone(), item["result"].clone()),
        (json!("把导出改成流式写入，避免大表内存峰值"), json!(true), Value::Null), "{item}");
    lab.ws.store.db.write().unwrap()
        .execute("UPDATE workspace_meta SET value='9999-01-01T00:00:00Z' WHERE key=?1", [crate::project_requests::progress::CONFIRM_FROM]).unwrap();
    assert_eq!((lab.accepting().await, lab.request(n)["state"].clone()), (Vec::<i64>::new(), json!("done")));
}

// An older request that waits for the user to accept it is kept on the
// Project's first page beside its own, as one going on is (YN-237): Home's
// Needs you opens it there. Confirmed, it is on its own page again.
#[tokio::test]
async fn the_first_page_keeps_an_older_request_that_waits_for_acceptance() {
    let lab = lab();
    let n = lab.say("导出 CSV", "m1").await;
    lab.words_reached();
    let code = lab.route("desk", n, "导出", "好。", vec![to_agent("导出代码", "lead", "开发")]).await.unwrap()["routes"][0]["task"]
        .as_str().unwrap().to_owned();
    lab.end(&code, "done");
    lab.say("二", "m2").await;
    lab.say("三", "m3").await;
    let kept = |lab: &Lab| -> Vec<i64> {
        let page = crate::project_requests::page_for(&lab.ws.store.db.read().unwrap(), &lab.project, None, Some(2), None).unwrap();
        page["kept"].as_array().unwrap().iter().map(|r| r["n"].as_i64().unwrap()).collect()
    };
    assert_eq!(kept(&lab), vec![n], "its task ended and its card gone, kept while it waits for the user");
    lab.confirm_done(n).await;
    assert_eq!(kept(&lab), Vec::<i64>::new(), "confirmed: on its own page again");
}

#[path = "route_receipt_tests.rs"]
mod route_receipt_tests;
