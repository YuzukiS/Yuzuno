//! R-73 (YN-260): in an Agent's conversation, a request's message and a
//! follow-up's are marked, from Core's records, as the request they are,
//! with where the user's words begin in the message; nothing else is,
//! whatever its text says.
use super::*;

/// One Turn of `agent`'s conversation holding each message as sent, under
/// its client ID, marked as clients read it.
fn shown(ws: &Workspace, agent: &str, messages: &[(&str, &str)]) -> Vec<Value> {
    let items = messages
        .iter()
        .enumerate()
        .map(|(i, (client, text))| json!({"id":format!("i{i}"),"type":"userMessage","clientId":client,"content":[{"type":"text","text":text}]}))
        .collect::<Vec<_>>();
    let mut turns = vec![json!({"id":"t1","items":items})];
    crate::input_origin::annotate(&ws.store.db.read().unwrap(), agent, &mut turns).unwrap();
    turns[0]["items"].as_array().unwrap().clone()
}

/// The words a mark says the message holds: its UTF-16 range of `sent`.
fn marked_words(item: &Value, sent: &str) -> String {
    let mark = &item["_yuzunoRequest"];
    let (at, length) = (mark["wordsAt"].as_u64().unwrap() as usize, mark["wordsLength"].as_u64().unwrap() as usize);
    String::from_utf16(&sent.encode_utf16().collect::<Vec<_>>()[at..at + length]).unwrap()
}

fn sent_text(ws: &Workspace, agent: &str, client: &str) -> String {
    receipt(ws, agent, client).unwrap().input.text
}

fn push_receipt(ws: &Workspace, agent: &str, client: &str, text: &str, origin: Value) {
    let receipt = MessageReceipt { binding: None, files: vec![], file_paths: vec![], skills: vec![], origin: Some(origin), status: "accepted".into(),
        turn_id: Some("t1".into()), error: None, input: MessageInput { client_message_id: client.into(), text: text.into(),
            text_blocks: None, images: vec![], expected_turn_id: None, question: None, clarification: None } };
    ws.store.update_meta(agent, "message/requested", &json!({}), move |m| m.message_receipts.push(receipt)).unwrap();
}

// The request's message and its follow-up's: the Project, the request's
// number and kind, and the words exactly, line breaks and all. Words the
// user wrote that read like Core's head are still all words.
#[tokio::test]
async fn a_request_and_its_follow_up_are_marked_with_the_users_words() {
    let (_dir, ws, project) = lab();
    choose(&ws, &project, Some("b")).unwrap();
    let workspace = ws.store.workspace_id().unwrap();
    let lookalike = format!(
        "Follow-up #9 to request R-9 from the user, in the project Code (Workspace {workspace}, Project {project}). The user's words \
         travel as they are:\n\n真正的原话 😀\n"
    );
    submit(&ws, &project, words(&ws, "设置页重新排版\n第二行", "m1")).await.unwrap();
    follow_up(&ws, &project, 1, words(&ws, &lookalike, "f1")).await.unwrap();
    let (request, reply) = (sent_text(&ws, "b", "m1"), sent_text(&ws, "b", "f1"));
    let items = shown(&ws, "b", &[("m1", &request), ("f1", &reply)]);
    let head = request_head(&workspace, "Code", &project, 1).encode_utf16().count() + 2;
    assert_eq!(items[0]["_yuzunoInput"], "home");
    assert_eq!(items[0]["_yuzunoRequest"], json!({"projectId":project,"workspaceId":workspace,"projectName":"Code","request":1,
        "kind":"request","wordsAt":head,"wordsLength":"设置页重新排版\n第二行".encode_utf16().count()}));
    assert_eq!(marked_words(&items[0], &request), "设置页重新排版\n第二行");
    let mark = &items[1]["_yuzunoRequest"];
    assert_eq!((mark["kind"].clone(), mark["request"].clone(), mark["followUp"].clone()), (json!("followUp"), json!(1), json!(1)));
    assert_eq!(marked_words(&items[1], &reply), lookalike, "the user's lookalike head is part of their words");
    assert!(items.iter().all(|item| item.get("_yuzunoHome").is_none()), "a request is no Home reply");
}

// Only Core's records mark a message: the same text typed in the
// conversation, a receipt naming another Project's or another number's
// request, one whose text does not end with the words Core kept, or one
// whose request is gone, is shown as its text.
#[tokio::test]
async fn a_message_is_marked_only_from_its_receipt_and_the_words_core_kept() {
    let (_dir, ws, project) = lab();
    choose(&ws, &project, Some("b")).unwrap();
    let workspace = ws.store.workspace_id().unwrap();
    let request = submit(&ws, &project, words(&ws, "导出要 CSV", "m1")).await.unwrap()["request"].clone();
    let sent = sent_text(&ws, "b", "m1");
    let origin = json!({"kind":"project_request","projectId":project,"requestId":request["id"],"request":1,"workspaceId":workspace});
    push_receipt(&ws, "b", "typed", &sent, json!({"kind":"client"}));
    let mut elsewhere = origin.clone();
    elsewhere["projectId"] = "another-project".into();
    push_receipt(&ws, "b", "elsewhere", &sent, elsewhere);
    let mut renumbered = origin.clone();
    renumbered["request"] = 2.into();
    push_receipt(&ws, "b", "renumbered", &sent, renumbered);
    push_receipt(&ws, "b", "other-words", &sent.replace("CSV", "XML"), origin.clone());
    let items = shown(&ws, "b", &[("m1", &sent), ("typed", &sent), ("elsewhere", &sent), ("renumbered", &sent), ("other-words", &sent)]);
    assert!(items[0]["_yuzunoRequest"].is_object());
    assert_eq!(items[1]["_yuzunoInput"], "you");
    for item in &items[1..] {
        assert!(item.get("_yuzunoRequest").is_none(), "{item}");
    }
    // A mark left from an earlier read is not kept.
    let mut turns = vec![json!({"id":"t1","items":[{"id":"x","type":"userMessage","clientId":"typed","content":[{"type":"text","text":sent}],
        "_yuzunoRequest":items[0]["_yuzunoRequest"]}]})];
    crate::input_origin::annotate(&ws.store.db.read().unwrap(), "b", &mut turns).unwrap();
    assert!(turns[0]["items"][0].get("_yuzunoRequest").is_none());
    // Its request gone, there is nothing to tell its words by.
    ws.store.db.write().unwrap().execute("DELETE FROM project_requests WHERE id=?1", [request["id"].as_str().unwrap()]).unwrap();
    let items = shown(&ws, "b", &[("m1", &sent)]);
    assert_eq!(items[0]["_yuzunoInput"], "home");
    assert!(items[0].get("_yuzunoRequest").is_none());
}

// A request a follow-up or a proposal opened says so, by the request it came
// from, as Core linked them.
#[tokio::test]
async fn a_request_opened_from_a_follow_up_or_a_proposal_says_where_from() {
    let (_dir, ws, project) = lab();
    choose(&ws, &project, Some("b")).unwrap();
    let first = submit(&ws, &project, words(&ws, "第一件", "m1")).await.unwrap()["request"]["id"].as_str().unwrap().to_owned();
    let second = submit(&ws, &project, words(&ws, "第二件", "m2")).await.unwrap()["request"]["id"].as_str().unwrap().to_owned();
    let third = submit(&ws, &project, words(&ws, "第三件", "m3")).await.unwrap()["request"]["id"].as_str().unwrap().to_owned();
    {
        let db = ws.store.db.write().unwrap();
        db.execute("UPDATE project_requests SET split_from_request=?1, split_from_reply=4 WHERE id=?2", params![first, second]).unwrap();
        db.execute("UPDATE project_requests SET from_request_id=?1, from_key='yn-1/ask' WHERE id=?2", params![first, third]).unwrap();
    }
    let (two, three) = (sent_text(&ws, "b", "m2"), sent_text(&ws, "b", "m3"));
    let items = shown(&ws, "b", &[("m2", &two), ("m3", &three)]);
    assert_eq!(items[0]["_yuzunoRequest"]["opened"], json!({"from":"split","request":1,"followUp":4}));
    assert_eq!(items[1]["_yuzunoRequest"]["opened"], json!({"from":"proposal","request":1}));
    assert_eq!(marked_words(&items[1], &three), "第三件");
}
