//! R-118 with R-124 (YN-298): a note's detail (detail.rs) is no part of how
//! a request stands. An answer route or a reply declared an answer only
//! closes its request on its own whether it carries a detail or not; a reply
//! not so declared waits for the user, once, however often it is sent again
//! with another detail; and what the front desk owes is the same list. No
//! receipt, acceptance entry or pending list repeats a detail. Every name and
//! text here is synthetic.
use super::*;
use crate::project_requests::pending;

const MARK: &str = "SYNTHETIC-DETAIL-4417";

/// A detail with text, two points and a small display-only block, each
/// carrying MARK and `tag`.
fn whole(tag: &str) -> Value {
    json!({"text":format!("全文 {tag} {MARK}"),"points":[
        {"n":2,"title":"CSV","verdict":"yes","text":format!("用得最多 {MARK}")},
        {"n":1,"title":"Excel","verdict":"later","text":format!("下一版 {MARK}")}],
        "ui":{"root":"r","elements":{"r":{"type":"Result","props":{"title":"导出格式","summary":format!("两种 {MARK}")},"children":["m"]},
            "m":{"type":"Metrics","props":{"items":[{"label":"CSV","value":"62%"},{"label":"Excel","value":"38%"}]}}}}})
}

impl Lab {
    /// The front desk's reply to follow-ups `to` of R-n, with `detail`: Core's answer.
    async fn reply_detail(&self, n: i64, note: &str, to: Value, answer_only: bool, detail: Value) -> Value {
        let mut input = json!({"request":format!("R-{n}"),"note":note,"replyTo":to,"detail":detail});
        if answer_only {
            input["answerOnly"] = json!(true);
        }
        self.ws.collaboration_call(Some("desk"), TOOL, input).await.unwrap()
    }

    /// What the front desk owes, as R-n or R-n #m, and the list itself.
    async fn owed_now(&self) -> (Vec<String>, Value) {
        let listed = self.ws.collaboration_call(Some("desk"), pending::TOOL, json!({})).await.unwrap();
        let labels = listed["items"].as_array().unwrap().iter()
            .map(|item| match item["followUp"].as_i64() {
                Some(m) => format!("{} #{m}", item["request"].as_str().unwrap()),
                None => item["request"].as_str().unwrap().to_owned(),
            })
            .collect();
        (labels, listed)
    }
}

/// No answer of Core's repeats a detail.
fn none_repeat(what: &str, read: &Value) {
    assert!(!read.to_string().contains(MARK), "{what} repeats a detail: {read}");
}

// An answer route with a detail closes its request on its own, as one
// without: done, never confirmed in the user's name, nothing in Needs you or
// owed, its acceptance entry free of the detail. Sent again with another
// detail it is the same note: nothing new is delivered, the close keeps its
// time. A question followed up and answered as one, detail and all, closes
// it again; a reply to a change not so declared waits for the user once,
// sent again or not, and a later question answered as one does not close
// over it. Each note keeps the detail it was recorded with.
#[tokio::test]
async fn a_whole_answer_closes_and_waits_as_a_note_alone_does() {
    let lab = lab();
    let n = lab.say("导出用哪种格式？", "m1").await;
    lab.words_reached();
    let call = |detail: Value| json!({"request":format!("R-{n}"),"title":"导出格式","note":"建议 ② CSV，① Excel 下一版。",
        "routes":[answer("一句话能答")],"detail":detail});
    let routed = lab.ws.collaboration_call(Some("desk"), TOOL, call(whole("一"))).await.unwrap();
    assert!(routed.get("notices").is_none(), "everything was kept: {routed}");
    assert_eq!((routed["acceptance"]["closed"].clone(), routed["acceptance"]["autoClosed"]["kind"].clone()), (json!(true), json!("answer")),
        "{routed}");
    none_repeat("project_route", &routed);
    let shown = lab.request(n);
    assert_eq!((shown["state"].clone(), shown["confirmedAt"].clone(), shown["autoClosed"]["kind"].clone()),
        (json!("done"), Value::Null, json!("answer")), "{shown}");
    let closed_at = shown["autoClosed"]["at"].clone();
    assert!(closed_at.is_string());
    assert_eq!(shown["notes"].as_array().unwrap().len(), 1);
    assert!(shown["notes"][0]["detail"]["text"].as_str().unwrap().contains("全文 一"), "{shown}");
    assert_eq!(shown["notes"][0]["detail"]["points"][0]["n"], 1, "by number");
    assert_eq!(lab.requests_in_needs().await, Vec::<i64>::new());
    let (owed, listed) = lab.owed_now().await;
    assert_eq!(owed, Vec::<String>::new());
    none_repeat("project_requests_pending", &listed);

    // The same call with another detail: the same note, which keeps its first detail; nothing new delivered.
    let again = lab.ws.collaboration_call(Some("desk"), TOOL, call(whole("二"))).await.unwrap();
    let notices = again["notices"].as_array().unwrap();
    assert!(notices.len() == 1 && notices[0].as_str().unwrap().starts_with("detail: note #1 says the same"), "{again}");
    assert_eq!(again["acceptance"]["closed"], json!(true), "{again}");
    none_repeat("project_route sent again", &again);
    let shown = lab.request(n);
    assert_eq!(shown["notes"].as_array().unwrap().len(), 1, "no second note");
    assert!(shown["notes"][0]["detail"]["text"].as_str().unwrap().contains("全文 一"), "the first detail is kept");
    assert_eq!((shown["state"].clone(), shown["autoClosed"]["at"].clone()), (json!("done"), closed_at.clone()), "closed as it was");

    // A question as a follow-up: the front desk's, then closed again by its answer as a question alone with a detail.
    lab.follow_with(n, "Excel 什么时候有？", "f1").await;
    assert_ne!(lab.request(n)["state"], json!("done"));
    assert_eq!(lab.requests_in_needs().await, Vec::<i64>::new(), "it waits for the front desk, not the user");
    assert_eq!(lab.owed_now().await.0, vec![format!("R-{n} #1")]);
    let replied = lab.reply_detail(n, "下一版，见 ①。", json!([1]), true, whole("三")).await;
    none_repeat("an answer only", &replied);
    let shown = lab.request(n);
    assert_eq!((shown["state"].clone(), shown["autoClosed"]["kind"].clone()), (json!("done"), json!("answer")), "{shown}");
    assert_ne!(shown["autoClosed"]["at"], closed_at, "closed anew by the new answer");
    assert_eq!((shown["notes"][1]["answerOnly"].clone(), shown["notes"][1]["replyTo"].clone()), (json!(true), json!([1])));
    assert!(shown["notes"][1]["detail"]["text"].as_str().unwrap().contains("全文 三"));
    assert_eq!((lab.requests_in_needs().await, lab.owed_now().await.0), (Vec::<i64>::new(), Vec::<String>::new()));

    // A change asked for, replied to with a detail but not as an answer only: the user's to accept, once.
    lab.follow_with(n, "默认改成 Excel", "f2").await;
    lab.reply_detail(n, "已改，见 ①。", json!([2]), false, whole("四")).await;
    let shown = lab.request(n);
    assert_eq!((shown["state"].clone(), shown["autoClosed"].clone()), (json!("answered"), Value::Null), "{shown}");
    assert_eq!(lab.requests_in_needs().await, vec![n]);
    let again = lab.reply_detail(n, "已改，见 ①。", json!([2]), false, whole("五")).await;
    assert!(again["notices"][0].as_str().unwrap().starts_with("detail: note #3 says the same"), "{again}");
    let shown = lab.request(n);
    assert_eq!(shown["notes"].as_array().unwrap().len(), 3, "no fourth note");
    assert!(shown["notes"][2]["detail"]["text"].as_str().unwrap().contains("全文 四"));
    assert_eq!((shown["state"].clone(), lab.requests_in_needs().await, lab.owed_now().await.0), (json!("answered"), vec![n], Vec::<String>::new()),
        "one item for the user, none owed");

    // A later question answered as one, detail and all, does not close over that reply.
    lab.follow_with(n, "改在哪一页？", "f3").await;
    lab.reply_detail(n, "导出页。", json!([3]), true, json!({"text":format!("在设置下 {MARK}")})).await;
    assert_eq!((lab.request(n)["state"].clone(), lab.requests_in_needs().await), (json!("answered"), vec![n]),
        "a round the user has to accept is not erased by a whole answer either");

    // Confirmed by the user, the request is done as theirs; the notes keep their details.
    let (status, confirmed) = lab.confirm_as_page(n, json!({"workspaceId":lab.workspace})).await;
    assert_eq!(status, StatusCode::OK, "{confirmed}");
    let shown = lab.request(n);
    assert_eq!((shown["state"].clone(), shown["autoClosed"].clone()), (json!("done"), Value::Null));
    assert!(shown["confirmedAt"].is_string());
    let kept: Vec<bool> = shown["notes"].as_array().unwrap().iter().map(|note| note.get("detail").is_some()).collect();
    assert_eq!(kept, [true, true, true, true]);
}
