//! YN-248 ③: a follow-up the user asks to be a request of its own. The
//! front desk says so with project_route splitFollowUp; Core opens the
//! Project's next request in the follow-up's own words, links the two both
//! ways, sends it to the front desk, and keeps the note as the follow-up's
//! answer. The follow-up then takes back nothing the first request
//! delivered. Only the front desk opens one, only from a follow-up of the
//! request it names, and once per follow-up. Every call here goes through
//! the MCP tool's own entry (collaboration_call), as an Agent's does.
use super::*;
use crate::project_requests::{follow_up_head, pending, split_head};

/// project_route with request, note and splitFollowUp.
async fn split(lab: &Lab, actor: &str, n: i64, note: &str, m: Value) -> Result<Value> {
    lab.ws.collaboration_call(Some(actor), TOOL, json!({"request":format!("R-{n}"),"note":note,"splitFollowUp":m})).await
}

/// The user confirms R-n done on the page.
async fn confirm(lab: &Lab, n: i64) -> Value {
    let app = crate::project_requests::router().with_state(lab.ws.clone());
    let request = HttpRequest::builder().method("POST").uri(format!("/api/projects/{}/requests/{n}/confirm", lab.project))
        .header("content-type", "application/json").body(Body::from(json!({"workspaceId":lab.workspace}).to_string())).unwrap();
    let answer = app.oneshot(request).await.unwrap();
    assert_eq!(answer.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap();
    serde_json::from_slice::<Value>(&bytes).unwrap()["request"].clone()
}

/// What the front desk still owes, as R-n or R-n #m.
async fn owed(lab: &Lab) -> Vec<String> {
    let listed = lab.ws.collaboration_call(Some("desk"), pending::TOOL, json!({})).await.unwrap();
    listed["items"].as_array().unwrap().iter()
        .map(|item| match item["followUp"].as_i64() {
            Some(m) => format!("{} #{m}", item["request"].as_str().unwrap()),
            None => item["request"].as_str().unwrap().to_owned(),
        })
        .collect()
}

fn notes(lab: &Lab, n: i64) -> Vec<(String, Value)> {
    lab.request(n)["notes"].as_array().unwrap().iter().map(|note| (note["note"].as_str().unwrap().to_owned(), note["replyTo"].clone())).collect()
}

// R-1 delivered and confirmed done; the user then asks, in follow-up #1, for
// another matter as a request of its own. The front desk's splitFollowUp
// opens R-2 with #1's words and pasted block as the user wrote them, sends
// it to the front desk under Core's head, and keeps the note on R-1 as #1's
// answer. The two are linked both ways. R-1 stays done: neither #1 nor that
// note is a change of it, and nothing it delivered is taken back. The same
// call again, its retry or another note finds R-2: no second request, no
// second message.
#[tokio::test]
async fn a_follow_up_asked_for_as_its_own_request_opens_one_in_its_words_linked_both_ways() {
    let lab = lab();
    let n = lab.say("导出要 CSV", "m1").await;
    let made = lab.route("desk", n, "导出", "好。", vec![to_agent("导出代码", "lead", "开发协调")]).await.unwrap();
    lab.end(made["routes"][0]["task"].as_str().unwrap(), "done");
    assert_eq!(confirm(&lab, n).await["state"], "done");
    let text = "这个另开一个请求：设置页要有深色模式。PASTED";
    let start = text.encode_utf16().count() - 6;
    let blocks = vec![TextBlock { id: "b1".into(), start, end: start + 6 }];
    follow_up(&lab.ws, &lab.project, n, Words { text_blocks: Some(blocks.clone()), ..lab.words(text, "f1") }).await.unwrap();
    assert_eq!((lab.request(n)["state"].clone(), lab.request(n)["reopenedBy"].clone()), (json!("ended"), json!(1)), "before: #1 takes it back");
    assert_eq!(owed(&lab).await, ["R-1 #1"]);

    let answer = split(&lab, "desk", n, "已按你的要求另开为新请求。", json!(1)).await.unwrap();
    assert_eq!((answer["request"].clone(), answer["splitFollowUp"].clone(), answer["opened"]["request"].clone()),
        (json!("R-1"), json!(1), json!("R-2")), "{answer}");
    assert!(answer["next"].as_str().unwrap().contains("project_route request R-2"), "{answer}");
    let first = lab.request(n);
    let second = lab.request(2);
    // Its words, byte for byte, with the user's pasted block; no title until the front desk routes it.
    assert_eq!((second["text"].clone(), second["textBlocks"].clone(), second["title"].clone(), second["frontAgentId"].clone()),
        (json!(text), serde_json::to_value(&blocks).unwrap(), Value::Null, json!("desk")));
    // Linked both ways.
    assert_eq!((second["splitFrom"]["n"].clone(), second["splitFrom"]["followUp"].clone()), (json!(1), json!(1)));
    assert_eq!((first["replies"][0]["splitTo"]["n"].clone(), first["replies"][0]["splitTo"]["followUp"].clone()), (json!(2), json!(1)));
    assert!(first["splitFrom"].is_null() && second["replies"].as_array().unwrap().is_empty());
    // The note is #1's answer on R-1, and R-1 is done as the user confirmed it.
    assert_eq!(notes(&lab, n).last().unwrap(), &("已按你的要求另开为新请求。".to_owned(), json!([1])));
    assert_eq!((first["state"].clone(), first["reopenedBy"].clone()), (json!("done"), Value::Null), "{first}");
    // The front desk has R-2 to route, and owes R-1 nothing.
    assert_eq!(owed(&lab).await, ["R-2"]);
    let client = format!("follow-up:{}:1", first["id"].as_str().unwrap());
    let sent = lab.receipt("desk", &client).expect("R-2's message");
    let head = split_head(&lab.workspace, "Code", &lab.project, 2, 1, 1);
    assert!(head.contains("opened with project_route splitFollowUp from follow-up #1 of R-1"), "{head}");
    assert_eq!(sent.input.text, format!("{head}\n\n{text}"));
    let moved = &sent.input.text_blocks.as_ref().unwrap()[0];
    assert_eq!(utf16(&sent.input.text, moved.start, moved.end), "PASTED");
    assert_eq!(sent.origin, Some(json!({"kind":"project_request","projectId":lab.project,"requestId":second["id"],"request":2,
        "workspaceId":lab.workspace})));

    // Again, and again with other words: R-2 is the one request #1 opened, sent once.
    let (requests, received) = (lab.count("SELECT COUNT(*) FROM project_requests"), lab.sent("desk"));
    let again = split(&lab, "desk", n, "已按你的要求另开为新请求。", json!(1)).await.unwrap();
    assert_eq!(again["opened"]["request"], "R-2");
    assert_eq!(notes(&lab, n).len(), 2, "the same note again is the same note");
    split(&lab, "desk", n, "R-2 就是它。", json!(1)).await.unwrap();
    assert_eq!((lab.count("SELECT COUNT(*) FROM project_requests"), lab.sent("desk")), (requests, received));
    assert_eq!(notes(&lab, n).len(), 3, "a new note, as an answer in other words is");
    assert_eq!((lab.request(n)["state"].clone(), lab.request(2)["splitFrom"]["n"].clone()), (json!("done"), json!(1)));
    // A later follow-up of R-1 is one of its own: it takes back what R-1 delivered, as before.
    follow_up(&lab.ws, &lab.project, n, lab.words("导出还要表头。", "f2")).await.unwrap();
    assert_eq!((lab.request(n)["state"].clone(), lab.request(n)["reopenedBy"].clone()), (json!("ended"), json!(2)));
    assert_eq!(owed(&lab).await, ["R-1 #2", "R-2"]);
}

// A request answered with no card: the user follows it up twice, the second
// asking for a request of its own. Opening #2 answers #2 alone: #1 still
// waits for the front desk, the newest follow-up that takes the answer back.
#[tokio::test]
async fn opening_one_follow_up_answers_it_alone() {
    let lab = lab();
    let n = lab.say("CI 现在是绿的吗？", "m1").await;
    lab.route("desk", n, "CI 状态", "是绿的。", vec![answer("一句话的现状")]).await.unwrap();
    assert_eq!(lab.request(n)["state"], "answered");
    follow_up(&lab.ws, &lab.project, n, lab.words("那 macOS 的呢？", "f1")).await.unwrap();
    follow_up(&lab.ws, &lab.project, n, lab.words("另开一个：给 CI 加 Windows。", "f2")).await.unwrap();
    split(&lab, "desk", n, "Windows 的另开为新请求。", json!(2)).await.unwrap();
    let first = lab.request(n);
    assert_eq!((first["reopenedBy"].clone(), first["replies"][1]["splitTo"]["n"].clone(), first["replies"][0]["splitTo"].clone()),
        (json!(1), json!(2), Value::Null), "{first}");
    assert_ne!(first["state"], "answered", "#1 is not answered by the note on #2");
    assert_eq!(owed(&lab).await, ["R-1 #1", "R-2"]);
    lab.ws.collaboration_call(Some("desk"), TOOL, json!({"request":"R-1","note":"macOS 也是绿的。","replyTo":[1]})).await.unwrap();
    assert_eq!((lab.request(n)["state"].clone(), lab.request(n)["reopenedBy"].clone()), (json!("answered"), Value::Null));
    assert_eq!(owed(&lab).await, ["R-2"]);
}

// Only the front desk opens one, only from a follow-up the request has, with
// request and note alone: anything else is refused whole, and nothing is
// opened, noted or sent.
#[tokio::test]
async fn only_the_front_desk_opens_one_from_a_follow_up_of_the_request() {
    let lab = lab();
    let one = lab.say("导出要 CSV", "m1").await;
    let two = lab.say("设置页排版", "m2").await;
    lab.route("desk", one, "导出", "好。", vec![to_agent("导出代码", "lead", "开发协调")]).await.unwrap();
    follow_up(&lab.ws, &lab.project, one, lab.words("另开：深色模式", "f1")).await.unwrap();
    let before = || (lab.count("SELECT COUNT(*) FROM project_requests"), lab.count("SELECT COUNT(*) FROM project_request_notes"),
        lab.count("SELECT COUNT(*) FROM agent_receipts"));
    let was = before();
    for actor in ["lead", "member"] {
        let refused = split(&lab, actor, one, "好。", json!(1)).await.unwrap_err().to_string();
        assert!(refused.starts_with("not_front_desk"), "{actor}: {refused}");
    }
    let elsewhere = split(&lab, "desk", two, "好。", json!(1)).await.unwrap_err().to_string();
    assert!(elsewhere.starts_with("invalid_input: splitFollowUp names follow-up #1, which R-2 does not have"), "{elsewhere}");
    let later = split(&lab, "desk", one, "好。", json!(2)).await.unwrap_err().to_string();
    assert!(later.contains("follow-up #2, which R-1 does not have"), "{later}");
    let none = split(&lab, "desk", 9, "好。", json!(1)).await.unwrap_err().to_string();
    assert!(none.starts_with("request_not_found"), "{none}");
    for (given, expected) in [(json!(0), "invalid_input: splitFollowUp is 0"), (json!("1"), "invalid_input: splitFollowUp is \"1\"")] {
        let refused = split(&lab, "desk", one, "好。", given.clone()).await.unwrap_err().to_string();
        assert!(refused.starts_with(expected), "{given}: {refused}");
    }
    for (key, value) in [("title", json!("导出")), ("routes", json!([answer("x")])), ("replyTo", json!([1]))] {
        let mut input = json!({"request":"R-1","note":"好。","splitFollowUp":1});
        input[key] = value;
        let refused = lab.ws.collaboration_call(Some("desk"), TOOL, input).await.unwrap_err().to_string();
        assert!(refused.starts_with(&format!("invalid_input: splitFollowUp goes with request and note alone, not {key}")), "{refused}");
    }
    let empty = split(&lab, "desk", one, " ", json!(1)).await.unwrap_err().to_string();
    assert!(empty.starts_with("invalid_input: note is empty"), "{empty}");
    assert_eq!(before(), was, "nothing opened, noted or sent");
    assert!(lab.request(one)["replies"][0]["splitTo"].is_null());
}

// The tool says when and how, within the shortest client's limit; the
// front desk's head for a follow-up says how to open it as its own request.
#[test]
fn the_tool_and_the_follow_up_head_say_how_to_open_a_follow_up_as_its_own_request() {
    let tool = tool_definition();
    let description = tool["description"].as_str().unwrap();
    assert!(description.encode_utf16().count() <= 2048, "{}", description.encode_utf16().count());
    assert!(description.contains("A follow-up the user wants as its own request: request, note, splitFollowUp."), "{description}");
    let field = &tool["inputSchema"]["properties"]["splitFollowUp"];
    assert_eq!((field["type"].clone(), field["minimum"].clone()), (json!("integer"), json!(1)));
    assert!(field["description"].as_str().unwrap().starts_with("Only when the user asks, in follow-up #m of this request, for it to be a request of its own"));
    let head = follow_up_head("w", "Code", "p", 3, 2, Some(&[]));
    assert!(head.contains("Only if the user asks for it as a request of its own: project_route with request R-3, your note and splitFollowUp 2"), "{head}");
}
