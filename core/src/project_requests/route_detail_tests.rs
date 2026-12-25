//! R-118 (YN-298, design v3 §5): a front desk note's detail. It is kept with
//! the note, checked against its hard limits (characters, points, numbers,
//! titles, components, bytes), its ui checked by the result validator and
//! display only, its Ask linked to the round the user answers now. Core
//! refuses only what passes a limit or a ui the validator finds invalid; a
//! validator that cannot answer, or an Ask Core cannot link, drops that part
//! and keeps the reply. A note is the same note as before, detail or not:
//! sent again it keeps its first detail and moves nothing on. Only the
//! request's page on Home reads it: no receipt, pending list, task, message or
//! mail repeats it. Every name and text here is synthetic.
use super::*;

/// project_route with `input` by the front desk.
async fn send(lab: &Lab, input: Value) -> Result<Value> {
    lab.ws.collaboration_call(Some("desk"), TOOL, input).await
}

/// An answer alone to follow-ups `to`, with `detail`.
async fn answer_detail(lab: &Lab, n: i64, note: &str, to: Value, answer_only: bool, detail: Value) -> Result<Value> {
    let mut input = json!({"request":format!("R-{n}"),"note":note,"replyTo":to,"detail":detail});
    if answer_only {
        input["answerOnly"] = json!(true);
    }
    send(lab, input).await
}

/// R-n's notes as its page shows them.
fn notes_of(lab: &Lab, n: i64) -> Vec<Value> {
    lab.request(n)["notes"].as_array().unwrap().clone()
}

fn point(n: i64, title: &str, verdict: Option<&str>, text: &str) -> Value {
    let mut point = json!({"n":n,"title":title,"text":text});
    if let Some(verdict) = verdict {
        point["verdict"] = json!(verdict);
    }
    point
}

/// A small display-only block: a Result with Metrics and a Table that asks
/// for selection, which a reply never uses.
fn small_ui() -> Value {
    json!({"root":"r","elements":{
        "r":{"type":"Result","props":{"title":"六项取舍","summary":"建议保留 ①③④⑥。"},"children":["m","t"]},
        "m":{"type":"Metrics","props":{"items":[{"label":"保留","value":"4 项"},{"label":"暂缓","value":"2 项"}]}},
        "t":{"type":"Table","props":{"id":"costs","columns":[{"key":"item","label":"项"},{"key":"cost","label":"开销"}],
            "rows":[{"id":"r1","cells":{"item":"①","cost":"低"}}],"selectable":true}}}})
}

/// A Result with three Text children, `bytes` bytes of compact JSON in all.
fn ui_of_bytes(bytes: usize) -> Value {
    let mut ui = json!({"root":"r","elements":{"r":{"type":"Result","props":{"title":"t","summary":"s"},"children":["a","b","c"]},
        "a":{"type":"Text","props":{"text":"a".repeat(1950)}},"b":{"type":"Text","props":{"text":"b".repeat(1950)}},
        "c":{"type":"Text","props":{"text":""}}}});
    let base = ui.to_string().len();
    ui["elements"]["c"]["props"]["text"] = json!("c".repeat(bytes - base));
    assert_eq!(ui.to_string().len(), bytes);
    ui
}

/// A Result with `count` components in all.
fn ui_of_components(count: usize) -> Value {
    let mut elements = serde_json::Map::new();
    let children: Vec<String> = (1..count).map(|i| format!("t{i}")).collect();
    elements.insert("r".into(), json!({"type":"Result","props":{"title":"t","summary":"s"},"children":children}));
    for child in &children {
        elements.insert(child.clone(), json!({"type":"Text","props":{"text":"x"}}));
    }
    json!({"root":"r","elements":elements})
}

// A note's detail is kept as given and read back on the request's page: its
// text, its points by number with their verdicts, and its ui as the result
// validator accepted it (display defaults filled in, a Table's selection
// taken off). A note without one shows as before, with no detail field. On a
// routing call, an answer route and an answer alone alike.
#[tokio::test]
async fn a_detail_is_kept_with_its_note_and_read_back_on_the_requests_page() {
    let lab = lab();
    let n = lab.say("哪些设置要保留？", "m1").await;
    let detail = json!({"text":"六项里四项建议保留。","ui":small_ui(),"points":[
        point(3, "导出格式", Some("yes"), "用得最多。"), point(1, "主题", Some("yes"), "**低**开销。"),
        point(6, "快捷键", None, "看你习惯。"), point(2, "字号", Some("later"), "下一版再说。")]});
    let answered = send(&lab, json!({"request":"R-1","title":"设置取舍","note":"建议保留 ①③④⑥，② 暂缓。","routes":[answer("只问取舍")],
        "detail":detail})).await.unwrap();
    assert!(answered.get("notices").is_none(), "everything was kept: {answered}");
    let note = &notes_of(&lab, n)[0];
    assert_eq!(note["note"], "建议保留 ①③④⑥，② 暂缓。");
    let shown = &note["detail"];
    assert_eq!(shown["text"], "六项里四项建议保留。");
    assert_eq!(shown["points"].as_array().unwrap().iter().map(|p| p["n"].as_i64().unwrap()).collect::<Vec<_>>(), [1, 2, 3, 6], "by number");
    assert_eq!(shown["points"][0], point(1, "主题", Some("yes"), "**低**开销。"), "Markdown kept as given");
    assert!(shown["points"][3].get("verdict").is_none(), "no verdict given, none kept");
    let table = &shown["ui"]["elements"]["t"]["props"];
    assert_eq!((table.get("selectable"), table["title"].clone()), (None, json!("Table")), "selection off, the default title in: {table}");
    assert!(shown.get("ask").is_none());
    assert_eq!(lab.request(n)["state"], "answered", "a detail changes no state");

    // Without detail, a note is as before; with one on a routing call or an answer alone, the same.
    let plain = lab.say("README 做完了吗", "m2").await;
    lab.route("desk", plain, "README", "做完了。", vec![answer("只问进度")]).await.unwrap();
    assert!(notes_of(&lab, plain)[0].get("detail").is_none(), "{:?}", notes_of(&lab, plain));
    let carded = lab.say("导出 CSV", "m3").await;
    send(&lab, json!({"request":format!("R-{carded}"),"title":"导出","note":"我先做 CSV。","routes":[to_agent("导出代码", "lead", "开发")],
        "detail":{"text":"JSON 下一步。"}})).await.unwrap();
    follow_up(&lab.ws, &lab.project, carded, lab.words("要 JSON 吗？", "f1")).await.unwrap();
    answer_detail(&lab, carded, "要，排在 CSV 后。", json!([1]), false, json!({"points":[point(1, "JSON", Some("later"), "CSV 之后。")]}))
        .await.unwrap();
    let notes = notes_of(&lab, carded);
    assert_eq!((notes[0]["detail"]["text"].clone(), notes[1]["detail"]["points"][0]["verdict"].clone(), notes[1]["replyTo"].clone()),
        (json!("JSON 下一步。"), json!("later"), json!([1])));
}

// Over a hard limit, or malformed, a detail refuses the call whole: no note,
// route or title is recorded. At the limit it is kept.
#[tokio::test]
async fn a_detail_over_a_limit_refuses_the_call_whole() {
    let lab = lab();
    let n = lab.say("长答复", "m1").await;
    let call = |detail: Value| json!({"request":"R-1","title":"长答复","note":"见下。","routes":[answer("只问")],"detail":detail});
    let points = |count: i64| (1..=count).map(|i| point(i, &format!("第 {i} 项"), None, "说明。")).collect::<Vec<_>>();
    // 3000 characters in all: text, and each point's title and text.
    let titled = point(1, "标题", None, "说明");
    let chars = |extra: usize| json!({"text":"长".repeat(3000 - 4 + extra),"points":[titled.clone()]});
    for (detail, expected) in [
        (chars(1), "invalid_input: detail is 3001 characters; at most 3000: deliver it as a report"),
        (json!({"points":points(13)}), "invalid_input: detail.points has 1 to 12 points, not 13"),
        (json!({"points":[]}), "invalid_input: detail.points has 1 to 12 points, not 0"),
        (json!({"points":[point(2, "甲", None, "x"), point(2, "乙", None, "y")]}), "invalid_input: detail.points numbers two points 2"),
        (json!({"points":[point(0, "甲", None, "x")]}), "invalid_input: detail.points[0].n is the number"),
        (json!({"points":[point(21, "甲", None, "x")]}), "invalid_input: detail.points[0].n is the number"),
        (json!({"points":[{"n":1.5,"title":"甲","text":"x"}]}), "invalid_input: detail.points[0].n is the number"),
        (json!({"points":[point(1, &"题".repeat(121), None, "x")]}), "invalid_input: detail.points[0].title is 121 characters; at most 120"),
        (json!({"points":[point(1, " ", None, "x")]}), "invalid_input: detail.points[0].title is required"),
        (json!({"points":[point(1, "甲", Some("maybe"), "x")]}), "invalid_input: detail.points[0].verdict is \"maybe\""),
        (json!({"points":[point(1, "甲", None, "  ")]}), "invalid_input: detail.points[0].text is required"),
        (json!({"points":[{"n":1,"title":"甲","text":"x","why":"y"}]}), "invalid_input: detail.points[0].why is not a field"),
        (json!({"text":"x","summary":"y"}), "invalid_input: detail.summary is not a field"),
        (json!({}), "invalid_input: detail has no text, points or ui"),
        (json!({"text":"   ","ask":"yn-1/pick"}), "invalid_input: detail has no text, points or ui"),
        (json!("全文"), "invalid_input: detail is an object"),
        (json!({"text":"x","ask":""}), "invalid_input: detail.ask is the key of an Ask"),
        (json!({"ui":ui_of_components(13)}), "invalid_input: detail.ui has 13 components; at most 12"),
        (json!({"ui":ui_of_bytes(6001)}), "invalid_input: detail.ui is 6001 bytes of compact JSON; at most 6000"),
        (json!({"ui":{"root":"r","elements":{"r":{"type":"Result","props":{"title":"t","summary":"s"},"children":["go"]},
            "go":{"type":"Continue","props":{"label":"继续","instruction":"做"}}}}}),
            "invalid_input: detail.ui only displays; forms, choices and status changes go to a Home Ask"),
        (json!({"ui":{"root":"r","elements":{"r":{"type":"Result","props":{"title":"t","summary":"s"},"children":["x"]},
            "x":{"type":"Calc","props":{}}}}}), "invalid_input: detail.ui.elements.x.type is Calc, which a reply's block does not show"),
        (json!({"ui":[]}), "invalid_input: detail.ui is a yuzuno-ui spec"),
    ] {
        let refused = send(&lab, call(detail.clone())).await.unwrap_err().to_string();
        assert!(refused.starts_with(expected), "{detail}: {refused}");
        assert!(refused.ends_with("Nothing was routed"), "{refused}");
    }
    // The result validator's own checks, by path.
    let rooted = json!({"ui":{"root":"m","elements":{"m":{"type":"Metrics","props":{"items":[{"label":"a","value":"1"}]}}}}});
    let refused = send(&lab, call(rooted)).await.unwrap_err().to_string();
    assert!(refused.starts_with("invalid_input: detail.ui is no valid yuzuno-ui block") && refused.contains("detail.ui.root: "), "{refused}");
    let unused = json!({"ui":{"root":"r","elements":{"r":{"type":"Result","props":{"title":"t","summary":"s"}},
        "lost":{"type":"Text","props":{"text":"x"}}}}});
    assert!(send(&lab, call(unused)).await.unwrap_err().to_string().contains("detail.ui.elements: "));
    assert_eq!(lab.count("SELECT COUNT(*) FROM project_request_notes"), 0, "no note");
    assert_eq!(lab.count("SELECT COUNT(*) FROM project_routes"), 0, "no route");
    assert_eq!(lab.request(n)["title"], Value::Null);
    // At each limit: kept.
    send(&lab, call(json!({"text":"长".repeat(2996),"points":[titled.clone()]}))).await.unwrap();
    let mut twelve = points(12);
    twelve[11]["n"] = json!(20);
    let mut at_limit = call(json!({"points":twelve,"ui":ui_of_bytes(6000)}));
    at_limit["note"] = json!("十二项。");
    send(&lab, at_limit).await.unwrap();
    let mut twelve_parts = call(json!({"ui":ui_of_components(12)}));
    twelve_parts["note"] = json!("十二个组件。");
    send(&lab, twelve_parts).await.unwrap();
    let notes = notes_of(&lab, n);
    assert_eq!(notes.len(), 3, "{notes:?}");
    assert_eq!((notes[1]["detail"]["points"].as_array().unwrap().len(), notes[1]["detail"]["points"][11]["n"].clone()), (12, json!(20)));
    assert_eq!(notes[2]["detail"]["ui"]["elements"].as_object().unwrap().len(), 12);
}

// A validator that cannot answer is no fault of the front desk's: the reply
// is kept, its ui left out, and the answer says so; a detail of ui alone
// leaves the note alone. A detail without ui waits for no validator.
#[tokio::test]
async fn without_a_validator_the_reply_and_its_text_are_kept_and_the_ui_is_dropped() {
    let mut lab = lab();
    Arc::get_mut(&mut lab.ws).expect("no other holder yet").results =
        Arc::new(crate::results::Validator::new(None, "node".into()));
    let n = lab.say("对比一下", "m1").await;
    let answered = send(&lab, json!({"request":"R-1","title":"对比","note":"A 更快，见下。","routes":[answer("只问")],
        "detail":{"text":"A 快一倍。","ui":small_ui()}})).await.unwrap();
    let notices = answered["notices"].as_array().unwrap();
    assert_eq!(notices.len(), 1, "{answered}");
    let notice = notices[0].as_str().unwrap();
    assert!(notice.starts_with("detail.ui dropped: the result validator could not check it (")
        && notice.ends_with("the note and the rest of detail are kept"), "{notice}");
    let note = &notes_of(&lab, n)[0];
    assert_eq!(note["detail"], json!({"text":"A 快一倍。"}), "{note}");
    let alone = send(&lab, json!({"request":"R-1","title":"对比","note":"图见上。","routes":[answer("只问")],"detail":{"ui":small_ui()}}))
        .await.unwrap();
    assert!(alone["notices"][0].as_str().unwrap().ends_with("the note is kept without detail"), "{alone}");
    let notes = notes_of(&lab, n);
    assert_eq!((notes.len(), notes[1]["note"].clone(), notes[1].get("detail")), (2, json!("图见上。"), None));
    // Text and points alone need no validator.
    let text = send(&lab, json!({"request":"R-1","title":"对比","note":"补充。","routes":[answer("只问")],
        "detail":{"points":[point(1, "甲", Some("yes"), "好。")]}})).await.unwrap();
    assert!(text.get("notices").is_none(), "{text}");
    assert_eq!(notes_of(&lab, n)[2]["detail"]["points"][0]["n"], 1);
}

/// The user's answer to `key` reached its owner: the live Ask is replied in
/// its round, as Home marks it once a reply is delivered (project_brief
/// sections.rs `mark_replied_form`; the Lab's Agents run no session, so a
/// reply sent here would stay queued and mark nothing).
fn user_answers(lab: &Lab, key: &str) {
    let marked = lab.ws.store.db.write().unwrap().execute(
        "UPDATE project_brief_sections SET ask_state='replied',replied_at=?3,reply_text='A'
         WHERE project_id=?1 AND key=?2 AND live=1 AND ask_state='open'",
        params![lab.project, key, "2026-12-23T00:00:00Z"]).unwrap();
    assert_eq!(marked, 1, "{key} is open");
}

/// The live section `key`'s identity on Home.
fn identity(lab: &Lab, key: &str) -> i64 {
    lab.ws.store.db.read().unwrap().query_row(
        "SELECT COALESCE(lineage,seq) FROM project_brief_sections WHERE project_id=?1 AND key=?2 AND live=1",
        params![lab.project, key], |r| r.get(0)).unwrap()
}

fn pick_ask(key: &str, task: &str, title: &str, question: &str) -> Value {
    json!({"op":"put","key":key,"kind":"ask","title":title,"body":{"root":"body","elements":{"body":{"type":"BriefBody","props":{},
        "children":["t"]},"t":{"type":"Markdown","props":{"text":"两种做法"}}}},
        "ask":{"question":question,"reply":{"options":[{"id":"a","label":"A"},{"id":"b","label":"B"}]}},"task":task})
}

// detail.ask links an Ask on one of the request's own cards, live and not
// resolved, in the round the user answers now; the page reads where that
// round stands: open, replied, resolved, asked again in a newer round, or
// gone. Past its round a link keeps its own round's title and start, so an
// earlier reply never reads as one to the newer question, nor as resolved
// when that one is. It never reads as needing no decision. An Ask of another
// request's card, an unknown key or a resolved Ask is not linked: the reply
// is kept, and the answer says why.
#[tokio::test]
async fn an_ask_is_linked_in_its_round_and_never_across_requests() {
    let lab = lab();
    let n = lab.say("导出用哪种格式？", "m1").await;
    lab.words_reached();
    let code = lab.route("desk", n, "导出", "我来安排。", vec![to_agent("导出代码", "lead", "开发")]).await.unwrap()["routes"][0]["task"]
        .as_str().unwrap().to_owned();
    let pick = format!("{}/pick", code.to_lowercase());
    lab.brief("lead", pick_ask(&pick, &code, "选一种", "选哪种？")).await;
    let other = lab.say("设置页排版", "m2").await;
    lab.words_reached();
    let elsewhere = lab.route("desk", other, "排版", "我来。", vec![to_agent("排版", "lead", "开发")]).await.unwrap()["routes"][0]["task"]
        .as_str().unwrap().to_owned();
    let theirs = format!("{}/pick", elsewhere.to_lowercase());
    lab.brief("lead", pick_ask(&theirs, &elsewhere, "选一种", "排哪种？")).await;
    follow_up(&lab.ws, &lab.project, n, lab.words("各有什么代价？", "f1")).await.unwrap();
    lab.words_reached();
    let linked = |ask: &str| json!({"points":[point(1, "CSV", Some("yes"), "通用。"), point(2, "JSON", None, "嵌套好。")],"ask":ask});
    let answered = answer_detail(&lab, n, "建议 ①，在提问里选。", json!([1]), false, linked(&pick)).await.unwrap();
    assert!(answered.get("notices").is_none(), "{answered}");
    let link = |note: usize| notes_of(&lab, n)[note]["detail"]["ask"].clone();
    let section = identity(&lab, &pick);
    let since = link(1)["since"].clone();
    assert!(since.is_string(), "{since}");
    assert_eq!(link(1), json!({"key":pick,"sectionId":section,"since":since,"title":"选一种","state":"open"}));
    // Its round's start is the Ask's line on the page, which Home matches it by.
    let line = lab.request(n)["lines"].as_array().unwrap().iter().find(|line| line["kind"] == "ask").cloned().unwrap();
    assert_eq!((line["sectionId"].clone(), line["at"].clone()), (json!(section), since.clone()));
    // Another request's Ask, a key no card has: the reply kept without a link.
    for (ask, said) in [(theirs.as_str(), format!("{theirs} is no Ask on R-{n}'s cards")), ("nobody/pick", format!("nobody/pick is no Ask on R-{n}'s cards"))] {
        let note = format!("另一条 {ask}");
        let dropped = answer_detail(&lab, n, &note, json!([1]), false, linked(ask)).await.unwrap();
        assert_eq!(dropped["notices"], json!([format!("detail.ask dropped: {said}; open it under one of their cards first, then link it")]),
            "{dropped}");
        let kept = notes_of(&lab, n).last().unwrap().clone();
        assert_eq!((kept["note"].as_str(), kept["detail"].get("ask"), kept["detail"]["points"].as_array().map(Vec::len)), (Some(note.as_str()), None, Some(2)));
    }
    // Answered on Home: the link reads replied.
    user_answers(&lab, &pick);
    assert_eq!(link(1)["state"], "replied");
    // Asked again under another title, a new round: the old link is no answer to it and keeps its own title and start;
    // a new note links the new round.
    lab.brief("lead", pick_ask(&pick, &code, "改选一种", "改成三选一，选哪种？")).await;
    assert_eq!(identity(&lab, &pick), section, "the same Ask on Home");
    let old = json!({"key":pick,"sectionId":section,"since":since,"title":"选一种","state":"reasked"});
    assert_eq!(link(1), old);
    answer_detail(&lab, n, "新一轮在提问里。", json!([1]), false, linked(&pick)).await.unwrap();
    let newest = notes_of(&lab, n).len() - 1;
    let renewed = link(newest)["since"].clone();
    assert_ne!(renewed, since, "a round of its own");
    assert_eq!(link(newest), json!({"key":pick,"sectionId":section,"since":renewed,"title":"改选一种","state":"open"}));
    // The new round answered, then resolved: the new link reads it, the old one stays its own round's.
    user_answers(&lab, &pick);
    assert_eq!((link(1), link(newest)["state"].clone()), (old.clone(), json!("replied")));
    lab.brief("lead", json!({"op":"resolve","key":pick})).await;
    assert_eq!((link(1), link(newest)["state"].clone(), link(newest)["title"].clone()), (old.clone(), json!("resolved"), json!("改选一种")));
    let late = answer_detail(&lab, n, "已经定了。", json!([1]), false, linked(&pick)).await.unwrap();
    assert_eq!(late["notices"], json!([format!("detail.ask dropped: {pick} is resolved; link an Ask the user still answers, or leave ask out")]));
    // No longer kept on Home: gone, never "no decision needed"; each with the title and start it was linked with.
    lab.ws.store.db.write().unwrap().execute("DELETE FROM project_brief_sections WHERE project_id=?1 AND key=?2", params![lab.project, pick])
        .unwrap();
    assert_eq!(link(1), json!({"key":pick,"sectionId":section,"since":since,"title":"选一种","state":"gone"}));
    assert_eq!(link(newest), json!({"key":pick,"sectionId":section,"since":renewed,"title":"改选一种","state":"gone"}));
}

// A card routed to several requests shows its Asks under the first of them
// only (progress.rs show): a later request's reply cannot link one, so it
// never offers a question its page does not show. An Ask history keeps,
// answered before its task ended, is no way in either. A link kept while the
// Ask was live still reads where its round stands. Each time the reply is
// kept, and the answer says why.
#[tokio::test]
async fn an_ask_is_linked_only_where_its_request_shows_it_and_while_it_is_live() {
    let lab = lab();
    let first = lab.say("导出 CSV", "m1").await;
    lab.words_reached();
    let code = lab.route("desk", first, "导出", "我来安排。", vec![to_agent("导出代码", "lead", "开发")]).await.unwrap()["routes"][0]["task"]
        .as_str().unwrap().to_owned();
    let pick = format!("{}/pick", code.to_lowercase());
    lab.brief("lead", pick_ask(&pick, &code, "选一种", "选哪种？")).await;
    let second = lab.say("导出也要 JSON", "m2").await;
    lab.words_reached();
    lab.route("desk", second, "导出 JSON", "并进去。", vec![join(&code.to_lowercase(), "同一件事")]).await.unwrap();
    let asks = |n: i64| lab.request(n)["lines"].as_array().unwrap().iter().filter(|line| line["kind"] == "ask").count();
    assert_eq!((asks(first), asks(second)), (1, 0), "the shared card's Ask shows under R-{first} only");
    let linked = |ask: &str| json!({"text":"两种都能做。","ask":ask});
    let last = |n: i64| notes_of(&lab, n).last().unwrap()["detail"].clone();
    // The later request: its reply is kept, with no link.
    follow_up(&lab.ws, &lab.project, second, lab.words("JSON 选哪种？", "f1")).await.unwrap();
    lab.words_reached();
    let dropped = answer_detail(&lab, second, "在 R-1 的提问里选。", json!([1]), false, linked(&pick)).await.unwrap();
    assert_eq!(dropped["notices"], json!([format!("detail.ask dropped: {pick} is shown under an earlier request that shares its card, \
        not under R-{second}; answer there, or leave ask out")]), "{dropped}");
    assert_eq!(last(second), json!({"text":"两种都能做。"}));
    // The request that shows it links it.
    follow_up(&lab.ws, &lab.project, first, lab.words("CSV 选哪种？", "f2")).await.unwrap();
    lab.words_reached();
    let kept = answer_detail(&lab, first, "在提问里选。", json!([1]), false, linked(&pick)).await.unwrap();
    assert!(kept.get("notices").is_none(), "{kept}");
    assert_eq!(last(first)["ask"]["state"], "open");
    // Answered, then its task ended: the Ask leaves for history, answered. The kept link reads its round, replied.
    user_answers(&lab, &pick);
    lab.end(&code, "done");
    assert_eq!(lab.count(&format!("SELECT COUNT(*) FROM project_brief_sections WHERE key='{pick}' AND live=1")), 0, "archived");
    assert_eq!((last(first)["ask"]["state"].clone(), last(first)["ask"]["title"].clone()), (json!("replied"), json!("选一种")));
    // A new link to it is dropped: history is no way in.
    follow_up(&lab.ws, &lab.project, first, lab.words("还能改吗？", "f3")).await.unwrap();
    lab.words_reached();
    let late = answer_detail(&lab, first, "已经定了。", json!([2]), false, linked(&pick)).await.unwrap();
    assert_eq!(late["notices"], json!([format!("detail.ask dropped: {pick} is no longer live on Home: it was answered and its task \
        ended; link an Ask the user still answers, or leave ask out")]), "{late}");
    assert_eq!(last(first), json!({"text":"两种都能做。"}));
}

// A note is the same note as before whatever its detail says (R-45's
// sameness: author, words, replyTo, answerOnly): sent again with the same
// detail it records nothing and says nothing; with another detail, it keeps
// the first and says so; with none, it keeps the first. Nothing moves on:
// the request's state, delivery and acceptance are those of the same calls
// without detail, answerOnly included.
#[tokio::test]
async fn sent_again_a_note_keeps_its_first_detail_and_moves_nothing_on() {
    let lab = lab();
    let first = json!({"text":"第一版。","points":[point(1, "甲", Some("yes"), "好。")]});
    let other = json!({"text":"第二版。"});
    // Twin requests, the same calls, one with detail.
    let mut twins = vec![];
    for (id, with) in [("m1", false), ("m2", true)] {
        let n = lab.say("导出 CSV", id).await;
        lab.words_reached();
        let key = lab.route("desk", n, "导出", "我来。", vec![to_agent(&format!("导出 {id}"), "desk", "自接")]).await.unwrap()["routes"][0]["task"]
            .as_str().unwrap().to_owned();
        lab.turn_in("desk", &key, &format!("r-{id}"), "review");
        let delivered = lab.request(n)["deliveredAt"].clone();
        follow_up(&lab.ws, &lab.project, n, lab.words("为什么没提醒我？", &format!("f-{id}"))).await.unwrap();
        lab.words_reached();
        assert_eq!(lab.request(n)["reopenedBy"], json!(1));
        twins.push((n, with, delivered));
    }
    let mut answers = vec![];
    for (n, with, delivered) in &twins {
        let detail = if *with { first.clone() } else { Value::Null };
        let answered = answer_detail(&lab, *n, "通知类默认关闭。", json!([1]), true, detail.clone()).await.unwrap();
        assert!(answered.get("notices").is_none(), "{answered}");
        // As without detail: the delivery before #1 is the user's again, same time.
        let acceptance = &answered["acceptance"];
        assert_eq!((acceptance["acceptable"].clone(), acceptance["deliveredAt"].clone()), (json!(true), delivered.clone()), "{answered}");
        let again = answer_detail(&lab, *n, "通知类默认关闭。", json!([1]), true, detail).await.unwrap();
        assert!(again.get("notices").is_none(), "the same again says nothing: {again}");
        assert_eq!(again["acceptance"], answered["acceptance"], "sent again: the same");
        let shown = lab.request(*n);
        assert_eq!((shown["deliveredAt"].clone(), shown["reopenedBy"].clone(), shown["state"].clone()), (delivered.clone(), Value::Null, json!("ended")));
        answers.push(answered["acceptance"].clone());
    }
    assert_eq!(lab.accepting().await, vec![twins[0].0, twins[1].0], "both the user's again, detail or not");
    let n = twins[1].0;
    let count = notes_of(&lab, n).len();
    // Another detail: kept as first written, and said.
    let changed = answer_detail(&lab, n, "通知类默认关闭。", json!([1]), true, other.clone()).await.unwrap();
    let notice = changed["notices"][0].as_str().unwrap();
    assert!(notice.starts_with(&format!("detail: note #{count} says the same and was recorded first with its own detail")), "{notice}");
    assert_eq!(changed["acceptance"], answers[1], "nothing moved on");
    // None: kept, nothing said.
    let none = send(&lab, json!({"request":format!("R-{n}"),"note":"通知类默认关闭。","replyTo":[1],"answerOnly":true})).await.unwrap();
    assert!(none.get("notices").is_none(), "{none}");
    let notes = notes_of(&lab, n);
    assert_eq!((notes.len(), notes[count - 1]["detail"].clone()), (count, first.clone()), "one note, its first detail");
    // A note naming no follow-up said again: no new note, as before, with its first detail; on a note first written without one, too.
    let routed = |detail: &Value| json!({"request":format!("R-{n}"),"title":"导出","note":"补充说明。",
        "routes":[to_agent("导出 m2", "desk", "自接")],"detail":detail});
    send(&lab, routed(&first)).await.unwrap();
    let again = send(&lab, routed(&other)).await.unwrap();
    assert!(again["notices"][0].as_str().unwrap().starts_with(&format!("detail: note #{} says the same", count + 1)), "{again}");
    let plain_n = twins[0].0;
    let plain_count = notes_of(&lab, plain_n).len();
    let late = answer_detail(&lab, plain_n, "通知类默认关闭。", json!([1]), true, first.clone()).await.unwrap();
    assert!(late["notices"][0].as_str().unwrap().ends_with("recorded first with none, and a recorded note never changes, so it keeps that; \
        write a new note to answer anew"), "{late}");
    assert_eq!((notes_of(&lab, plain_n).len(), notes_of(&lab, plain_n)[plain_count - 1].get("detail")), (plain_count, None));
    assert_eq!(notes_of(&lab, n).len(), count + 1);
}

// Only the request's page on Home reads a detail. The answer to the call,
// the pending list (whole, and one request), a follow-up's message to the
// front desk, every mail and message, the card's task and the Brief never
// repeat it; the page does.
#[tokio::test]
async fn only_the_requests_page_reads_a_detail() {
    let lab = lab();
    const MARK: &str = "SYNTHETIC-DETAIL-7781";
    let n = lab.say("导出用哪种格式？", "m1").await;
    lab.words_reached();
    let routed = send(&lab, json!({"request":"R-1","title":"导出","note":"我来安排。","routes":[to_agent("导出代码", "lead", "开发")],
        "detail":{"text":format!("全文 {MARK}"),"points":[point(1, "CSV", Some("yes"), &format!("理由 {MARK}"))]}})).await.unwrap();
    let code = routed["routes"][0]["task"].as_str().unwrap().to_owned();
    follow_up(&lab.ws, &lab.project, n, lab.words("JSON 呢？", "f1")).await.unwrap();
    lab.words_reached();
    let replied = answer_detail(&lab, n, "JSON 也做。", json!([1]), false, json!({"text":format!("细节 {MARK}")})).await.unwrap();
    follow_up(&lab.ws, &lab.project, n, lab.words("那 XML 呢？", "f2")).await.unwrap();
    let pending = lab.ws.collaboration_call(Some("desk"), "project_requests_pending", json!({})).await.unwrap();
    let one = lab.ws.collaboration_call(Some("desk"), "project_requests_pending", json!({"request":"R-1"})).await.unwrap();
    let task = lab.ws.collaboration_call(Some("lead"), "task_get", json!({"taskId":code,"view":"full"})).await.unwrap();
    let brief = lab.ws.collaboration_call(Some("desk"), "brief_get", json!({})).await.unwrap();
    for (what, read) in [("routed", &routed), ("replied", &replied), ("pending", &pending), ("pending R-1", &one), ("task_get", &task),
        ("brief_get", &brief)] {
        assert!(!read.to_string().contains(MARK), "{what} repeats a detail: {read}");
    }
    let follow = lab.receipt("desk", "f2").unwrap().input.text;
    assert!(follow.starts_with("Follow-up #2 to R-1") && !follow.contains(MARK), "{follow}");
    for table in ["collaboration_messages", "agent_receipts"] {
        assert_eq!(lab.count(&format!("SELECT COUNT(*) FROM {table} WHERE data LIKE '%{MARK}%'")), 0, "{table}");
    }
    let page = lab.request(n);
    assert!(page["notes"][0]["detail"]["text"].as_str().unwrap().contains(MARK) && page["notes"][1]["detail"]["text"].as_str().unwrap().contains(MARK));
    // A split goes with request and note alone.
    let split = send(&lab, json!({"request":"R-1","note":"单独做。","splitFollowUp":2,"detail":{"text":"x"}})).await.unwrap_err().to_string();
    assert!(split.starts_with("invalid_input: splitFollowUp goes with request and note alone, not detail"), "{split}");
}

// A Core from before R-118 kept notes with no detail column: opened by this
// one, the column is added once, however often it opens, and each of those
// notes reads as a note alone. A detail written then survives the next open.
#[tokio::test]
async fn notes_from_before_detail_read_as_notes_alone_and_opening_again_keeps_them() {
    let lab = lab();
    let n = lab.say("README 做完了吗", "m1").await;
    lab.route("desk", n, "README 进度", "做完了。", vec![answer("只问进度")]).await.unwrap();
    {
        let db = lab.ws.store.db.write().unwrap();
        db.execute_batch("ALTER TABLE project_request_notes DROP COLUMN detail").unwrap();
        crate::project_requests::routes::migrate(&db).unwrap();
        crate::project_requests::routes::migrate(&db).unwrap();
    }
    let notes = notes_of(&lab, n);
    assert_eq!((notes.len(), notes[0].get("detail")), (1, None));
    follow_up(&lab.ws, &lab.project, n, lab.words("英文版呢？", "f1")).await.unwrap();
    answer_detail(&lab, n, "英文版下周。", json!([1]), false, json!({"text":"先做中文。"})).await.unwrap();
    crate::project_requests::routes::migrate(&lab.ws.store.db.write().unwrap()).unwrap();
    let notes = notes_of(&lab, n);
    assert_eq!((notes[0].get("detail"), notes[1]["detail"].clone()), (None, json!({"text":"先做中文。"})));
    // A detail that cannot be read leaves its note a note alone; the page still reads.
    lab.ws.store.db.write().unwrap().execute("UPDATE project_request_notes SET detail='not json' WHERE n=2", []).unwrap();
    let notes = notes_of(&lab, n);
    assert_eq!((notes[1]["note"].clone(), notes[1].get("detail")), (json!("英文版下周。"), None));
}

// The tool's description is unchanged in length budget; detail's rules are
// its own, with the limits Core checks; the components it names are the
// contract's display components, and those it refuses the parts that act.
#[test]
fn the_tool_definition_offers_detail_with_the_limits_core_checks() {
    let tool = tool_definition();
    assert!(tool["description"].as_str().unwrap().encode_utf16().count() <= crate::results::max_description_length());
    let detail = &tool["inputSchema"]["properties"]["detail"];
    assert_eq!(detail["additionalProperties"], false);
    assert_eq!((detail["properties"]["points"]["maxItems"].clone(), detail["properties"]["points"]["items"]["properties"]["n"]["maximum"].clone()),
        (json!(12), json!(20)));
    assert_eq!(detail["properties"]["points"]["items"]["properties"]["verdict"]["enum"], json!(["yes", "later", "no"]));
    let said = detail.to_string();
    for limit in ["3000 characters", "12 components", "6000 bytes"] {
        assert!(said.contains(limit), "{limit}: {said}");
    }
    // The schema an Agent's tool list carries for it (R-118 cost note), printed for the measurement.
    println!("R118 detail schema: {} bytes, {} UTF-16 units", said.len(), said.encode_utf16().count());
    let contract = include_str!("../../../web/src/intelligent-ui/contract.ts");
    let listed = |name: &str| {
        let line = contract.lines().find(|line| line.starts_with(&format!("export const {name} = ["))).unwrap();
        line.split('[').nth(1).unwrap().split(']').next().unwrap().split(',').map(|item| item.trim().trim_matches('"').to_owned()).collect::<Vec<_>>()
    };
    assert_eq!(listed("FENCE_COMPONENTS"), crate::project_requests::detail::DISPLAY, "the display components, as the contract lists them");
    assert_eq!(listed("ACT_COMPONENTS"), crate::project_requests::detail::ACT, "the parts that act, as the contract lists them");
}

#[path = "route_detail_round_tests.rs"]
mod route_detail_round_tests;
