//! R-84: what Core does after the user answers an ask, without its owner.
//! ② A replied ask says whether the reply it shows reached its Agent, by
//! that message's receipt as it is now. ③ An answered ask leaves with the
//! task it is the card of, its answer readable in History, while an open
//! one stays; an answer landing after the task ended leaves at once.
//! ④ An answer to a task's ask is written into that task's activity, once
//! per message.
use super::*;

/// A task of `project` (its public key) and its internal ID.
fn task_in(ws: &Workspace, project: &str, title: &str) -> (String, String) {
    let created = ws.store.collaboration_call(None, "task_create",
        json!({"requestId":format!("create {title}"),"title":title,"projectId":project,"status":"doing"})).unwrap();
    let public = created["task"]["id"].as_str().unwrap().to_owned();
    let internal = crate::collaboration_store::task_key(&ws.store.db.read().unwrap(), &public).unwrap().0;
    (public, internal)
}

/// The user's change to a task, at the version it has now.
fn task_set(ws: &Workspace, task: &str, patch: Value) {
    let version: i64 = {
        let db = ws.store.db.read().unwrap();
        let (internal, _) = crate::collaboration_store::task_key(&db, task).unwrap();
        db.query_row("SELECT version FROM collaboration_tasks WHERE id=?1", [internal], |r| r.get(0)).unwrap()
    };
    let request = format!("set {task} {patch}");
    ws.store.collaboration_call(None, "task_update", json!({"requestId":request,"taskId":task,"expectedVersion":version,"patch":patch})).unwrap();
}

fn bound(key: &str, kind: &str, task: &str) -> Value {
    let mut change = put(key, kind);
    change["task"] = json!(task);
    change
}

/// Home's answer to version `version` of the ask `key`, owned by a: Left, and these words.
fn answer(ws: &Workspace, key: &str, version: i64, client: &str, text: &str) -> home::ReplyInput {
    home::ReplyInput { shown_version: None, about_version: None, key: Some(key.into()), agent_id: "a".into(), text: text.into(), client_message_id: client.into(),
        choice: Some("left".into()), version: None, title: None, ask_version: Some(version),
        workspace_id: Some(ws.store.workspace_id().unwrap()), form: None, images: vec![], files: vec![],
        intent: Default::default(), note: None }
}

/// Core took `input` with this receipt status (a lab runs no runtime to deliver one), then Home's send answers with
/// that receipt, as a retry does, and marks and records what a delivered reply marks and records.
async fn answered(ws: &Arc<Workspace>, project: &str, input: home::ReplyInput, status: &str) -> Result<crate::model::MessageReceipt> {
    let key = input.key.clone().unwrap();
    let version = input.ask_version.unwrap();
    let row = sections::find(&ws.store.db.read().unwrap(), project, &key, Some(version)).unwrap().unwrap();
    let origin = json!({"kind":"home","projectId":project,"key":key,"version":version,"sectionId":row.identity,
        "workspaceId":ws.store.workspace_id().unwrap(),"reply":home::input_digest(&input)});
    let chosen = Some(("left".to_owned(), "Left".to_owned()));
    let receipt = crate::model::MessageReceipt { binding: None, files: vec![], file_paths: vec![], skills: vec![],
        status: status.into(), turn_id: Some("t1".into()), error: None, origin: Some(origin),
        input: crate::model::MessageInput { client_message_id: input.client_message_id.clone(),
            text: home::compose_ask("Code", &row, chosen.as_ref(), &input.text), text_blocks: None,
            images: vec![], expected_turn_id: Some("t1".into()), question: None, clarification: None } };
    ws.store.update_meta("a", "message/requested", &json!({}), move |m| m.message_receipts.push(receipt)).unwrap();
    home::reply(ws, project.to_owned(), input).await
}

/// The receipt of the message `client` to a, as Core keeps it once its runtime later says `status`. Written to its row
/// directly: a settled receipt is no longer among those an Agent's metadata update rewrites.
fn receipt_now(ws: &Workspace, client: &str, status: &str) {
    let db = ws.store.db.write().unwrap();
    let changed = db.execute("UPDATE agent_receipts SET data=json_set(data,'$.status',?1) WHERE agent_id='a' AND client_id=?2",
        rusqlite::params![status, client]).unwrap();
    assert_eq!(changed, 1, "the receipt of {client}");
}

/// The ask `key` as Home has it: live, else its newest History entry.
fn on_home(ws: &Workspace, key: &str) -> Value {
    let home = home::build(&ws.store).unwrap();
    let brief = &home["projects"][0]["brief"];
    let live = brief["sections"].as_array().unwrap().iter().find(|s| s["key"] == key);
    live.or_else(|| brief["history"].as_array().unwrap().iter().find(|s| s["key"] == key)).expect("on Home").clone()
}

/// The row of `key` as Core keeps it: live, why it is history, and the ask's state.
fn kept(ws: &Workspace, project: &str, key: &str) -> (bool, Option<String>, Option<String>) {
    let row = sections::find(&ws.store.db.read().unwrap(), project, key, None).unwrap().expect("kept");
    (row.live, row.history_reason, row.ask_state)
}

/// The answers the task's activity keeps, oldest first.
fn answers(ws: &Workspace, task: &str) -> Vec<Value> {
    let page = ws.store.collaboration_call(None, "task_get", json!({"taskId":task,"view":"activity","limit":200})).unwrap();
    page["activities"].as_array().unwrap().iter().filter(|a| a["source"]["askReply"].is_object()).cloned().collect()
}

/// ② A replied ask says whether its reply reached the Agent, as the receipt of the message it shows says now:
/// queued, delivered, unknown (never confirmed) or failed. Nothing on an ask whose reply named no message, nor once
/// its owner resolved it.
#[tokio::test]
async fn a_replied_ask_says_whether_its_reply_reached_its_agent() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("q1", 0, vec![put("decide", "ask"), put("older", "ask")])).await;
    let receipt = answered(&ws, &project, answer(&ws, "decide", 1, "m1", "Both builds"), "queued").await.unwrap();
    assert_eq!(receipt.status, "queued");
    assert_eq!(on_home(&ws, "decide")["ask"]["delivery"], json!({"status":"queued","agentId":"a"}));
    for (status, shown) in [("accepted", "delivered"), ("unknown", "unknown"), ("rejected", "failed")] {
        receipt_now(&ws, "m1", status);
        assert_eq!(on_home(&ws, "decide")["ask"]["delivery"]["status"], shown, "{status}");
    }
    // A reply from before Core kept which message it is says nothing of its delivery.
    assert!(sections::mark_replied_live(&ws.store, &project, "older", "Left").unwrap());
    let older = on_home(&ws, "older");
    assert_eq!(older["ask"]["state"], "replied");
    assert!(older["ask"].get("delivery").is_none(), "{older}");
    // Resolved, the owner took it on: no delivery to say.
    accept(&ws, "a", input("q2", 1, vec![op("resolve", "decide")])).await;
    assert!(on_home(&ws, "decide")["ask"].get("delivery").is_none());
}

/// ③ When its task is done, an answered ask under its card leaves the live Brief with it, still replied, its answer
/// readable in History; nobody resolves it. An open ask stays, its card saying the task is done, and a resolved one
/// stays as it was. The archived ask takes no answer again: Home is told its task has ended, and nothing is sent.
#[tokio::test]
async fn an_answered_ask_leaves_with_its_task_and_an_open_one_stays() {
    let (_dir, ws, project) = lab();
    set_leads(&ws, &project, &["a"]);
    let (task, internal) = task_in(&ws, &project, "Install both builds");
    accept(&ws, "a", input("a1", 0, vec![bound("page", "status", &task), put("page/install", "ask"), put("page/open", "ask"),
        put("page/done", "ask")])).await;
    answered(&ws, &project, answer(&ws, "page/install", 1, "m1", "Both builds"), "accepted").await.unwrap();
    accept(&ws, "a", input("a2", 1, vec![op("resolve", "page/done")])).await;

    task_set(&ws, &task, json!({"status":"done"}));
    assert_eq!(kept(&ws, &project, "page/install"), (false, Some("archived".into()), Some("replied".into())));
    assert_eq!(kept(&ws, &project, "page/open"), (true, None, Some("open".into())), "an open ask stays, the user's to answer");
    assert_eq!(kept(&ws, &project, "page/done"), (false, Some("resolved".into()), Some("resolved".into())));
    let archived = on_home(&ws, "page/install");
    assert_eq!(archived["historyReason"], "archived");
    assert_eq!(archived["ask"]["replySnapshot"]["choice"]["label"], "Left", "its answer stays readable: {archived}");
    assert_eq!(archived["ask"]["replySnapshot"]["text"], "Both builds");
    assert_eq!(on_home(&ws, "page/open")["card"]["task"]["status"], "done", "Home says the open ask's task ended");
    // The request reads it as answered, never as taken on by its owner.
    let asks = crate::project_brief::asks_of(&ws.store.db.read().unwrap(), &project, &internal).unwrap();
    let state = |key: &str| asks.iter().find(|a| a["key"] == key).map(|a| a["state"].clone());
    assert_eq!((state("page/install"), state("page/open")), (Some(json!("replied")), Some(json!("open"))));

    let refused = home::reply(&ws, project.clone(), answer(&ws, "page/install", 1, "m2", "Again")).await.unwrap_err();
    assert!(refused.to_string().contains("ask_archived"), "{refused:#}");
    assert!(refused.downcast_ref::<crate::collaboration_credentials::MessageNotSubmitted>().is_some(), "nothing was sent, and Home keeps the reply");
}

/// ③ An answer that lands after its task ended (the two crossing) leaves with the task at once, as it would have:
/// no answered ask stays live on an ended task.
#[tokio::test]
async fn an_answer_landing_after_its_task_ended_leaves_at_once() {
    let (_dir, ws, project) = lab();
    set_leads(&ws, &project, &["a"]);
    let (task, _) = task_in(&ws, &project, "Install both builds");
    accept(&ws, "a", input("a1", 0, vec![bound("page", "status", &task), put("page/install", "ask"), put("loose", "ask")])).await;
    task_set(&ws, &task, json!({"status":"cancelled"}));
    assert_eq!(kept(&ws, &project, "page/install"), (true, None, Some("open".into())));
    answered(&ws, &project, answer(&ws, "page/install", 1, "m1", "Both builds"), "accepted").await.unwrap();
    assert_eq!(kept(&ws, &project, "page/install"), (false, Some("archived".into()), Some("replied".into())));
    // An ask bound to no task stays replied, for its owner to resolve.
    answered(&ws, &project, answer(&ws, "loose", 1, "m2", "Fine"), "accepted").await.unwrap();
    assert_eq!(kept(&ws, &project, "loose"), (true, None, Some("replied".into())));
}

/// ④ An answer to a task's ask is written into the task's activity: the user's, naming the ask, its version and
/// identity and the message, with their words. A retry of the same message, or the same answer sent again right after
/// itself, records nothing more; another answer is recorded too, and so is one changed back to an earlier answer. An
/// ask bound to no task records nothing, and no task status, progress or result changes.
#[tokio::test]
async fn an_answer_to_a_tasks_ask_is_kept_in_its_activity_once_per_message() {
    let (_dir, ws, project) = lab();
    set_leads(&ws, &project, &["a"]);
    let (task, _) = task_in(&ws, &project, "Install both builds");
    accept(&ws, "a", input("a1", 0, vec![bound("page", "status", &task), put("page/install", "ask"), put("loose", "ask")])).await;
    let before = ws.store.collaboration_call(None, "task_get", json!({"taskId":task})).unwrap();
    let identity = sections::live_key(&ws.store.db.read().unwrap(), &project, "page/install").unwrap().unwrap().identity;

    let first = answer(&ws, "page/install", 1, "m1", "允许，两版都装");
    let said = home::input_digest(&first);
    answered(&ws, &project, first, "accepted").await.unwrap();
    let kept = answers(&ws, &task);
    assert_eq!(kept.len(), 1, "{kept:?}");
    assert_eq!((kept[0]["kind"].clone(), kept[0]["actor"]["kind"].clone()), (json!("comment"), json!("user")));
    // All the user said is kept as its reply's digest, which tells it apart from another answer (the receipt keeps it too).
    assert_eq!(kept[0]["source"]["askReply"], json!({"projectId":project,"key":"page/install","sectionId":identity,"version":1,
        "agentId":"a","clientMessageId":"m1","said":said}));
    let body = kept[0]["body"].as_str().unwrap();
    assert!(body.contains("«About page/install»") && body.contains("`page/install`, version 1"), "{body}");
    assert!(body.ends_with("Left: 允许，两版都装"), "the user's words as they gave them: {body}");

    // Home's retry of the same message finds it recorded.
    home::reply(&ws, project.clone(), answer(&ws, "page/install", 1, "m1", "允许，两版都装")).await.unwrap();
    assert_eq!(answers(&ws, &task).len(), 1, "a retry records nothing more");
    // The same answer sent again as a new message (its first could not be confirmed delivered): nothing more.
    answered(&ws, &project, answer(&ws, "page/install", 1, "m1b", "允许，两版都装"), "accepted").await.unwrap();
    assert_eq!(answers(&ws, &task).len(), 1, "the same answer again adds nothing");
    // Reply again: another answer, a message of its own.
    answered(&ws, &project, answer(&ws, "page/install", 1, "m2", "只装新版"), "queued").await.unwrap();
    let kept = answers(&ws, &task);
    assert_eq!(kept.len(), 2);
    assert_eq!(kept[1]["source"]["askReply"]["clientMessageId"], "m2");
    // Changed back to the first answer: recorded, so the history ends on the user's latest decision.
    answered(&ws, &project, answer(&ws, "page/install", 1, "m4", "允许，两版都装"), "accepted").await.unwrap();
    let kept = answers(&ws, &task);
    assert_eq!(kept.len(), 3, "an answer changed back is recorded: {kept:?}");
    assert_eq!(kept[2]["source"]["askReply"]["clientMessageId"], "m4");
    assert!(kept[2]["body"].as_str().unwrap().ends_with("Left: 允许，两版都装"));
    // And that answer sent again right after itself adds nothing.
    answered(&ws, &project, answer(&ws, "page/install", 1, "m4b", "允许，两版都装"), "accepted").await.unwrap();
    assert_eq!(answers(&ws, &task).len(), 3);

    answered(&ws, &project, answer(&ws, "loose", 1, "m3", "Fine"), "accepted").await.unwrap();
    let everywhere: i64 = ws.store.db.read().unwrap().query_row(
        "SELECT COUNT(*) FROM collaboration_task_activity WHERE json_extract(data,'$.source.askReply') IS NOT NULL", [], |r| r.get(0)).unwrap();
    assert_eq!(everywhere, 3, "an ask bound to no task records nothing");
    let after = ws.store.collaboration_call(None, "task_get", json!({"taskId":task})).unwrap();
    assert_eq!((after["task"]["status"].clone(), after["task"]["version"].clone()), (before["task"]["status"].clone(), before["task"]["version"].clone()),
        "an answer changes nothing of the task but its history");
}

/// The client IDs of the answers the task's activity keeps, oldest first.
fn answered_by(ws: &Workspace, task: &str) -> Vec<String> {
    answers(ws, task).iter().map(|a| a["source"]["askReply"]["clientMessageId"].as_str().unwrap().to_owned()).collect()
}

/// ④ The history follows the order Core accepted the user's messages in, as the ask's reply does: Home's late retry
/// of an earlier message that was not recorded (the same answer sent again) records nothing after the newer answer,
/// while the user changing back to it in a new message is recorded.
#[tokio::test]
async fn a_late_retry_of_an_earlier_answer_is_not_recorded_after_a_newer_one() {
    let (_dir, ws, project) = lab();
    set_leads(&ws, &project, &["a"]);
    let (task, _) = task_in(&ws, &project, "Install both builds");
    accept(&ws, "a", input("a1", 0, vec![bound("page", "status", &task), put("page/install", "ask")])).await;
    answered(&ws, &project, answer(&ws, "page/install", 1, "m1", "Both builds"), "accepted").await.unwrap();
    // The same answer as a new message (its first could not be confirmed delivered): nothing more.
    answered(&ws, &project, answer(&ws, "page/install", 1, "m1b", "Both builds"), "accepted").await.unwrap();
    answered(&ws, &project, answer(&ws, "page/install", 1, "m2", "New build only"), "accepted").await.unwrap();
    assert_eq!(answered_by(&ws, &task), ["m1", "m2"]);

    // Home's late retry of m1b, accepted before m2: not the user's newest decision, in the ask or its task's history.
    home::reply(&ws, project.clone(), answer(&ws, "page/install", 1, "m1b", "Both builds")).await.unwrap();
    assert_eq!(answered_by(&ws, &task), ["m1", "m2"], "a late retry of an earlier answer is not recorded after the newer one");
    assert_eq!(on_home(&ws, "page/install")["ask"]["replySnapshot"]["text"], "New build only");

    // The user changing back in a new message is their newest decision: recorded.
    answered(&ws, &project, answer(&ws, "page/install", 1, "m3", "Both builds"), "accepted").await.unwrap();
    assert_eq!(answered_by(&ws, &task), ["m1", "m2", "m3"]);
}

/// ④ Two answers are told apart by all the user said, never by the entry's text, which is cut at MAX_WORDS: two long
/// answers alike until past the cut are both recorded.
#[tokio::test]
async fn two_long_answers_alike_until_past_the_cut_are_both_recorded() {
    let (_dir, ws, project) = lab();
    set_leads(&ws, &project, &["a"]);
    let (task, _) = task_in(&ws, &project, "Install both builds");
    accept(&ws, "a", input("a1", 0, vec![bound("page", "status", &task), put("page/install", "ask")])).await;
    let long = "允".repeat(12_100);
    answered(&ws, &project, answer(&ws, "page/install", 1, "m1", &format!("{long}，两版都装")), "accepted").await.unwrap();
    answered(&ws, &project, answer(&ws, "page/install", 1, "m2", &format!("{long}，只装新版")), "accepted").await.unwrap();
    let kept = answers(&ws, &task);
    assert_eq!(answered_by(&ws, &task), ["m1", "m2"], "two answers alike until past the cut");
    assert_eq!(kept[0]["body"], kept[1]["body"], "their entries are alike, cut at the same place");
}

/// ④ The same words with other attachments are another answer, recorded, its entry naming them; the same words and
/// attachments sent again right after themselves add nothing.
#[tokio::test]
async fn the_same_words_with_other_attachments_are_another_answer() {
    let (_dir, ws, project) = lab();
    set_leads(&ws, &project, &["a"]);
    let (task, _) = task_in(&ws, &project, "Install both builds");
    accept(&ws, "a", input("a1", 0, vec![bound("page", "status", &task), put("page/install", "ask")])).await;
    let with = |client: &str, images: &[&str]| {
        let mut input = answer(&ws, "page/install", 1, client, "Both builds");
        input.images = images.iter().map(|image| image.to_string()).collect();
        input
    };
    answered(&ws, &project, with("m1", &[]), "accepted").await.unwrap();
    answered(&ws, &project, with("m2", &["img-1"]), "accepted").await.unwrap();
    answered(&ws, &project, with("m3", &["img-1"]), "accepted").await.unwrap();
    assert_eq!(answered_by(&ws, &task), ["m1", "m2"], "other attachments are another answer; the same again is not");
    let kept = answers(&ws, &task);
    assert!(!kept[0]["body"].as_str().unwrap().contains("Attached"), "{}", kept[0]["body"]);
    assert!(kept[1]["body"].as_str().unwrap().ends_with("Attached: 1 image"), "{}", kept[1]["body"]);
}
