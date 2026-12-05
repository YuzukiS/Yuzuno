//! YN-241 (R-56 follow-up #1): a request that waits for the user to accept
//! it is in Home's Needs you, across Projects, once however many tasks,
//! results and reports it has: settled and not confirmed since its newest
//! change, by the rule its Project's page applies. A stage report or a task
//! still going on brings none; reading a report clears none; confirming it,
//! or a follow-up still waiting for the front desk, takes it out; anything
//! new after a confirmation brings it back. An open Ask of its own, or a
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
        let app = crate::project_requests::router().with_state(self.ws.clone());
        let request = HttpRequest::builder().method("POST").uri(format!("/api/projects/{}/requests/{n}/confirm", self.project))
            .header("content-type", "application/json").body(Body::from(json!({"workspaceId":self.workspace}).to_string())).unwrap();
        assert_eq!(app.oneshot(request).await.unwrap().status(), StatusCode::OK);
    }

    /// Every message so far reached its Agent, as a running one's receipt
    /// says: the lab's Agents run nothing, so their messages stay sending.
    fn words_reached(&self) {
        self.ws.store.db.write().unwrap().execute("UPDATE agent_receipts SET data=json_set(data,'$.status','accepted')", []).unwrap();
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
    assert_eq!(item["since"], lab.request(n)["lines"].as_array().unwrap().last().unwrap()["at"], "since its last task ended");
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

// While the user's follow-up waits for the front desk the request is not
// theirs to accept; the front desk's answer naming it (or a note after it
// naming none) brings it back, the same item. A request the front desk
// answered with no card waits with that answer as its line.
#[tokio::test]
async fn a_follow_up_waiting_for_the_front_desk_takes_it_out_and_an_answer_brings_it_back() {
    let lab = lab();
    let n = lab.say("导出 CSV", "m1").await;
    lab.words_reached();
    let routes = vec![to_agent("导出代码", "lead", "开发")];
    let code = lab.route("desk", n, "导出", "好。", routes.clone()).await.unwrap()["routes"][0]["task"].as_str().unwrap().to_owned();
    lab.end(&code, "done");
    assert_eq!(lab.accepting().await, vec![n]);
    follow_up(&lab.ws, &lab.project, n, lab.words("表头要中文吗？", "f1")).await.unwrap();
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "its follow-up waits for the front desk");
    lab.ws.collaboration_call(Some("desk"), TOOL, json!({"request":format!("R-{n}"),"note":"表头已是中文。","replyTo":[1]})).await.unwrap();
    assert_eq!(lab.accepting().await, vec![n], "answered");
    follow_up(&lab.ws, &lab.project, n, lab.words("好的", "f2")).await.unwrap();
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "not sent yet");
    lab.words_reached();
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "delivered, it waits for the front desk all the same");
    lab.route("desk", n, "导出", "收到。", routes).await.unwrap();
    assert_eq!(lab.accepting().await, vec![n], "a note after it naming none answers it, as the page reads it");

    let asked = lab.say("CSV 支持 Excel 吗？", "m2").await;
    lab.words_reached();
    lab.route("desk", asked, "Excel 兼容", "支持，带 BOM。", vec![answer("只问一句")]).await.unwrap();
    let needs = lab.needs().await;
    let item = needs.iter().find(|item| item["kind"] == "request" && item["n"] == asked).unwrap();
    assert_eq!(item["result"], json!({"kind":"note","text":"支持，带 BOM。"}), "answered with no card: the front desk's answer");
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
