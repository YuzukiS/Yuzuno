//! R-118 (YN-298, review 16021): Home's Ask says the round it is in
//! (`ask.since`): the value, read from the same row, that the request's Ask
//! line has as `at` and a whole answer's link has as `since`. Each is read
//! here as the user's page reads it, at its own moment: the requests
//! (`GET /api/projects/{id}/requests`) and Home (`GET /api/home`, its History
//! index, its compact form with a page of the tasks' History, and entries
//! read whole). An edit, the same put again or the user's reply keeps the
//! round; a put that asks anew starts one, under the same title too; a row
//! from before Core recorded rounds reads as it changed last, the same in
//! each read. `ask.round` and the rest of a section are as before. Every
//! name and text here is synthetic.
//!
//! With `YUZUNO_R118_READS` set to a folder, each test keeps the reads it
//! checks there (`<name>.json`), with what the page should make of them, so
//! the page's own `detailAsk` can be run on them (web tools).
use super::*;

/// One GET of the user's page, as the browser sends it: its JSON answer.
async fn get(app: axum::Router, uri: &str, headers: &[(&str, &str)]) -> Value {
    let mut request = HttpRequest::builder().uri(uri);
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let answer = app.oneshot(request.body(Body::empty()).unwrap()).await.unwrap();
    assert_eq!(answer.status(), StatusCode::OK, "{uri}");
    serde_json::from_slice(&axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap()).unwrap()
}

/// What the page reads at one moment: the Project's requests and Home.
#[derive(Clone)]
struct Read {
    requests: Value,
    home: Value,
}

impl Lab {
    async fn requests_now(&self) -> Value {
        get(crate::project_requests::router().with_state(self.ws.clone()), &format!("/api/projects/{}/requests", self.project), &[]).await
    }

    async fn home_now(&self, headers: &[(&str, &str)]) -> Value {
        get(crate::project_brief::router().with_state(self.ws.clone()), "/api/home", headers).await
    }

    /// The requests, then Home whole, as one page load reads them.
    async fn read(&self) -> Read {
        Read { requests: self.requests_now().await, home: self.home_now(&[]).await }
    }

    /// A page of History the compact Home reads for these tasks' cards (ProjectHome `bound`).
    async fn bound_history(&self, tasks: &str) -> Value {
        get(crate::project_brief::router().with_state(self.ws.clone()),
            &format!("/api/projects/{}/brief/history/page?bound=true&tasks={tasks}", self.project), &[]).await
    }

    /// History entries read whole (`?entries=<id>:<version>`).
    async fn history_whole(&self, id: i64, version: i64) -> Value {
        get(crate::project_brief::router().with_state(self.ws.clone()),
            &format!("/api/projects/{}/brief/history?entries={id}:{version}", self.project), &[]).await
    }
}

impl Read {
    fn request(&self, n: i64) -> &Value {
        self.requests["requests"].as_array().unwrap().iter().find(|request| request["n"] == n).unwrap()
    }

    /// R-`n`'s Ask line of `key`.
    fn line(&self, n: i64, key: &str) -> Value {
        let lines = self.request(n)["lines"].as_array().unwrap();
        lines.iter().find(|line| line["kind"] == "ask" && line["key"] == key).cloned().unwrap_or_else(|| panic!("no line {key}: {lines:?}"))
    }

    /// The link of R-`n`'s newest note.
    fn link(&self, n: i64) -> Value {
        self.request(n)["notes"].as_array().unwrap().last().unwrap()["detail"]["ask"].clone()
    }

    /// Every section Home shows the Project's requests from (ProjectHome `all`).
    fn sections(&self) -> Vec<Value> {
        shown(&self.home)
    }

    /// The section Home shows under `key` with an ask: the live one, else History's newest.
    fn ask(&self, key: &str) -> Value {
        let sections = self.sections();
        let under = || sections.iter().filter(|section| section["key"] == key && section["ask"].is_object());
        under().find(|section| section["history"] == false).or_else(|| under().next()).cloned()
            .unwrap_or_else(|| panic!("Home shows no ask {key}"))
    }
}

/// A Home read's sections for its one Project: its leads', its team's and History's.
fn shown(home: &Value) -> Vec<Value> {
    let brief = &home["projects"][0]["brief"];
    ["sections", "teamSections", "history"].iter().flat_map(|part| brief[*part].as_array().cloned().unwrap_or_default()).collect()
}

/// The round a section's ask shows: where it is from and when it began.
fn round_of(section: &Value) -> (Value, Value) {
    (section["id"].clone(), section["ask"]["since"].clone())
}

/// The round a request's line or a link names.
fn named(line: &Value, at: &str) -> (Value, Value) {
    (line["sectionId"].clone(), line[at].clone())
}

/// The user answered `key` with `text`, as Home marks a reply once delivered (route_detail_tests `user_answers`).
fn answers(lab: &Lab, key: &str, text: &str) {
    let marked = lab.ws.store.db.write().unwrap().execute(
        "UPDATE project_brief_sections SET ask_state='replied',replied_at=?3,reply_text=?4
         WHERE project_id=?1 AND key=?2 AND live=1 AND ask_state='open'",
        params![lab.project, key, crate::model::now(), text]).unwrap();
    assert_eq!(marked, 1, "{key} is open");
}

/// Keeps what the page reads, when asked to (YUZUNO_R118_READS): the
/// requests from `requests`, Home from `home`, the History pages a compact
/// Home adds, and what the page should make of R-`n`'s newest note's link.
fn keep(name: &str, n: i64, requests: &Read, home: &Read, pages: Option<&Value>, expect: Value) {
    let Ok(folder) = std::env::var("YUZUNO_R118_READS") else { return };
    let kept = json!({"n":n,"requests":requests.requests,"home":home.home,"historyPages":pages.map(|page| page["entries"].clone()),
        "expect":expect});
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(std::path::Path::new(&folder).join(format!("{name}.json")), serde_json::to_vec_pretty(&kept).unwrap()).unwrap();
}

/// A request routed to a card of Lead's, an Ask `pick` on it, and a follow-up
/// answered with a whole answer that links it: (n, task, key).
async fn linked_ask(lab: &Lab, title: &str) -> (i64, String, String) {
    let n = lab.say("导出用哪种格式？", "m1").await;
    lab.words_reached();
    let code = lab.route("desk", n, "导出", "我来安排。", vec![to_agent("导出代码", "lead", "开发")]).await.unwrap()["routes"][0]["task"]
        .as_str().unwrap().to_owned();
    let pick = format!("{}/pick", code.to_lowercase());
    lab.brief("lead", pick_ask(&pick, &code, title, "选哪种？")).await;
    follow_up(&lab.ws, &lab.project, n, lab.words("各有什么代价？", "f1")).await.unwrap();
    lab.words_reached();
    let answered = answer_detail(lab, n, "建议 ①，在提问里选。", json!([1]), false, json!({"text":"CSV 通用。","ask":pick})).await.unwrap();
    assert!(answered.get("notices").is_none(), "{answered}");
    (n, code, pick)
}

// An Ask's round, read by the page at each step: Home's id and since are the
// request line's sectionId and at, and the link's sectionId and since, in
// one read; Needs you lists it from the same value. The same put again, an
// edit of its words and the user's reply keep the round (since and
// ask.round), while its version and updatedAt move on. Asked anew under the
// same title, Home's Ask has the same id, key, title and state and a new
// since and round, as the request line does: a request read before it and
// Home read after it name two rounds, open or both replied, with another
// answer in the new one.
#[tokio::test]
async fn homes_ask_says_the_round_its_request_line_and_link_name() {
    let lab = lab();
    let (n, code, pick) = linked_ask(&lab, "选一种").await;
    let first = lab.read().await;
    let (link, line, section) = (first.link(n), first.line(n, &pick), first.ask(&pick));
    assert_eq!(link["state"], "open", "{link}");
    let since = link["since"].as_str().unwrap().to_owned();
    assert_eq!((named(&line, "at"), round_of(&section)), (named(&link, "since"), named(&link, "since")), "{line} {section}");
    let asked_in = section["ask"]["round"].clone();
    assert!(asked_in.is_i64(), "{section}");
    let needs = first.home["needsYou"].as_array().unwrap().iter().find(|item| item["sectionKey"] == pick.as_str()).cloned().unwrap();
    assert_eq!((needs["since"].clone(), needs["round"].clone()), (json!(since), asked_in.clone()), "Needs you: the same round");
    keep("ask-open", n, &first, &first, None, json!({"kind":"decide","key":pick}));

    // The same put again, then an edit of its words: the same round.
    lab.brief("lead", pick_ask(&pick, &code, "选一种", "选哪种？")).await;
    lab.brief("lead", json!({"op":"edit","key":pick,"elements":{"t":{"type":"Markdown","props":{"text":"两种做法，各有代价"}}}})).await;
    let edited = lab.read().await;
    let shown = edited.ask(&pick);
    assert_eq!(shown["body"]["elements"]["t"]["props"]["text"], "两种做法，各有代价", "the edit is shown");
    assert!(shown["version"].as_i64() > section["version"].as_i64() && shown["updatedAt"] != json!(since), "{shown}");
    assert_eq!((round_of(&shown), shown["ask"]["round"].clone(), named(&edited.line(n, &pick), "at")),
        (named(&link, "since"), asked_in.clone(), named(&link, "since")), "never the time it was written: {shown}");
    // Answered: the same round, replied in each read.
    answers(&lab, &pick, "选 A");
    let replied = lab.read().await;
    let answered = replied.ask(&pick);
    assert_eq!((answered["ask"]["state"].clone(), answered["ask"]["replyText"].clone()), (json!("replied"), json!("选 A")));
    assert_eq!((round_of(&answered), answered["ask"]["round"].clone()), (named(&link, "since"), asked_in.clone()));
    assert_eq!((named(&replied.line(n, &pick), "at"), replied.line(n, &pick)["state"].clone(), replied.link(n)["state"].clone()),
        (named(&link, "since"), json!("replied"), json!("replied")));
    keep("ask-replied", n, &replied, &replied, None, json!({"kind":"decided","key":pick,"jump":true,"says":"选 A"}));

    // Asked anew under the same title: a new round, the same section.
    lab.brief("lead", pick_ask(&pick, &code, "选一种", "改成三选一，选哪种？")).await;
    let renewed = lab.read().await;
    let again = renewed.ask(&pick);
    assert_eq!((again["id"].clone(), again["key"].clone(), again["title"].clone(), again["ask"]["state"].clone()),
        (link["sectionId"].clone(), json!(pick), json!("选一种"), json!("open")), "alike but for its round: {again}");
    let new_since = again["ask"]["since"].as_str().unwrap().to_owned();
    assert!(new_since > since, "a later round: {new_since} after {since}");
    assert!(again["ask"]["round"].as_i64() > asked_in.as_i64(), "{again}");
    assert_eq!(named(&renewed.line(n, &pick), "at"), round_of(&again), "the request reads the new round");
    assert_eq!((renewed.link(n)["state"].clone(), renewed.link(n)["since"].clone()), (json!("reasked"), json!(since)));
    // A request read before it, Home after it: two rounds of one section. The old reply's link reads open there.
    assert_eq!(first.link(n)["state"], "open");
    assert_ne!(round_of(&again), named(&first.line(n, &pick), "at"), "Home and the request name two rounds");
    keep("crossed-open", n, &first, &renewed, None, json!({"kind":"stale"}));
    keep("renewed-old-link", n, &renewed, &renewed, None, json!({"kind":"stale"}));
    // Both replied, the new round with another answer: still two rounds, and the request read first says the old one.
    answers(&lab, &pick, "改选 C");
    let both = lab.read().await;
    assert_eq!((both.ask(&pick)["ask"]["since"].clone(), both.ask(&pick)["ask"]["replyText"].clone()), (json!(new_since), json!("改选 C")));
    assert_eq!((replied.link(n)["state"].clone(), replied.line(n, &pick)["at"].clone()), (json!("replied"), json!(since)));
    keep("crossed-replied", n, &replied, &both, None, json!({"kind":"stale","never":"改选 C"}));
    // A new note links the new round, as each read now names it.
    follow_up(&lab.ws, &lab.project, n, lab.words("三选一是哪三种？", "f2")).await.unwrap();
    lab.words_reached();
    lab.brief("lead", pick_ask(&pick, &code, "选一种", "三选一：CSV、JSON、XML？")).await;
    answer_detail(&lab, n, "见提问。", json!([2]), false, json!({"text":"三种都列了。","ask":pick})).await.unwrap();
    let newest = lab.read().await;
    assert_eq!((named(&newest.link(n), "since"), named(&newest.line(n, &pick), "at")), (round_of(&newest.ask(&pick)), round_of(&newest.ask(&pick))));
    keep("new-link", n, &newest, &newest, None, json!({"kind":"decide","key":pick}));
}

// A report's check (R-107) is asked in rounds too: Home's check, its request
// line and a link agree on its round; an edit of the report keeps it (the
// version it replaces is kept, and its check carried); a put that changes it
// asks anew; the check resolved keeps its round while the report stays live.
#[tokio::test]
async fn a_reports_check_says_its_round_the_same_way() {
    let lab = lab();
    let n = lab.say("导出第一版看看", "m1").await;
    lab.words_reached();
    let code = lab.route("desk", n, "导出", "好。", vec![to_agent("导出代码", "lead", "开发")]).await.unwrap()["routes"][0]["task"]
        .as_str().unwrap().to_owned();
    let rail = format!("{}/rail", code.to_lowercase());
    let report = |text: &str| json!({"op":"put","key":rail,"kind":"report","title":"导出第一版","body":ask_body(text),"check":{},"task":code});
    lab.brief("lead", report("第一版已能导出")).await;
    follow_up(&lab.ws, &lab.project, n, lab.words("要我看哪里？", "f1")).await.unwrap();
    lab.words_reached();
    answer_detail(&lab, n, "看导出的列。", json!([1]), false, json!({"text":"列名按设置。","ask":rail})).await.unwrap();
    let first = lab.read().await;
    let (link, line, check) = (first.link(n), first.line(n, &rail), first.ask(&rail));
    assert_eq!((line["check"].clone(), check["ask"]["check"].clone(), check["kind"].clone()), (json!(true), json!(true), json!("report")));
    assert_eq!((named(&line, "at"), round_of(&check)), (named(&link, "since"), named(&link, "since")), "{line} {check}");
    keep("check-open", n, &first, &first, None, json!({"kind":"decide","key":rail}));
    // Edited: the same round.
    lab.brief("lead", json!({"op":"edit","key":rail,"elements":{"t":{"type":"Markdown","props":{"text":"第一版已能导出，列名按设置"}}}})).await;
    let edited = lab.read().await;
    assert_eq!((round_of(&edited.ask(&rail)), named(&edited.line(n, &rail), "at"), edited.ask(&rail)["ask"]["round"].clone()),
        (named(&link, "since"), named(&link, "since"), check["ask"]["round"].clone()));
    // Changed by a put: asked anew, as each read says.
    lab.brief("lead", report("第二版：加了表头")).await;
    let renewed = lab.read().await;
    let again = renewed.ask(&rail);
    assert_ne!(round_of(&again), named(&link, "since"));
    assert_eq!((named(&renewed.line(n, &rail), "at"), renewed.link(n)["state"].clone()), (round_of(&again), json!("reasked")));
    keep("check-crossed", n, &first, &renewed, None, json!({"kind":"stale"}));
    // Resolved: still live, its round kept.
    lab.brief("lead", json!({"op":"resolve","key":rail})).await;
    let resolved = lab.read().await;
    let done = resolved.ask(&rail);
    assert_eq!((done["history"].clone(), done["ask"]["state"].clone(), round_of(&done)), (json!(false), json!("resolved"), round_of(&again)));
    assert_eq!((named(&resolved.line(n, &rail), "at"), resolved.line(n, &rail)["state"].clone()), (round_of(&again), json!("resolved")));
}

// History says the round an Ask ended in, as its request's line does: one
// answered before its task ended (archived, replied) and one resolved, in
// Home whole, its History index, the compact Home's page of the tasks'
// History and entries read whole.
#[tokio::test]
async fn history_says_the_round_an_ask_ended_in() {
    let lab = lab();
    let (n, code, pick) = linked_ask(&lab, "选一种").await;
    answers(&lab, &pick, "选 B");
    lab.end(&code, "done");
    let read = lab.read().await;
    let line = read.line(n, &pick);
    let kept = read.ask(&pick);
    assert_eq!((kept["history"].clone(), kept["historyReason"].clone(), kept["ask"]["state"].clone(), line["state"].clone()),
        (json!(true), json!("archived"), json!("replied"), json!("replied")), "{kept}");
    assert_eq!((round_of(&kept), named(&read.link(n), "since")), (named(&line, "at"), named(&line, "at")));
    keep("archived-replied", n, &read, &read, None, json!({"kind":"decided","key":pick,"jump":false,"says":"选 B"}));
    // The History index, and the compact Home's page of the task's History: the same round, without bodies.
    let index = lab.home_now(&[("x-yuzuno-history", "index")]).await;
    let entry = shown(&index).into_iter().find(|section| section["key"] == pick.as_str()).unwrap();
    assert_eq!((entry["bodyOmitted"].clone(), round_of(&entry)), (json!(true), named(&line, "at")));
    let compact = Read { requests: read.requests.clone(), home: lab.home_now(&[("x-yuzuno-home", "compact")]).await };
    assert!(compact.home["projects"][0]["brief"]["history"].as_array().unwrap().is_empty(), "nothing pinned");
    let page = lab.bound_history(&code).await;
    let paged = page["entries"].as_array().unwrap().iter().find(|section| section["key"] == pick.as_str()).cloned().unwrap();
    assert_eq!(round_of(&paged), named(&line, "at"));
    keep("archived-compact", n, &compact, &compact, Some(&page), json!({"kind":"decided","key":pick,"jump":false}));
    let whole = lab.history_whole(paged["id"].as_i64().unwrap(), paged["version"].as_i64().unwrap()).await;
    assert_eq!(round_of(&whole["entries"][0]), named(&line, "at"));

    // Resolved by its owner: History says its round, the line says it resolved.
    let other = lab.say("排版用哪种？", "m2").await;
    lab.words_reached();
    let layout = lab.route("desk", other, "排版", "我来。", vec![to_agent("排版", "lead", "开发")]).await.unwrap()["routes"][0]["task"]
        .as_str().unwrap().to_owned();
    let choose = format!("{}/pick", layout.to_lowercase());
    lab.brief("lead", pick_ask(&choose, &layout, "选排版", "单栏还是双栏？")).await;
    let open = lab.read().await;
    lab.brief("lead", json!({"op":"resolve","key":choose})).await;
    let gone = lab.read().await;
    let resolved = gone.ask(&choose);
    assert_eq!((resolved["historyReason"].clone(), resolved["ask"]["state"].clone()), (json!("resolved"), json!("resolved")));
    assert_eq!((round_of(&resolved), gone.line(other, &choose)["state"].clone()), (round_of(&open.ask(&choose)), json!("resolved")));
    assert_eq!(named(&gone.line(other, &choose), "at"), round_of(&resolved));
}

// A row from before Core recorded rounds (no ask_since) reads as it changed
// last, in each read alike, so the request, Home and Needs you name one
// round. Its asking put wrote both at once, so a link kept then still names
// it; once the row changes (an edit), every read names the later time, and
// that link no longer leads to it.
#[tokio::test]
async fn an_ask_from_before_rounds_were_kept_reads_alike_everywhere() {
    let lab = lab();
    let (n, _, pick) = linked_ask(&lab, "选一种").await;
    lab.ws.store.db.write().unwrap().execute(
        "UPDATE project_brief_sections SET ask_since=NULL WHERE project_id=?1 AND key=?2 AND live=1", params![lab.project, pick]).unwrap();
    let read = lab.read().await;
    let section = read.ask(&pick);
    assert_eq!(section["ask"]["since"], section["updatedAt"], "as it changed last: {section}");
    assert_eq!((named(&read.line(n, &pick), "at"), named(&read.link(n), "since")), (round_of(&section), round_of(&section)));
    let needs = read.home["needsYou"].as_array().unwrap().iter().find(|item| item["sectionKey"] == pick.as_str()).cloned().unwrap();
    assert_eq!(needs["since"], section["ask"]["since"]);
    assert_eq!(read.link(n)["state"], "open");
    keep("legacy-row", n, &read, &read, None, json!({"kind":"decide","key":pick}));
    // Edited: every read names the time it changed.
    lab.brief("lead", json!({"op":"edit","key":pick,"elements":{"t":{"type":"Markdown","props":{"text":"两种做法，各有代价"}}}})).await;
    let edited = lab.read().await;
    let changed = edited.ask(&pick);
    assert_eq!((changed["ask"]["since"].clone(), changed["ask"]["round"].clone()), (changed["updatedAt"].clone(), section["ask"]["round"].clone()));
    assert_ne!(changed["ask"]["since"], section["ask"]["since"]);
    assert_eq!((named(&edited.line(n, &pick), "at"), edited.link(n)["state"].clone()), (round_of(&changed), json!("reasked")));
    keep("legacy-edited", n, &edited, &edited, None, json!({"kind":"stale"}));
    // A link written now names the time both read.
    follow_up(&lab.ws, &lab.project, n, lab.words("还能选吗？", "f2")).await.unwrap();
    lab.words_reached();
    answer_detail(&lab, n, "能，在提问里。", json!([2]), false, json!({"text":"还开着。","ask":pick})).await.unwrap();
    let now = lab.read().await;
    assert_eq!((named(&now.link(n), "since"), now.link(n)["state"].clone()), (round_of(&now.ask(&pick)), json!("open")));
    keep("legacy-new-link", n, &now, &now, None, json!({"kind":"decide","key":pick}));
}

// Only an Ask or a report's check says a round on Home: a task's status
// card and a report without one have no ask, as before. What an Agent
// reads (brief_get) is as before, a note without detail stays a note, and a
// whole answer that links nothing while an Ask is open says nothing of one.
#[tokio::test]
async fn nothing_but_an_ask_says_a_round_and_agents_read_as_before() {
    let lab = lab();
    let (n, code, pick) = linked_ask(&lab, "选一种").await;
    lab.write_card("lead", &code).await;
    let notes = format!("{}/notes", code.to_lowercase());
    lab.brief("lead", json!({"op":"put","key":notes,"kind":"report","title":"导出笔记","body":ask_body("记录"),"task":code})).await;
    let plain = lab.say("README 做完了吗", "m2").await;
    lab.route("desk", plain, "README", "做完了。", vec![answer("只问进度")]).await.unwrap();
    follow_up(&lab.ws, &lab.project, n, lab.words("JSON 呢？", "f2")).await.unwrap();
    lab.words_reached();
    answer_detail(&lab, n, "JSON 下一步。", json!([2]), false, json!({"text":"先做 CSV。"})).await.unwrap();
    let read = lab.read().await;
    for key in [code.to_lowercase(), notes.clone()] {
        let section = read.sections().into_iter().find(|section| section["key"] == key.as_str()).unwrap();
        assert!(section.get("ask").is_none(), "{key}: {section}");
    }
    assert!(read.request(plain)["notes"][0].get("detail").is_none());
    assert!(read.link(n).is_null() && read.ask(&pick)["ask"]["since"].is_string());
    let agent = lab.section(&pick).await.unwrap();
    assert!(agent["ask"].is_object() && agent["ask"].get("since").is_none(), "brief_get as before: {agent}");
    keep("unlinked-open", n, &read, &read, None, json!({"kind":"unlinked"}));
}
