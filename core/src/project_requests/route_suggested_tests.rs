//! R-72: a delivery may suggest up to two follow-ups for the request it
//! delivers to, which the user may pick beside Confirm done: a task's result
//! (task_submit_result), or the front desk's direct answer (project_route
//! with an answer route, or the answer to the newest follow-up of a request
//! answered with no card). Home's Needs you and the request's own page show
//! the same set, the newest delivery's of the round. A new delivery replaces
//! them, a new round never shows the one before's, and a task two requests
//! went to shows each only its own. Suggestions that fail the checks refuse
//! the whole result or call; a delivery from before suggests nothing. Every
//! name and text here is synthetic.
use super::*;

impl Lab {
    /// `agent` submits a result on task `key` (its dispatch, if any, as given), with `extra`.
    fn suggest(&self, agent: &str, key: &str, id: &str, extra: Value) -> Result<Value> {
        let task = self.task(key);
        let mut input = json!({"requestId":id,"taskId":key,"expectedVersion":task["version"],"summary":"交付","status":"review"});
        if let Some(dispatch) = task["dispatch"]["id"].as_str() {
            input["dispatchId"] = json!(dispatch);
        }
        for (field, value) in extra.as_object().unwrap() {
            input[field] = value.clone();
        }
        self.ws.store.collaboration_call(Some(agent), "task_submit_result", input)
    }

    /// Needs you's item for request R-n, as the user's Home reads it, or None while it is not there.
    async fn needs_item(&self, n: i64) -> Option<Value> {
        let app = crate::project_brief::router().with_state(self.ws.clone());
        let answer = app.oneshot(HttpRequest::builder().uri("/api/home/needs").body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(answer.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap();
        let needs: Value = serde_json::from_slice(&bytes).unwrap();
        needs["needsYou"].as_array().unwrap().iter().find(|item| item["kind"] == "request" && item["n"] == n).cloned()
    }

    /// R-n's suggestions as its page reads them and as Needs you lists them, which must be the same while it is there.
    async fn suggested(&self, n: i64) -> Value {
        let page = self.request(n)["suggestedFollowUps"].clone();
        if let Some(item) = self.needs_item(n).await {
            assert_eq!(item["suggestedFollowUps"], page, "Needs you and its page show one set");
        }
        page
    }

    /// Every message so far reached its Agent, as a running one's receipt says.
    fn all_reached(&self) {
        self.ws.store.db.write().unwrap().execute("UPDATE agent_receipts SET data=json_set(data,'$.status','accepted')", []).unwrap();
    }

    /// project_route by the front desk with `input` over the request.
    async fn desk_call(&self, n: i64, input: Value) -> Result<Value> {
        let mut call = json!({"request":format!("R-{n}")});
        for (field, value) in input.as_object().unwrap() {
            call[field] = value.clone();
        }
        self.ws.collaboration_call(Some("desk"), TOOL, call).await
    }

    /// The user follows R-n up with `text`.
    async fn follow(&self, n: i64, text: &str, id: &str) {
        follow_up(&self.ws, &self.project, n, self.words(text, id)).await.unwrap();
        self.all_reached();
    }

    fn notes(&self, n: i64) -> usize {
        self.request(n)["notes"].as_array().unwrap().len()
    }

    fn again(&self, key: &str, status: &str) {
        let version = self.task(key)["version"].clone();
        self.ws.store.collaboration_call(None, "task_update", json!({"requestId":format!("{status} again {key} {version}"),"taskId":key,
            "expectedVersion":version,"patch":{"status":status}})).unwrap();
    }

    /// How many results the task `key` has had.
    fn result_count(&self, key: &str) -> i64 {
        let db = self.ws.store.db.read().unwrap();
        let (task, _) = crate::collaboration_store::task_key(&db, key).unwrap();
        db.query_row("SELECT COUNT(*) FROM collaboration_task_activity WHERE task_id=?1 AND json_extract(data,'$.kind')='result'",
            [task], |r| r.get(0)).unwrap()
    }
}

/// R-n routed to one new card of the lead's: its task.
async fn one_card(lab: &Lab, n: i64, title: &str) -> String {
    lab.route("desk", n, title, "好。", vec![to_agent(title, "lead", "开发")]).await.unwrap()["routes"][0]["task"]
        .as_str().unwrap().to_owned()
}

/// The front desk's call on R-n is refused, saying `says`, with nothing routed or noted.
async fn refuses(lab: &Lab, n: i64, input: Value, says: &str) {
    let before = (lab.notes(n), lab.request(n)["routes"].clone());
    let refused = lab.desk_call(n, input.clone()).await.unwrap_err().to_string();
    assert!(refused.contains(says), "{input}: {refused}");
    assert_eq!((lab.notes(n), lab.request(n)["routes"].clone()), before, "{input}: nothing routed or noted");
}

// The executor hands in its result with two suggestions, the request named
// for it since only one went to its card; its lead sets the task done. The
// request waits for the user, and Needs you and its page show the same two,
// with the result they came with. A result before suggested nothing, and
// none is guessed for it; [] suggests nothing either.
#[tokio::test]
async fn a_delivery_s_suggestions_are_one_set_in_needs_you_and_on_its_page() {
    let lab = lab();
    let n = lab.say("断网后自动恢复同步", "m1").await;
    lab.all_reached();
    let task = one_card(&lab, n, "断网恢复").await;
    lab.suggest("lead", &task, "old", json!({})).unwrap();
    lab.again(&task, "done");
    assert!(lab.needs_item(n).await.is_some(), "waiting for the user");
    assert_eq!(lab.suggested(n).await, Value::Null, "a result with none suggests none");

    lab.again(&task, "doing");
    lab.suggest("lead", &task, "empty", json!({"suggestedFollowUps":{"items":[]}})).unwrap();
    assert!(lab.task(&task)["result"].get("suggestedFollowUps").is_none(), "[]: nothing kept");
    let handed = lab.suggest("lead", &task, "r1", json!({"suggestedFollowUps":{"items":["  补一次断网恢复测试 ","手机上也试一次"]}})).unwrap();
    assert!(lab.needs_item(n).await.is_none(), "not the user's while its task goes on");
    assert_eq!(lab.request(n)["suggestedFollowUps"], Value::Null, "nothing delivered while its task goes on: none yet");
    lab.again(&task, "done");
    let item = lab.needs_item(n).await.expect("the user's again");
    assert_eq!(item["suggestedFollowUps"], json!({"task":task,"resultId":handed["task"]["result"]["id"],"note":null,
        "reportedAt":handed["task"]["result"]["reportedAt"],"items":["补一次断网恢复测试","手机上也试一次"]}));
    assert_eq!(lab.suggested(n).await, item["suggestedFollowUps"]);
    assert_eq!(handed["task"]["result"]["suggestedFollowUps"], json!({"request":n,"requestId":lab.request(n)["id"],
        "items":["补一次断网恢复测试","手机上也试一次"]}), "kept on its result, named for its request");
}

// Too many, empty, more than a line, too long, the same twice, a field it
// does not take, or not the shape it is: refused whole, with what is wrong,
// and nothing is written. A request that did not go to the task's card is
// refused, and so is a task no request went to.
#[tokio::test]
async fn suggestions_that_fail_the_checks_refuse_the_whole_result() {
    let lab = lab();
    let n = lab.say("导出 CSV", "m1").await;
    let task = one_card(&lab, n, "导出").await;
    let other = lab.say("另一件事", "m2").await;
    let before = lab.task(&task)["version"].clone();
    let long = "长".repeat(121);
    for (i, (suggested, says)) in [
        (json!({"items":["一","二","三"]}), "3 follow-ups; at most 2"),
        (json!({"items":[" "]}), "items[0] is empty"),
        (json!({"items":["一\n二"]}), "items[0] is one line"),
        (json!({"items":[long]}), "items[0] is 121 characters; at most 120"),
        (json!({"items":["再测一次","再测一次"]}), "items[1] repeats"),
        (json!({"items":["再测一次"],"note":"x"}), "not note"),
        (json!(["再测一次"]), "suggestedFollowUps is {\"items\""),
        (json!({"request":"R-1"}), "items is a list"),
        (json!({"items":[3]}), "items[0] is text"),
        (json!({"items":["再测一次"],"request":format!("R-{other}")}), &format!("R-{other} did not go to")),
        (json!({"items":["再测一次"],"request":"第一个"}), "a request's number"),
    ]
    .into_iter()
    .enumerate()
    {
        let refused = lab.suggest("lead", &task, &format!("bad {i}"), json!({"suggestedFollowUps":suggested})).unwrap_err().to_string();
        assert!(refused.starts_with("suggested_follow_ups_invalid") && refused.contains(says), "{suggested}: {refused}");
    }
    assert_eq!((lab.task(&task)["version"].clone(), lab.result_count(&task)), (before, 0), "nothing written");
    lab.suggest("lead", &task, "named", json!({"suggestedFollowUps":{"items":["再测一次"],"request":n}})).unwrap();
    lab.suggest("lead", &task, "named again", json!({"suggestedFollowUps":{"items":["再测一次"],"request":format!("r-{n}")}})).unwrap();

    let loose = lab.ws.store.collaboration_call(Some("lead"), "task_create", json!({"requestId":"t","title":"零散","projectId":lab.project}))
        .unwrap()["task"]["id"].as_str().unwrap().to_owned();
    let refused = lab.suggest("lead", &loose, "loose", json!({"suggestedFollowUps":{"items":["再测一次"]}})).unwrap_err().to_string();
    assert!(refused.contains("no request went to") && refused.contains("leave suggestedFollowUps out"), "{refused}");
    lab.suggest("lead", &loose, "loose none", json!({"suggestedFollowUps":{"items":[]}})).unwrap();
}

// A new result replaces the suggestions, with its own or none. Once the user
// follows the request up, the round before's are gone: the task set done
// again without a new result brings the request back with none, and only a
// result after the follow-up brings suggestions back.
#[tokio::test]
async fn a_new_delivery_or_round_never_shows_the_one_before_s() {
    let lab = lab();
    let n = lab.say("导出 Markdown", "m1").await;
    lab.all_reached();
    let task = one_card(&lab, n, "导出").await;
    lab.suggest("lead", &task, "r1", json!({"suggestedFollowUps":{"items":["表格也导出"]}})).unwrap();
    lab.again(&task, "done");
    assert_eq!(lab.suggested(n).await["items"], json!(["表格也导出"]));
    lab.suggest("lead", &task, "r2", json!({"status":"done"})).unwrap();
    assert!(lab.needs_item(n).await.is_some());
    assert_eq!(lab.suggested(n).await, Value::Null, "a new result with none: none, whatever the one before suggested");
    lab.suggest("lead", &task, "r3", json!({"status":"done","suggestedFollowUps":{"items":["代码块保留语言"]}})).unwrap();
    assert_eq!(lab.suggested(n).await["items"], json!(["代码块保留语言"]));

    follow_up(&lab.ws, &lab.project, n, lab.words("代码块保留语言", "f1")).await.unwrap();
    lab.all_reached();
    assert!(lab.needs_item(n).await.is_none(), "followed up: not the user's to accept");
    assert_eq!(lab.suggested(n).await, Value::Null, "the round before's");
    lab.again(&task, "doing");
    lab.again(&task, "done");
    assert!(lab.needs_item(n).await.is_some(), "delivered again");
    assert_eq!(lab.suggested(n).await, Value::Null, "the same result: still the round before's");
    lab.again(&task, "doing");
    lab.suggest("lead", &task, "r4", json!({"suggestedFollowUps":{"items":["加一个示例文件"]}})).unwrap();
    lab.again(&task, "done");
    assert_eq!(lab.suggested(n).await["items"], json!(["加一个示例文件"]), "this round's");
}

// Two requests went to one task. A result must name which one its
// suggestions are for; each request then shows only its own, in Needs you
// and on its page.
#[tokio::test]
async fn a_task_two_requests_went_to_shows_each_only_its_own() {
    let lab = lab();
    let first = lab.say("导出要 CSV", "m1").await;
    let task = one_card(&lab, first, "导出功能").await;
    let second = lab.say("还要 JSON", "m2").await;
    lab.route("desk", second, "导出 JSON", "并进导出。", vec![join(&task.to_lowercase(), "同一件事")]).await.unwrap();
    lab.all_reached();
    let refused = lab.suggest("lead", &task, "unnamed", json!({"suggestedFollowUps":{"items":["JSON 加缩进"]}})).unwrap_err().to_string();
    assert!(refused.contains(&format!("went to R-{first}, R-{second}; name which one")), "{refused}");
    lab.suggest("lead", &task, "r1", json!({"status":"done","suggestedFollowUps":{"items":["JSON 加缩进"],"request":format!("R-{second}")}}))
        .unwrap();
    lab.again(&task, "done");
    assert!(lab.needs_item(first).await.is_some() && lab.needs_item(second).await.is_some(), "both wait for the user");
    assert_eq!(lab.suggested(first).await, Value::Null, "never the other request's");
    assert_eq!(lab.suggested(second).await["items"], json!(["JSON 加缩进"]));
}

// task_submit_result says what suggestedFollowUps is within what a harness
// keeps of a tool's description, and its parameter carries the limit.
#[test]
fn task_submit_result_says_what_suggested_follow_ups_are() {
    let tools = crate::collaboration_store::tool_definitions();
    let tool = tools.iter().find(|tool| tool["name"] == "task_submit_result").unwrap();
    let description = tool["description"].as_str().unwrap();
    assert!(description.encode_utf16().count() <= crate::results::max_description_length(), "{}", description.encode_utf16().count());
    assert!(description.contains("suggestedFollowUps offers the user up to 2 follow-ups"));
    let schema = &tool["inputSchema"]["properties"]["suggestedFollowUps"];
    assert_eq!(schema["properties"]["items"]["maxItems"], 2);
    assert_eq!(schema["properties"]["items"]["items"]["maxLength"], 120);
    assert!(schema["description"].as_str().unwrap().contains("nothing is sent for them"));
}

// The front desk answers with no card, its answer suggesting two follow-ups:
// the request waits for the user, and Needs you and its page show the two,
// the answer's note named. Sent again as it was, nothing changes; with other
// suggestions, it is refused, a recorded answer never changing. The user
// follows it up: none until something new is delivered. An answer to that
// follow-up suggesting none shows none, never the round before's; the next
// round's answer shows only its own.
#[tokio::test]
async fn a_direct_answer_s_suggestions_are_one_set_and_each_round_shows_only_its_own() {
    let lab = lab();
    let n = lab.say("导出在哪里设置？", "m1").await;
    lab.all_reached();
    let first = json!({"title":"导出设置","note":"在设置 → 导出里。","routes":[answer("一句话能答")],
        "suggestedFollowUps":{"items":["默认改成 CSV","每个项目分开记"]}});
    lab.desk_call(n, first.clone()).await.unwrap();
    assert_eq!(lab.request(n)["state"], "answered");
    assert!(lab.needs_item(n).await.is_some(), "waiting for the user");
    let shown = lab.suggested(n).await;
    assert_eq!(shown["items"], json!(["默认改成 CSV","每个项目分开记"]));
    assert_eq!((shown["task"].clone(), shown["resultId"].clone(), shown["note"].clone()), (Value::Null, Value::Null, json!(1)));

    lab.desk_call(n, first.clone()).await.unwrap();
    let mut changed = first.clone();
    changed["suggestedFollowUps"]["items"] = json!(["默认改成 Markdown"]);
    let refused = lab.desk_call(n, changed).await.unwrap_err().to_string();
    assert!(refused.starts_with("suggested_follow_ups_invalid") && refused.contains("a recorded answer never changes"), "{refused}");
    let mut left_out = first.clone();
    left_out.as_object_mut().unwrap().remove("suggestedFollowUps");
    lab.desk_call(n, left_out).await.unwrap();
    assert_eq!((lab.notes(n), lab.suggested(n).await), (1, shown), "sent again: the same answer, the same two");

    lab.follow(n, "能默认 CSV 吗？", "f1").await;
    assert!(lab.needs_item(n).await.is_none(), "followed up: not the user's to accept");
    assert_eq!(lab.suggested(n).await, Value::Null);
    lab.desk_call(n, json!({"note":"可以，设置里选 CSV 即可。","replyTo":[1]})).await.unwrap();
    assert!(lab.needs_item(n).await.is_some(), "this round's answer");
    assert_eq!(lab.suggested(n).await, Value::Null, "it suggests none; never the round before's");

    lab.follow(n, "快捷键呢？", "f2").await;
    let reply = json!({"note":"还没有快捷键。","replyTo":[2],"suggestedFollowUps":{"items":["加一个导出快捷键"]}});
    lab.desk_call(n, reply.clone()).await.unwrap();
    let shown = lab.suggested(n).await;
    assert_eq!((shown["items"].clone(), shown["note"].clone()), (json!(["加一个导出快捷键"]), json!(3)));
    lab.desk_call(n, reply.clone()).await.unwrap();
    let mut changed = reply.clone();
    changed["suggestedFollowUps"]["items"] = json!(["加一个导出按钮"]);
    let refused = lab.desk_call(n, changed).await.unwrap_err().to_string();
    assert!(refused.contains("a recorded answer never changes"), "{refused}");
    assert_eq!((lab.notes(n), lab.suggested(n).await), (3, shown), "the same answer, kept as it was");
}

#[tokio::test]
async fn a_new_answer_route_reusing_an_older_reply_shows_its_own_suggestions() {
    let lab = lab();
    let n = lab.say("Where are exports?", "m1").await;
    lab.all_reached();
    let initial = answer("Answer the initial request");
    let suggestions = json!({"items":["Try CSV"]});
    lab.desk_call(n, json!({"title":"Exports","note":"Open Settings.","routes":[initial],"suggestedFollowUps":suggestions})).await.unwrap();
    lab.follow(n, "Which format?", "f1").await;
    lab.desk_call(n, json!({"note":"Use CSV.","replyTo":[1],"suggestedFollowUps":suggestions})).await.unwrap();
    lab.desk_call(n, json!({"note":"JSON is also supported.","replyTo":[1],"suggestedFollowUps":{"items":["Try JSON"]}})).await.unwrap();

    let delivery = json!({"title":"Exports","note":"Use CSV.","replyTo":[1],
        "routes":[initial,answer("Deliver the format recommendation")],"suggestedFollowUps":suggestions});
    lab.desk_call(n, delivery.clone()).await.unwrap();
    let shown = lab.suggested(n).await;
    assert_eq!(shown["items"], json!(["Try CSV"]));
    let count = lab.notes(n);
    assert_eq!(shown["note"], json!(count), "the new delivery points to its own note");
    lab.desk_call(n, delivery).await.unwrap();
    assert_eq!((lab.notes(n), lab.suggested(n).await), (count, shown), "a retry reuses the recorded delivery");
}

// Suggestions go with a call only where it delivers: an answer route, or the
// answer to the newest follow-up of a request answered with no card. With
// card routes alone, for another request, as a split, before any answer, for
// an earlier follow-up, or for a request with cards, the call is refused
// with why, and nothing is routed or noted.
#[tokio::test]
async fn suggestions_go_with_an_answer_only_where_it_delivers() {
    let lab = lab();
    let n = lab.say("CSV 导出", "m1").await;
    let other = lab.say("另一件事", "m2").await;
    lab.all_reached();
    refuses(&lab, n, json!({"title":"导出","note":"交给开发。","routes":[to_agent("导出","lead","开发")],"suggestedFollowUps":{"items":["再加 JSON"]}}),
        "suggested_follow_ups_invalid: these routes deliver nothing now").await;
    refuses(&lab, n, json!({"title":"导出","note":"可以。","routes":[answer("一句话")],
        "suggestedFollowUps":{"items":["再加 JSON"],"request":format!("R-{other}")}}), "an answer's are for its own request").await;
    refuses(&lab, n, json!({"title":"导出","note":"可以。","routes":[answer("一句话")],"suggestedFollowUps":{"items":["一","二","三"]}}),
        "3 follow-ups; at most 2").await;
    lab.follow(n, "什么时候好？", "f1").await;
    refuses(&lab, n, json!({"note":"还在排。","replyTo":[1],"suggestedFollowUps":{"items":["再加 JSON"]}}), "has no answer route yet").await;
    lab.desk_call(n, json!({"title":"导出","note":"已经可以用了。","routes":[answer("一句话")]})).await.unwrap();
    lab.follow(n, "JSON 呢？", "f2").await;
    lab.follow(n, "Markdown 呢？", "f3").await;
    refuses(&lab, n, json!({"note":"JSON 可以。","replyTo":[2],"suggestedFollowUps":{"items":["JSON 加缩进"]}}),
        "only an answer naming the newest follow-up, #3").await;
    refuses(&lab, n, json!({"note":"拆开做。","splitFollowUp":3,"suggestedFollowUps":{"items":["JSON 加缩进"]}}),
        "splitFollowUp goes with request and note alone, not suggestedFollowUps").await;
    lab.desk_call(n, json!({"note":"都可以。","replyTo":[2,3],"suggestedFollowUps":{"items":["JSON 加缩进"]}})).await.unwrap();
    assert_eq!(lab.suggested(n).await["items"], json!(["JSON 加缩进"]));

    let carded = lab.say("另做一个导入", "m3").await;
    lab.all_reached();
    one_card(&lab, carded, "导入").await;
    lab.follow(carded, "进度？", "f4").await;
    let refused = lab.desk_call(carded, json!({"note":"在做。","replyTo":[1],"suggestedFollowUps":{"items":["先导入 CSV"]}}))
        .await.unwrap_err().to_string();
    assert!(refused.contains(&format!("R-{carded} has cards, whose tasks deliver with their results")), "{refused}");
}

// A request with a card answered by the front desk too: the answer is its
// newest delivery, and shows its own suggestions (here none), never the
// card's result's from before it.
#[tokio::test]
async fn an_answer_after_a_card_s_result_shows_its_own() {
    let lab = lab();
    let n = lab.say("导出 CSV", "m1").await;
    lab.all_reached();
    let task = one_card(&lab, n, "导出").await;
    lab.suggest("lead", &task, "r1", json!({"status":"done","suggestedFollowUps":{"items":["表格也导出"]}})).unwrap();
    assert_eq!(lab.suggested(n).await["items"], json!(["表格也导出"]));
    lab.route("desk", n, "导出", "已经可以用了。", vec![to_agent("导出", "lead", "开发"), answer("补一句")]).await.unwrap();
    assert!(lab.needs_item(n).await.is_some(), "still the user's to accept");
    assert_eq!(lab.suggested(n).await, Value::Null, "the answer's own: none");
}

// project_route describes the field where a harness keeps it, with its limit.
#[test]
fn project_route_takes_suggested_follow_ups_with_an_answer() {
    let tool = crate::project_requests::routes::tool_definition();
    assert!(tool["description"].as_str().unwrap().encode_utf16().count() <= crate::results::max_description_length());
    let schema = &tool["inputSchema"]["properties"]["suggestedFollowUps"];
    assert_eq!(schema["properties"]["items"]["maxItems"], 2);
    assert_eq!(schema["properties"]["items"]["items"]["maxLength"], 120);
    let says = schema["description"].as_str().unwrap();
    assert!(says.contains("Only with an answer route") && says.contains("nothing is sent for them"), "{says}");
}
