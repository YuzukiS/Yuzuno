//! R-86: who hands a request to the user, and what a task write says of it.
//! ① A review result nobody reviews first (its holder's own, on a card with
//! no dispatch, or an executor's the user dispatched) delivers its card:
//! once every card delivered, the request is the user's to confirm, and
//! Confirm done sets such tasks done. A lead's (or the front desk's) review
//! of a member's result still comes first. ② task_update and
//! task_submit_result say, per request routed to the card, whether the write
//! delivered something new, whether it is the user's to confirm, and else
//! what it waits on and who acts next; whom the write mailed is said apart.
//! ③ A note declared an answer only gives back the delivery its follow-ups
//! took, unless another follow-up still waits for work; setting a task done
//! again delivers nothing new. Every name and text here is synthetic.
use super::*;

impl Lab {
    /// A task write by `agent` (None: the user), its whole answer.
    fn write(&self, agent: Option<&str>, operation: &str, input: Value) -> Value {
        self.ws.store.collaboration_call(agent, operation, input).unwrap()
    }

    /// `agent` submits a result on `key` with `status` (route_accept_tests `hand_in` returns nothing), and its whole answer.
    fn turn_in(&self, agent: &str, key: &str, id: &str, status: &str) -> Value {
        let task = self.task(key);
        let mut input = json!({"requestId":id,"taskId":key,"expectedVersion":task["version"],"summary":"交付","status":status});
        if let Some(dispatch) = task["dispatch"]["id"].as_str().filter(|_| task["dispatch"]["active"] == true) {
            input["dispatchId"] = json!(dispatch);
        }
        self.write(Some(agent), "task_submit_result", input)
    }

    /// `agent` (None: the user) sets `key` to `status` with request `id`, and the whole answer.
    fn set(&self, agent: Option<&str>, key: &str, id: &str, status: &str) -> Value {
        let version = self.task(key)["version"].clone();
        self.write(agent, "task_update", json!({"requestId":id,"taskId":key,"expectedVersion":version,"patch":{"status":status}}))
    }

    /// R-n's entry in a write's receipt.
    fn said(answer: &Value, n: i64) -> Value {
        answer["requests"].as_array().unwrap_or_else(|| panic!("no requests in {answer}")).iter().find(|r| r["n"] == n).cloned()
            .unwrap_or_else(|| panic!("no R-{n} in {answer}"))
    }

    async fn reply(&self, n: i64, note: &str, to: Value, answer_only: bool) -> Result<Value> {
        let mut input = json!({"request":format!("R-{n}"),"note":note,"replyTo":to});
        if answer_only {
            input["answerOnly"] = json!(true);
        }
        self.ws.collaboration_call(Some("desk"), TOOL, input).await
    }
}

// The front desk routes R-1 to itself (TT-8's case): no dispatch. Its review
// result delivers the card, so R-1 is the user's to confirm at once, and the
// receipt says so; nobody was mailed, said apart. Setting it done before the
// user confirms delivers nothing new: a page that showed the review still
// confirms. Confirm done sets the task done; setting it done again later
// leaves R-1 confirmed, whatever the requestId.
#[tokio::test]
async fn a_self_claimed_review_is_the_users_to_confirm_and_confirming_completes_it() {
    let lab = lab();
    let n = lab.say("清理磁盘", "m1").await;
    lab.words_reached();
    let key = lab.route("desk", n, "磁盘清理", "我自己来。", vec![to_agent("磁盘清理", "desk", "自接")]).await.unwrap()["routes"][0]["task"]
        .as_str().unwrap().to_owned();
    let doing = lab.turn_in("desk", &key, "r0", "doing");
    assert_eq!(Lab::said(&doing, n)["acceptable"], json!(false), "a result of work going on: {doing}");
    assert_eq!(lab.accepting().await, Vec::<i64>::new());

    let review = lab.turn_in("desk", &key, "r1", "review");
    let said = Lab::said(&review, n);
    eprintln!("R-86 receipt example (self-claimed review): {}", serde_json::to_string_pretty(&crate::mcp_views::answer(
        "task_submit_result", review.clone(), None)).unwrap());
    assert_eq!((said["delivered"].clone(), said["acceptable"].clone(), said["next"].clone()), (json!(true), json!(true), json!({"kind":"user"})),
        "{said}");
    assert!(said["text"].as_str().unwrap().starts_with("R-1: this write delivered something new; it waits for the user's Confirm done"), "{said}");
    assert_eq!((review["notified"]["state"].clone(), review["notified"]["reason"].clone()), (json!("not_requested"), json!("unbound_result")));
    assert!(review["notified"]["text"].as_str().unwrap().starts_with("Mailed no one"), "{review}");
    let view = crate::mcp_views::answer("task_submit_result", review.clone(), None);
    assert_eq!((view["requests"].clone(), view["notified"].clone()), (review["requests"].clone(), review["notified"].clone()),
        "the MCP receipt keeps both");
    assert_eq!(lab.accepting().await, vec![n], "delivered by its review");
    let shown = lab.request(n);
    assert_eq!((shown["state"].clone(), shown["cards"][0]["task"]["awaitsAcceptance"].clone()), (json!("ended"), json!(true)));
    let seen = shown["deliveredAt"].clone();
    assert_eq!(seen, lab.task(&key)["result"]["reportedAt"], "its result's time");

    // Its holder sets it done before the user confirms: the same delivery.
    let done = lab.set(Some("desk"), &key, "d1", "done");
    let said = Lab::said(&done, n);
    assert_eq!((said["delivered"].clone(), said["acceptable"].clone()), (json!(false), json!(true)), "{said}");
    assert_eq!(done["notified"]["state"], json!("none"));
    assert_eq!(lab.request(n)["deliveredAt"], seen, "accepting its own review delivers nothing new");
    let (status, confirmed) = lab.confirm_with(n, json!({"workspaceId":lab.workspace,"deliveredAt":seen})).await;
    assert_eq!((status, confirmed["request"]["state"].clone()), (StatusCode::OK, json!("done")), "{confirmed}");
    assert_eq!(confirmed["completed"], json!([]), "already done: nothing to complete");

    // Setting it done again, with a new requestId or the same, is no delivery: R-1 stays confirmed.
    let version = lab.task(&key)["version"].clone();
    let input = json!({"requestId":"d2","taskId":key,"expectedVersion":version,"patch":{"status":"done"}});
    let again = lab.write(Some("desk"), "task_update", input.clone());
    let said = Lab::said(&again, n);
    assert_eq!((said["confirmed"].clone(), said["delivered"].clone(), said["acceptable"].clone()), (json!(true), json!(false), json!(false)));
    assert!(said["text"].as_str().unwrap().contains("stays confirmed"), "{said}");
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "done again is not delivered again");
    assert_eq!(lab.write(Some("desk"), "task_update", input), again, "a retry answers the same");
    assert_eq!(lab.request(n)["state"], json!("done"));

    // A second request on another self-claimed card: Confirm done sets its task done, by the user, once.
    let m = lab.say("清理缓存", "m2").await;
    lab.words_reached();
    let other = lab.route("desk", m, "缓存清理", "我来。", vec![to_agent("缓存清理", "desk", "自接")]).await.unwrap()["routes"][0]["task"]
        .as_str().unwrap().to_owned();
    lab.turn_in("desk", &other, "r2", "review");
    let delivered = lab.request(m)["deliveredAt"].clone();
    let (status, confirmed) = lab.confirm_with(m, json!({"workspaceId":lab.workspace,"deliveredAt":delivered})).await;
    assert_eq!(status, StatusCode::OK, "{confirmed}");
    assert_eq!(confirmed["completed"], json!([other]));
    let task = lab.task(&other);
    assert_eq!((task["status"].clone(), task["updatedBy"]["kind"].clone()), (json!("done"), json!("user")));
    let shown = lab.request(m);
    assert_eq!((shown["state"].clone(), shown["deliveredAt"].clone()), (json!("done"), delivered), "the same delivery, confirmed");
    assert_eq!(lab.accepting().await, Vec::<i64>::new());
    let accepted: i64 = lab.count(&format!(
        "SELECT COUNT(*) FROM collaboration_task_activity WHERE json_extract(data,'$.source.via')='requestConfirm' AND json_extract(data,'$.accepts.resultId')='{}'",
        task["result"]["id"].as_str().unwrap()));
    assert_eq!(accepted, 1, "recorded as the user's acceptance of that result");
    let (status, again) = lab.confirm_with(m, json!({"workspaceId":lab.workspace})).await;
    assert_eq!((status, again["completed"].clone()), (StatusCode::OK, json!([])), "confirmed again: nothing more {again}");
}

// The front desk routes R-1 to Member: the route dispatches it, so Member's
// review goes to the front desk first and R-1 waits; the receipt names who
// reviews. Once the front desk sets it done, R-1 is the user's. The user
// dispatching a card's task themselves leaves no one between: the result is
// the user's to confirm, and confirming completes it.
#[tokio::test]
async fn a_dispatched_members_review_goes_to_its_dispatcher_and_a_user_dispatch_to_the_user() {
    let lab = lab();
    let n = lab.say("加导出按钮", "m1").await;
    lab.words_reached();
    let key = lab.route("desk", n, "导出按钮", "交给 Member。", vec![to_agent("导出按钮", "member", "开发")]).await.unwrap()["routes"][0]["task"]
        .as_str().unwrap().to_owned();
    let review = lab.turn_in("member", &key, "r1", "review");
    let said = Lab::said(&review, n);
    eprintln!("R-86 receipt example (sent to the dispatcher for review): {}", serde_json::to_string_pretty(&crate::mcp_views::answer(
        "task_submit_result", review.clone(), None)).unwrap());
    assert_eq!((said["delivered"].clone(), said["acceptable"].clone()), (json!(false), json!(false)), "{said}");
    assert_eq!(said["waitingOn"], json!([{"kind":"card","task":key,"status":"review","agent":{"agentId":"desk","name":"Desk"},"review":true}]));
    assert_eq!(said["next"], json!({"kind":"agent","agentId":"desk","name":"Desk"}));
    assert!(said["text"].as_str().unwrap().contains("waits for Desk's review"), "{said}");
    assert_eq!((review["notified"]["state"].clone(), review["notified"]["recipient"]["name"].clone()), (json!("pending"), json!("Desk")));
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "the front desk reviews it first");
    let (status, refused) = lab.confirm_with(n, json!({"workspaceId":lab.workspace})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(refused["error"].as_str().unwrap().starts_with("request_not_ready"), "{refused}");
    let done = lab.set(Some("desk"), &key, "d1", "done");
    let said = Lab::said(&done, n);
    eprintln!("R-86 receipt example (the reviewer sets it done): {}", serde_json::to_string_pretty(&crate::mcp_views::answer(
        "task_update", done.clone(), None)).unwrap());
    assert_eq!((said["delivered"].clone(), said["acceptable"].clone()), (json!(true), json!(true)), "{said}");
    assert_eq!(lab.accepting().await, vec![n]);

    // The user dispatches a self-claimed card's task to Member: Member's review is the user's.
    let m = lab.say("改图标", "m2").await;
    lab.words_reached();
    let icon = lab.route("desk", m, "图标", "我来安排。", vec![to_agent("图标", "desk", "自接")]).await.unwrap()["routes"][0]["task"]
        .as_str().unwrap().to_owned();
    let version = lab.task(&icon)["version"].clone();
    lab.write(None, "task_dispatch", json!({"requestId":"user-dispatch","taskId":icon,"expectedVersion":version,"toAgentId":"member",
        "body":"按请求改图标"}));
    let review = lab.turn_in("member", &icon, "r2", "review");
    assert_eq!((review["notified"]["state"].clone(), review["notified"]["reason"].clone()), (json!("not_requested"), json!("user_dispatch")));
    let said = Lab::said(&review, m);
    assert_eq!((said["delivered"].clone(), said["acceptable"].clone()), (json!(true), json!(true)), "{said}");
    assert_eq!(lab.accepting().await, vec![n, m]);
    lab.confirm_done(m).await;
    assert_eq!(lab.task(&icon)["status"], json!("done"), "confirming completes it");
}

// Two cards: a self-claimed one and Lead's. The self-claimed review delivers
// its part, but R-1 waits on Lead's card, and the receipt says which and who.
// Only once both delivered is R-1 the user's; confirming completes the
// self-claimed task. A review withdrawn by a result of work going on is no
// delivery, and a page that showed a review taken back and handed in again
// confirms nothing. A task two requests share: confirming one completes it,
// and the other keeps the same delivery to confirm.
#[tokio::test]
async fn every_card_delivers_before_the_user_confirms_and_a_shared_task_keeps_its_delivery() {
    let lab = lab();
    let n = lab.say("导出和导入", "m1").await;
    lab.words_reached();
    let made = lab.route("desk", n, "导出导入", "分两张。", vec![to_agent("导出", "desk", "自接"), to_agent("导入", "lead", "开发")])
        .await.unwrap();
    let (export, import) = (made["routes"][0]["task"].as_str().unwrap().to_owned(), made["routes"][1]["task"].as_str().unwrap().to_owned());
    let review = lab.turn_in("desk", &export, "r1", "review");
    let said = Lab::said(&review, n);
    eprintln!("R-86 receipt example (one of two cards): {}", said["text"]);
    assert_eq!((said["delivered"].clone(), said["acceptable"].clone()), (json!(true), json!(false)), "{said}");
    assert_eq!(said["waitingOn"], json!([{"kind":"card","task":import,"status":"doing","agent":{"agentId":"lead","name":"Lead"},"review":false}]));
    assert_eq!(said["next"], json!({"kind":"agent","agentId":"lead","name":"Lead"}));
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "Lead's card goes on");
    lab.turn_in("lead", &import, "r2", "review");
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "Lead's review is the front desk's first");
    lab.set(Some("desk"), &import, "d2", "done");
    assert_eq!(lab.accepting().await, vec![n], "both delivered");

    // Withdrawn: a result of work going on takes the review back; handed in again, it is a new delivery.
    let seen = lab.request(n)["deliveredAt"].clone();
    let doing = lab.turn_in("desk", &export, "r3", "doing");
    assert_eq!(Lab::said(&doing, n)["acceptable"], json!(false));
    let (status, refused) = lab.confirm_with(n, json!({"workspaceId":lab.workspace,"deliveredAt":seen})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(refused["error"].as_str().unwrap().starts_with("request_not_ready"), "{refused}");
    lab.turn_in("desk", &export, "r4", "review");
    let again = lab.request(n)["deliveredAt"].clone();
    assert!(again.as_str() > seen.as_str(), "{seen} {again}");
    let (status, refused) = lab.confirm_with(n, json!({"workspaceId":lab.workspace,"deliveredAt":seen})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "a page left on the review taken back");
    assert!(refused["error"].as_str().unwrap().starts_with("request_changed"), "{refused}");
    assert_eq!(lab.task(&export)["status"], json!("review"), "a refused confirmation completes nothing");
    let (status, confirmed) = lab.confirm_with(n, json!({"workspaceId":lab.workspace,"deliveredAt":again})).await;
    assert_eq!((status, confirmed["completed"].clone()), (StatusCode::OK, json!([export])), "{confirmed}");
    assert_eq!(lab.task(&import)["status"], json!("done"));

    // A task two requests share.
    let first = lab.say("统一日志格式", "m3").await;
    let second = lab.say("日志加时间戳", "m4").await;
    lab.words_reached();
    let shared = lab.route("desk", first, "日志格式", "我来。", vec![to_agent("日志格式", "desk", "自接")]).await.unwrap()["routes"][0]["task"]
        .as_str().unwrap().to_owned();
    lab.route("desk", second, "日志时间戳", "并到日志格式。", vec![join(&shared.to_lowercase(), "同一件事")]).await.unwrap();
    let review = lab.turn_in("desk", &shared, "r5", "review");
    assert_eq!((Lab::said(&review, first)["acceptable"].clone(), Lab::said(&review, second)["acceptable"].clone()), (json!(true), json!(true)));
    assert_eq!(lab.accepting().await, vec![first, second]);
    let kept = lab.request(second)["deliveredAt"].clone();
    lab.confirm_done(first).await;
    assert_eq!(lab.task(&shared)["status"], json!("done"));
    assert_eq!(lab.request(second)["deliveredAt"], kept, "the same delivery for the other request");
    assert_eq!(lab.accepting().await, vec![second]);
    let (status, confirmed) = lab.confirm_with(second, json!({"workspaceId":lab.workspace,"deliveredAt":kept})).await;
    assert_eq!((status, confirmed["completed"].clone()), (StatusCode::OK, json!([])), "{confirmed}");
}

// Delivered, then a question (#1): R-1 is taken back; the front desk answers
// it as a question alone, and the delivery before it is the user's again,
// same time, same result. Then rework (#2) and another question (#3): an
// answer only to #3 restores nothing while #2 waits, nor does an "I'll fix
// it" to #2; the rework's own delivery does. answerOnly goes with replyTo
// alone, and an answer only is a note of its own beside a plain one.
#[tokio::test]
async fn an_answer_only_gives_back_the_delivery_unless_rework_waits() {
    let lab = lab();
    let n = lab.say("导出 CSV", "m1").await;
    lab.words_reached();
    let key = lab.route("desk", n, "导出", "我来。", vec![to_agent("导出", "desk", "自接")]).await.unwrap()["routes"][0]["task"]
        .as_str().unwrap().to_owned();
    lab.turn_in("desk", &key, "r1", "review");
    let first = lab.request(n)["deliveredAt"].clone();
    follow_up(&lab.ws, &lab.project, n, lab.words("为什么没提醒我？", "f1")).await.unwrap();
    lab.words_reached();
    assert_eq!((lab.request(n)["reopenedBy"].clone(), lab.accepting().await), (json!(1), vec![]));
    for (input, code) in [
        (json!({"request":"R-1","note":"只是解释。","answerOnly":true}), "invalid_input: answerOnly says which follow-ups"),
        (json!({"request":"R-1","title":"导出","note":"只是解释。","replyTo":[1],"answerOnly":true,"routes":[answer("x")]}),
            "invalid_input: answerOnly goes with request, note and replyTo alone, not title"),
        (json!({"request":"R-1","note":"只是解释。","replyTo":[1],"answerOnly":"yes"}), "invalid_input: answerOnly is"),
    ] {
        let error = lab.ws.collaboration_call(Some("desk"), TOOL, input).await.unwrap_err();
        assert!(error.to_string().starts_with(code), "{error}");
    }
    assert_eq!(lab.count("SELECT COUNT(*) FROM project_request_notes WHERE answer_only=1"), 0, "nothing recorded");

    let plain = lab.reply(n, "通知类默认关闭。", json!([1]), false).await.unwrap();
    assert!(plain.get("acceptance").is_none(), "{plain}");
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "a plain reply restores nothing");
    let answered = lab.reply(n, "通知类默认关闭。", json!([1]), true).await.unwrap();
    eprintln!("R-86 project_route answerOnly example: {}", serde_json::to_string_pretty(&answered).unwrap());
    assert_eq!((answered["acceptance"]["acceptable"].clone(), answered["acceptance"]["deliveredAt"].clone()), (json!(true), first.clone()),
        "{answered}");
    assert_eq!(lab.accepting().await, vec![n], "the delivery before #1 is the user's again");
    let shown = lab.request(n);
    assert_eq!((shown["deliveredAt"].clone(), shown["reopenedBy"].clone()), (first.clone(), Value::Null));
    let notes = shown["notes"].as_array().unwrap();
    // The route's own note, the plain reply, then the answer only.
    assert_eq!((notes.len(), notes[1].get("answerOnly"), notes[2]["answerOnly"].clone()), (3, None, json!(true)),
        "an answer only is its own note: {notes:?}");
    assert_eq!(lab.reply(n, "通知类默认关闭。", json!([1]), true).await.unwrap()["acceptance"], answered["acceptance"], "sent again: the same");
    assert_eq!(lab.count("SELECT COUNT(*) FROM project_request_notes WHERE answer_only=1"), 1);

    // Rework, then a question: the question answered alone restores nothing while the rework waits.
    follow_up(&lab.ws, &lab.project, n, lab.words("改成十种格式", "f2")).await.unwrap();
    follow_up(&lab.ws, &lab.project, n, lab.words("CSV 用什么分隔？", "f3")).await.unwrap();
    lab.words_reached();
    let answered = lab.reply(n, "逗号。", json!([3]), true).await.unwrap();
    let acceptance = &answered["acceptance"];
    assert_eq!((acceptance["acceptable"].clone(), acceptance["waitingOn"][0]["kind"].clone(), acceptance["waitingOn"][0]["followUp"].clone()),
        (json!(false), json!("followUp"), json!(2)), "{answered}");
    assert_eq!(lab.request(n)["reopenedBy"], json!(2));
    lab.reply(n, "我会改成十种。", json!([2]), false).await.unwrap();
    assert_eq!(lab.accepting().await, Vec::<i64>::new(), "an \"I'll fix it\" is no delivery");
    let (status, refused) = lab.confirm_with(n, json!({"workspaceId":lab.workspace,"deliveredAt":first})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(refused["error"].as_str().unwrap().starts_with("request_followed_up: you followed R-1 up (#2)"), "{refused}");
    let redo = lab.turn_in("desk", &key, "r2", "review");
    assert_eq!(Lab::said(&redo, n)["delivered"], json!(true));
    let second = lab.request(n)["deliveredAt"].clone();
    assert!(second.as_str() > first.as_str());
    assert_eq!(lab.accepting().await, vec![n], "the rework delivered");
    // A later follow-up answered as a question alone gives back that newer delivery, never the older one.
    follow_up(&lab.ws, &lab.project, n, lab.words("十种都有表头吗？", "f4")).await.unwrap();
    lab.words_reached();
    lab.reply(n, "都有。", json!([4]), true).await.unwrap();
    assert_eq!(lab.request(n)["deliveredAt"], second);
    lab.confirm_done(n).await;
    assert_eq!(lab.task(&key)["status"], json!("done"));
}

// Review 7b91a134: a self-claimed review delivered R-1, the user asks for a
// change, and its holder sets the task done without a new result: work done
// since the follow-up, so that write delivers anew and R-1 is the user's
// again. A task two requests share, one of them followed up: the user's
// Confirm done of the other completes it and gives the followed-up one
// nothing back.
#[tokio::test]
async fn a_holder_setting_done_after_a_follow_up_delivers_anew_but_another_requests_confirm_does_not() {
    let lab = lab();
    let n = lab.say("压缩日志", "m1").await;
    lab.words_reached();
    let key = lab.route("desk", n, "日志压缩", "我来。", vec![to_agent("日志压缩", "desk", "自接")]).await.unwrap()["routes"][0]["task"]
        .as_str().unwrap().to_owned();
    lab.turn_in("desk", &key, "r1", "review");
    let first = lab.request(n)["deliveredAt"].clone();
    follow_up(&lab.ws, &lab.project, n, lab.words("改用 zstd", "f1")).await.unwrap();
    lab.words_reached();
    assert_eq!((lab.request(n)["reopenedBy"].clone(), lab.accepting().await), (json!(1), vec![]));
    let done = lab.set(Some("desk"), &key, "d1", "done");
    let said = Lab::said(&done, n);
    assert_eq!((said["delivered"].clone(), said["acceptable"].clone()), (json!(true), json!(true)), "{said}");
    let shown = lab.request(n);
    assert_eq!(shown["reopenedBy"], Value::Null);
    assert!(shown["deliveredAt"].as_str() > first.as_str(), "the done write's own time: {shown}");
    assert_eq!(lab.accepting().await, vec![n]);
    lab.confirm_done(n).await;

    // Shared: R-2 and R-3 on one self-claimed task; R-3 followed up after its review; confirming R-2 restores nothing on R-3.
    let a = lab.say("统一时间格式", "m2").await;
    let b = lab.say("时间加时区", "m3").await;
    lab.words_reached();
    let shared = lab.route("desk", a, "时间格式", "我来。", vec![to_agent("时间格式", "desk", "自接")]).await.unwrap()["routes"][0]["task"]
        .as_str().unwrap().to_owned();
    lab.route("desk", b, "时区", "并到时间格式。", vec![join(&shared.to_lowercase(), "同一件事")]).await.unwrap();
    lab.turn_in("desk", &shared, "r2", "review");
    follow_up(&lab.ws, &lab.project, b, lab.words("时区要可选", "f2")).await.unwrap();
    lab.words_reached();
    assert_eq!(lab.accepting().await, vec![a]);
    let (status, confirmed) = lab.confirm_with(a, json!({"workspaceId":lab.workspace})).await;
    assert_eq!((status, confirmed["completed"].clone()), (StatusCode::OK, json!([shared])), "{confirmed}");
    assert_eq!(lab.request(b)["reopenedBy"], json!(1), "R-3's follow-up still waits");
    assert_eq!(lab.accepting().await, Vec::<i64>::new());
}

// The Lead on YN-272: R-1 waits for the user and a page shows it; then an
// Ask of its own card opens, its delivery unchanged. That page's Confirm
// done is refused before anything is written, by the same readiness Needs
// you and the receipt read: the task stays in review, nothing is completed
// (so no executor is released) and nothing is confirmed. Once the Ask is
// resolved, the same page confirms and completes the task.
#[tokio::test]
async fn an_ask_opened_after_the_page_showed_the_request_stops_its_confirm_before_any_write() {
    let lab = lab();
    let n = lab.say("清理日志", "m1").await;
    lab.words_reached();
    let key = lab.route("desk", n, "日志清理", "我来。", vec![to_agent("日志清理", "desk", "自接")]).await.unwrap()["routes"][0]["task"]
        .as_str().unwrap().to_owned();
    lab.turn_in("desk", &key, "r1", "review");
    let shown = lab.request(n)["deliveredAt"].clone();
    assert_eq!(lab.accepting().await, vec![n]);
    let ask = format!("{}/keep", key.to_lowercase());
    lab.brief("desk", json!({"op":"put","key":ask,"kind":"ask","title":"保留几天？","body":ask_body("保留期"),
        "ask":{"question":"日志保留几天？","reply":{"options":[{"id":"d7","label":"7 天"},{"id":"d30","label":"30 天"}]}},"task":key})).await;
    assert_eq!(lab.request(n)["deliveredAt"], shown, "the delivery is as the page showed it");
    let before = lab.task(&key);
    let (status, refused) = lab.confirm_with(n, json!({"workspaceId":lab.workspace,"deliveredAt":shown})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
    assert!(refused["error"].as_str().unwrap().starts_with("request_not_ready: R-1 has an open Ask"), "{refused}");
    let after = lab.task(&key);
    assert_eq!((after["status"].clone(), after["version"].clone()), (json!("review"), before["version"].clone()), "nothing written");
    assert_eq!(lab.count("SELECT COUNT(*) FROM collaboration_task_activity WHERE json_extract(data,'$.source.via')='requestConfirm'"), 0);
    assert_eq!(lab.request(n)["confirmedAt"], Value::Null);
    let said = crate::project_requests::receipt::of_number(&lab.ws.store.db.read().unwrap(), &lab.project, n).unwrap().unwrap();
    assert_eq!((said["acceptable"].clone(), said["waitingOn"][0]["kind"].clone()), (json!(false), json!("ask")), "the receipt says the same: {said}");
    assert_eq!(lab.accepting().await, Vec::<i64>::new());

    lab.brief("desk", json!({"op":"resolve","key":ask})).await;
    let (status, confirmed) = lab.confirm_with(n, json!({"workspaceId":lab.workspace,"deliveredAt":shown})).await;
    assert_eq!((status, confirmed["completed"].clone()), (StatusCode::OK, json!([key])), "{confirmed}");
    assert_eq!(lab.task(&key)["status"], json!("done"));
}

// An executor the user dispatched delivers on its request's confirmation:
// Needs you lists it there once, not as an executor item of its own.
#[test]
fn an_executor_result_accepted_on_a_request_is_not_listed_again() {
    let accepted: std::collections::HashSet<&str> = ["YN-3"].into_iter().collect();
    let item = |state: &str, task: &str| json!({"kind":"executor","state":state,"taskId":task});
    assert!(crate::project_brief::accepted_there(&item("delivering", "YN-3"), &accepted));
    assert!(!crate::project_brief::accepted_there(&item("delivering", "YN-4"), &accepted), "a task no waiting request has");
    assert!(!crate::project_brief::accepted_there(&item("failed", "YN-3"), &accepted), "a failed start is still the user's to see");
}

#[path = "route_detail_tests.rs"]
mod route_detail_tests;
