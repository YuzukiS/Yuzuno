//! R-107: a report asks the user to check its version, and an Ask decides on
//! a report (`ask.about`). One report asks one thing at a time; a check or a
//! decision is bound to the version the user saw, kept while it is needed,
//! and answering it grants nothing. Every name and text here is synthetic.
use super::*;

fn report(key: &str, text: &str) -> Value {
    json!({"op":"put","key":key,"kind":"report","title":format!("About {key}"),"body":body(text)})
}

fn checked(key: &str, text: &str) -> Value {
    let mut change = report(key, text);
    change["check"] = json!({});
    change
}

/// A decision on `report`, citing its block `note`.
fn decision(key: &str, report: &str) -> Value {
    let mut change = put(key, "ask");
    change["ask"]["about"] = json!({"key":report,"evidence":["note"]});
    change["ask"]["reply"]["options"][0]["detail"] = json!("Keep the local path.");
    change
}

fn edit(key: &str, text: &str) -> Value {
    json!({"op":"edit","key":key,"elements":{"note":{"type":"Markdown","props":{"text":text}}}})
}

/// Home's answer to version `version` of `key`, sent to `agent`: from a Home that knows rounds when `shown` is
/// given, with the version of the report it saw (`about`).
fn reply(ws: &Workspace, key: &str, agent: &str, version: i64, shown: Option<i64>, about: Option<i64>, choice: &str, id: &str) -> home::ReplyInput {
    home::ReplyInput { key: Some(key.into()), agent_id: agent.into(), text: String::new(), client_message_id: id.into(),
        choice: Some(choice.into()), version: None, title: None, ask_version: Some(version), shown_version: shown, about_version: about,
        workspace_id: Some(ws.store.workspace_id().unwrap()), form: None, images: vec![], files: vec![], intent: Default::default(), note: None }
}

/// The lab's Agents run no harness, so a message to one mid-Turn is not delivered: as a harness would, `agent`
/// accepts the message under `id`, whose retry then finds it delivered.
fn accepted(ws: &Workspace, agent: &str, id: &str) {
    let wanted = id.to_owned();
    ws.store.update_receipt_picking(agent, "test/accepted", &json!({}), id, move |meta| {
        for receipt in meta.message_receipts.iter_mut().filter(|r| r.input.client_message_id == wanted) {
            receipt.status = "accepted".into();
            receipt.error = None;
        }
    }, |_| ()).unwrap();
}

/// Sent, delivered, and sent again as Home retries it: the reply marked.
async fn answer(ws: &Arc<Workspace>, project: &str, input: home::ReplyInput) {
    let (agent, id) = (input.agent_id.clone(), input.client_message_id.clone());
    let again = home::ReplyInput { ..clone_reply(&input) };
    home::reply(ws, project.to_owned(), input).await.unwrap();
    accepted(ws, &agent, &id);
    home::reply(ws, project.to_owned(), again).await.unwrap();
}

fn clone_reply(input: &home::ReplyInput) -> home::ReplyInput {
    home::ReplyInput { key: input.key.clone(), agent_id: input.agent_id.clone(), text: input.text.clone(),
        client_message_id: input.client_message_id.clone(), choice: input.choice.clone(), version: None, title: None,
        ask_version: input.ask_version, shown_version: input.shown_version, about_version: input.about_version,
        workspace_id: input.workspace_id.clone(), form: None, images: vec![], files: vec![], intent: Default::default(), note: None }
}

/// The code a reply was refused with, nothing sent.
async fn refused(ws: &Arc<Workspace>, project: &str, input: home::ReplyInput) -> String {
    let (agent, id) = (input.agent_id.clone(), input.client_message_id.clone());
    let error = home::reply(ws, project.to_owned(), input).await.unwrap_err();
    assert!(error.is::<crate::collaboration_credentials::MessageNotSubmitted>(), "nothing was sent: {error}");
    assert!(ws.store.receipt(&agent, &id).unwrap().is_none(), "no message: {error}");
    error.to_string().split(':').next().unwrap().to_owned()
}

fn needs(ws: &Workspace) -> Vec<Value> {
    home::build(&ws.store).unwrap()["needsYou"].as_array().unwrap().iter().filter(|item| item["kind"] == "ask").cloned().collect()
}

fn said(ws: &Workspace, agent: &str, id: &str) -> String {
    ws.store.receipt(agent, id).unwrap().expect("sent").input.text
}

fn copies(ws: &Workspace) -> i64 {
    rows(ws, "SELECT COUNT(*) FROM collaboration_messages WHERE json_extract(data,'$.metadata.kind')='askCopy'")
}

/// A check of a report: one round per put that changes what the user reads,
/// none for an edit or the same put again; the report can't drop or remove
/// it, and shows no Seen while it waits; resolving it keeps the version the
/// user checked.
#[tokio::test]
async fn a_report_asks_for_a_check_of_its_version_in_rounds() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("c1", 0, vec![checked("rail", "Rail ready")])).await;
    let shown = section(&brief(&ws, "a"), "rail").clone();
    assert_eq!((shown["kind"].clone(), shown["ask"]["check"].clone(), shown["ask"]["state"].clone(), shown["ask"]["round"].clone()),
        (json!("report"), json!(true), json!("open"), json!(1)), "{shown}");
    assert_eq!(shown["ask"]["question"], "Please check version 1 of this report.");
    assert_eq!(brief(&ws, "a")["you"]["openAsks"], 1, "the owner's to resolve");
    let listed = needs(&ws);
    assert_eq!((listed.len(), listed[0]["mode"].clone(), listed[0]["sectionKey"].clone(), listed[0]["version"].clone(), listed[0]["round"].clone()),
        (1, json!("check"), json!("rail"), json!(1), json!(1)));

    // An edit, or the same put again, stays in its round; a changed put starts a new one.
    accept(&ws, "a", input("c2", 1, vec![edit("rail", "Rail ready, typo fixed")])).await;
    assert_eq!((section(&brief(&ws, "a"), "rail")["version"].clone(), section(&brief(&ws, "a"), "rail")["ask"]["round"].clone()), (json!(2), json!(1)));
    accept(&ws, "a", input("c3", 2, vec![checked("rail", "Rail ready, typo fixed")])).await;
    assert_eq!(section(&brief(&ws, "a"), "rail")["ask"]["round"], 1, "the same put again");
    accept(&ws, "a", input("c4", 3, vec![checked("rail", "Rail ready on phones too")])).await;
    assert_eq!(section(&brief(&ws, "a"), "rail")["ask"]["round"], 4, "a new round, published at Brief version 4");
    // The versions a check asked about stay readable.
    assert!(sections::find(&ws.store.db.read().unwrap(), &project, "rail", Some(1)).unwrap().is_some());

    // While it waits, the report keeps it: no put without it, no remove; Seen records the read only.
    assert_eq!(codes(&reject(&ws, "a", input("c5", 4, vec![report("rail", "Rail")])).await), ["check_unresolved"]);
    assert_eq!(codes(&reject(&ws, "a", input("c6", 4, vec![op("remove", "rail")])).await), ["check_unresolved"]);
    let marked = sections::mark_seen(&ws.store, &project, &[("rail".into(), 4)]).unwrap();
    assert_eq!(marked["archived"], json!([]), "{marked}");
    assert_eq!(section(&brief(&ws, "a"), "rail")["ask"]["state"], "open");

    // Later, then a new round: Later ends.
    let later = (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339();
    sections::defer(&ws.store, &project, "rail", Some(&later)).unwrap();
    assert!(needs(&ws).is_empty());
    accept(&ws, "a", input("c7", 4, vec![checked("rail", "Rail ready, rechecked")])).await;
    assert_eq!(needs(&ws).len(), 1, "a new round is asked from now");

    // Resolved: the report stays at the version the user was asked to check, and Seen takes it to history.
    accept(&ws, "a", input("c8", 5, vec![op("resolve", "rail")])).await;
    let resolved = section(&brief(&ws, "a"), "rail").clone();
    assert_eq!((resolved["version"].clone(), resolved["ask"]["state"].clone()), (json!(5), json!("resolved")), "{resolved}");
    assert!(needs(&ws).is_empty());
    let marked = sections::mark_seen(&ws.store, &project, &[("rail".into(), 5)]).unwrap();
    assert_eq!(marked["archived"], json!(["rail"]));
}

/// Decisions on a report: bound to the version the update leaves, naming
/// its blocks; asked again or withdrawn when the report is put again; one
/// intent per report; the report stays while one waits; and the version a
/// decision was asked on stays readable.
#[tokio::test]
async fn decisions_on_a_report_are_bound_to_its_version_and_one_intent_at_a_time() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("d1", 0, vec![report("plan", "Two ways"), decision("plan/local", "plan"), decision("plan/rail", "plan"),
        put("now", "status")])).await;
    let local = section(&brief(&ws, "a"), "plan/local").clone();
    assert_eq!(local["ask"]["about"], json!({"key":"plan","version":1,"evidence":["note"]}), "{local}");
    assert_eq!(local["ask"]["round"], 1);
    assert_eq!(needs(&ws).iter().map(|item| (item["mode"].clone(), item["about"].clone())).collect::<Vec<_>>(),
        [(json!("decide"), json!({"key":"plan","version":1})), (json!("decide"), json!({"key":"plan","version":1}))]);

    let refused = |change: Value| {
        let (ws, version) = (ws.clone(), version(&ws, &project));
        async move { codes(&reject(&ws, "a", input("dx", version, vec![change])).await) }
    };
    assert_eq!(refused(decision("plan/ghost", "ghost")).await, ["about_not_report"]);
    assert_eq!(refused(decision("plan/now", "now")).await, ["about_not_report"], "a status is no report");
    let mut wrong = decision("plan/v", "plan");
    wrong["ask"]["about"]["version"] = json!(5);
    assert_eq!(refused(wrong).await, ["about_version_mismatch"]);
    let mut unknown = decision("plan/e", "plan");
    unknown["ask"]["about"]["evidence"] = json!(["nope"]);
    assert_eq!(refused(unknown).await, ["about_evidence_unknown"]);

    // Put again, the report's open decisions are asked again or withdrawn in the same update.
    let v = version(&ws, &project);
    assert_eq!(codes(&reject(&ws, "a", input("d2", v, vec![report("plan", "Two ways, narrowed")])).await), ["about_outdated"]);
    accept(&ws, "a", input("d3", v, vec![report("plan", "Two ways, narrowed"), decision("plan/local", "plan"), op("resolve", "plan/rail")])).await;
    let local = section(&brief(&ws, "a"), "plan/local").clone();
    assert_eq!((local["ask"]["about"]["version"].clone(), local["ask"]["round"].clone()), (json!(2), json!(v + 1)));
    assert!(sections::find(&ws.store.db.read().unwrap(), &project, "plan", Some(1)).unwrap().is_some(), "the version decided on is kept");
    // An edit of the report needs no new question: the reply is held to the version (below).
    accept(&ws, "a", input("d4", v + 1, vec![edit("plan", "Two ways, wording")])).await;

    // One intent per report, both ways.
    let v = version(&ws, &project);
    assert_eq!(codes(&reject(&ws, "a", input("d5", v, vec![checked("plan", "Check it")])).await), ["intent_mixed"]);
    assert_eq!(codes(&reject(&ws, "a", input("d6", v, vec![op("remove", "plan")])).await), ["about_open"]);
    accept(&ws, "a", input("d7", v, vec![checked("plan", "Check it"), op("resolve", "plan/local")])).await;
    let v = version(&ws, &project);
    assert_eq!(codes(&reject(&ws, "a", input("d8", v, vec![decision("plan/late", "plan")])).await), ["intent_mixed"]);
    accept(&ws, "a", input("d9", v, vec![op("resolve", "plan")])).await;
    let v = version(&ws, &project);
    accept(&ws, "a", input("d10", v, vec![op("remove", "plan")])).await;
    assert_eq!(codes(&reject(&ws, "a", input("d11", v + 1, vec![decision("plan/late", "plan")])).await), ["about_not_report"]);
}

/// Design §2.4: a reply is bound to the version the user saw, never sent
/// to another. A Home without shownVersion (older than Core) answers only a
/// plain Ask still at the version it sent; a newer Home sends what it showed
/// and the report's version, and Core refuses any mismatch, sending nothing.
#[tokio::test]
async fn a_reply_is_bound_to_the_versions_the_user_saw() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("r1", 0, vec![put("pick", "ask"), report("plan", "Two ways"), decision("plan/go", "plan"),
        checked("rail", "Rail ready")])).await;
    // ① An older Home answers a plain Ask on screen at its version: as before.
    home::reply(&ws, project.clone(), reply(&ws, "pick", "a", 1, None, None, "left", "m1")).await.unwrap();
    // ② Counterexample: the Ask was put again (a new round, its body changed) after the older Home showed it: the
    // older Home is told to reload, not asked to send again for the new version, which it would do on ask_changed.
    let mut changed = put("pick", "ask");
    changed["body"] = body("Push it after all");
    accept(&ws, "a", input("r2", 1, vec![changed])).await;
    assert_eq!(refused(&ws, &project, reply(&ws, "pick", "a", 1, None, None, "left", "m2")).await, "refresh_required");
    // ③ An older Home answers a check or a decision: it can't say which report version it saw.
    assert_eq!(refused(&ws, &project, reply(&ws, "plan/go", "a", 1, None, None, "left", "m3")).await, "report_version_required");
    assert_eq!(refused(&ws, &project, reply(&ws, "rail", "a", 1, None, None, "ok", "m4")).await, "report_version_required");
    // ④ A newer Home sends what it showed, every version current.
    home::reply(&ws, project.clone(), reply(&ws, "plan/go", "a", 1, Some(1), Some(1), "left", "m5")).await.unwrap();
    home::reply(&ws, project.clone(), reply(&ws, "rail", "a", 1, Some(1), Some(1), "ok", "m6")).await.unwrap();
    // ⑥ Counterexample: it contradicts itself (only askVersion reread): nothing is guessed.
    assert_eq!(refused(&ws, &project, reply(&ws, "pick", "a", 2, Some(1), None, "left", "m7")).await, "shown_version_mismatch");
    // ⑤ Chosen on version 1, the Ask edited to version 2: ask_changed, and Home asks before sending for version 2.
    accept(&ws, "a", input("r3", version(&ws, &project), vec![edit("plan/go", "Wording")])).await;
    assert_eq!(refused(&ws, &project, reply(&ws, "plan/go", "a", 1, Some(1), Some(1), "left", "m8")).await, "ask_changed");
    // ⑦ The report the decision is on was edited after the user saw it.
    accept(&ws, "a", input("r4", version(&ws, &project), vec![edit("plan", "Two ways, one dropped")])).await;
    assert_eq!(refused(&ws, &project, reply(&ws, "plan/go", "a", 2, Some(2), Some(1), "left", "m9")).await, "report_changed");
    assert_eq!(refused(&ws, &project, reply(&ws, "plan/go", "a", 2, Some(2), None, "left", "m10")).await, "report_version_required");
    home::reply(&ws, project.clone(), reply(&ws, "plan/go", "a", 2, Some(2), Some(2), "left", "m11")).await.unwrap();
    // The same reply sent again is the first one's receipt, sent once.
    let first = ws.store.receipt("a", "m11").unwrap().unwrap();
    let again = home::reply(&ws, project.clone(), reply(&ws, "plan/go", "a", 2, Some(2), Some(2), "left", "m11")).await.unwrap();
    assert_eq!((again.input.client_message_id.as_str(), again.input.text.as_str()), ("m11", first.input.text.as_str()));
}

/// What a reply to a check or a decision says, and what it records: the
/// report and version it is about, that a check approves nothing, the
/// owner's line and one copy to the owner when another Agent gets it; the
/// report read at the version the user saw, not taken to history.
#[tokio::test]
async fn a_reply_says_what_it_is_about_and_tells_the_owner_once() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("o1", 0, vec![report("plan", "Two ways"), decision("plan/go", "plan"), checked("rail", "Rail ready")])).await;
    // To its owner: the lines of what it is about, no copy.
    answer(&ws, &project, reply(&ws, "rail", "a", 1, Some(1), Some(1), "ok", "k1")).await;
    let letter = said(&ws, "a", "k1");
    assert!(letter.starts_with("Reply from the user on Home to ask"), "the head as before: {letter}");
    assert!(letter.contains("It is a check of report rail v1; a check approves nothing irreversible."), "{letter}");
    assert!(!letter.contains("This ask is"), "{letter}");
    assert_eq!(copies(&ws), 0);
    assert_eq!(section(&brief(&ws, "a"), "rail")["ask"]["state"], "replied");
    assert!(needs(&ws).iter().all(|item| item["sectionKey"] != "rail"), "answered: not in Needs you");
    assert_eq!(section(&brief(&ws, "a"), "rail")["seen"]["version"], 1, "read at the version answered, still live");

    // To another Agent: it acts, the owner resolves; the owner is told once, however often it is sent.
    answer(&ws, &project, reply(&ws, "plan/go", "b", 1, Some(1), Some(1), "left", "k2")).await;
    let letter = said(&ws, "b", "k2");
    assert!(letter.contains("It decides on report plan v1."), "{letter}");
    assert!(letter.contains("This ask is Agent a's: act on the reply, put the outcome on your task, and tell Agent a \
        (task_comment with notifyAgentId); Agent a resolves it."), "{letter}");
    assert_eq!(copies(&ws), 1);
    home::reply(&ws, project.clone(), reply(&ws, "plan/go", "b", 1, Some(1), Some(1), "left", "k2")).await.unwrap();
    assert_eq!(copies(&ws), 1, "a retry copies nothing again");
    let copy: Value = serde_json::from_str(&ws.store.db.read().unwrap().query_row(
        "SELECT data FROM collaboration_messages WHERE json_extract(data,'$.metadata.kind')='askCopy'", [], |r| r.get::<_, String>(0)).unwrap()).unwrap();
    assert_eq!((copy["recipient"]["id"].clone(), copy["metadata"]["key"].clone(), copy["metadata"]["to"].clone()), (json!("a"), json!("plan/go"), json!("b")));
    assert_eq!(brief(&ws, "a")["you"]["repliedAsks"].as_array().unwrap().len(), 2, "both wait for the owner to resolve them");
    // The decision's reply keeps the report as the user saw it.
    let shown = brief(&ws, "a");
    let kept = &section(&shown, "plan/go")["ask"];
    assert_eq!(kept["state"], "replied", "{kept}");
}

/// Kept while needed: a decision stays in history while the report it is on
/// is on Home, and so does the version it was decided on; a task's end keeps
/// an open check and takes an answered one; an open check holds the
/// request's acceptance (the request tests), and Seen of an issue waiting
/// for a check is a read, not an answer.
#[tokio::test]
async fn decisions_and_the_versions_they_name_outlive_history_while_needed() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("h1", 0, vec![report("plan", "Two ways"), decision("plan/go", "plan")])).await;
    answer(&ws, &project, reply(&ws, "plan/go", "a", 1, Some(1), Some(1), "left", "h1")).await;
    accept(&ws, "a", input("h2", 1, vec![op("resolve", "plan/go")])).await;
    accept(&ws, "a", input("h3", 2, vec![report("plan", "One way")])).await;
    // Both are older than history keeps anything; the report is still on Home.
    let long_ago = (chrono::Utc::now() - chrono::Duration::days(60)).to_rfc3339();
    ws.store.db.write().unwrap().execute("UPDATE project_brief_sections SET history_at=?1 WHERE live=0", [&long_ago]).unwrap();
    sections::expire_history(&ws.store.db.write().unwrap()).unwrap();
    let db = ws.store.db.read().unwrap();
    assert!(sections::find(&db, &project, "plan/go", None).unwrap().is_some(), "the decision, its report on Home");
    assert!(sections::find(&db, &project, "plan", Some(1)).unwrap().is_some(), "the version it decided on");
    drop(db);
}

/// A report a decision on it, or its own check, waits on stays live past its
/// task's end, its lead's leaving and being opened whole, so a reply is still
/// checked against the report as it is live (R-107, review aaffb82d): opened,
/// marked Seen and answered, one decision after another. Answered decisions
/// leave as R-84 has it; once nothing waits, the report leaves as before. An
/// answered decision its task's end archives keeps no report, though the
/// report comes first; a report's own answered check leaves with its task.
#[tokio::test]
async fn a_report_stays_live_while_a_decision_or_its_check_waits() {
    use super::card_tests::{open, row, task_in, task_set};
    let (_dir, ws, project) = lab();
    set_leads(&ws, &project, &["a", "b"]);
    let (task, _) = task_in(&ws, &project, "Paging");
    let on = |mut change: Value| {
        change["task"] = json!(&task);
        change
    };
    accept(&ws, "a", input("t1", 0, vec![on(report("plan", "Two ways")), on(decision("plan/size", "plan")), on(decision("plan/fold", "plan")),
        on(report("done", "One way")), on(decision("done/ok", "done")), on(checked("rail", "Rail ready")), on(report("notes", "Read me"))])).await;
    answer(&ws, &project, reply(&ws, "done/ok", "a", 1, Some(1), Some(1), "left", "q1")).await;
    answer(&ws, &project, reply(&ws, "rail", "a", 1, Some(1), Some(1), "ok", "q2")).await;

    task_set(&ws, &task, json!({"status":"done"}));
    assert_eq!(row(&ws, &project, "plan"), (true, None), "open decisions on it keep it");
    assert_eq!((row(&ws, &project, "plan/size"), row(&ws, &project, "plan/fold")), ((true, None), (true, None)));
    for key in ["done", "done/ok", "rail", "notes"] {
        assert_eq!(row(&ws, &project, key), (false, Some("archived".into())), "{key} leaves with its task as before");
    }
    // Opened whole and marked Seen, it stays while they wait, and says it was not archived.
    let opened = open(&ws, &project, "plan");
    assert_eq!((opened["recorded"].clone(), opened["archived"].clone()), (json!(true), Value::Null), "{opened}");
    assert_eq!(sections::mark_seen(&ws.store, &project, &[("plan".into(), 1)]).unwrap()["archived"], json!([]));
    // Each decision is answered in turn against the report as it is live; an answered one leaves (R-84 ③).
    answer(&ws, &project, reply(&ws, "plan/size", "a", 1, Some(1), Some(1), "left", "q3")).await;
    assert_eq!(row(&ws, &project, "plan/size"), (false, Some("archived".into())));
    assert_eq!(row(&ws, &project, "plan"), (true, None), "the other decision still waits on it");
    answer(&ws, &project, reply(&ws, "plan/fold", "a", 1, Some(1), Some(1), "right", "q4")).await;
    assert_eq!(row(&ws, &project, "plan/fold"), (false, Some("archived".into())));
    // Nothing waits now: opened, it leaves as its task's end left it to.
    assert_eq!(open(&ws, &project, "plan")["archived"], json!(true));
    assert_eq!(row(&ws, &project, "plan"), (false, Some("archived".into())));

    // A lead that stops leading leaves its reports to history (YN-195), but not one a decision or its check waits on.
    accept(&ws, "b", input("t2", version(&ws, &project), vec![report("audit", "Audit"), decision("audit/pick", "audit"),
        checked("lint", "Lint ready"), report("memo", "Memo")])).await;
    set_leads(&ws, &project, &["a"]);
    assert_eq!(row(&ws, &project, "memo"), (false, Some("lead-left".into())));
    assert_eq!((row(&ws, &project, "audit"), row(&ws, &project, "lint")), ((true, None), (true, None)));
    assert_eq!(open(&ws, &project, "audit")["archived"], Value::Null);
    assert_eq!(sections::mark_seen(&ws.store, &project, &[("audit".into(), 1), ("lint".into(), 1)]).unwrap()["archived"], json!([]));
    answer(&ws, &project, reply(&ws, "audit/pick", "b", 1, Some(1), Some(1), "left", "q5")).await;
    answer(&ws, &project, reply(&ws, "lint", "b", 1, Some(1), Some(1), "ok", "q6")).await;
    assert_eq!((row(&ws, &project, "audit"), row(&ws, &project, "lint")), ((true, None), (true, None)), "answered, not handled yet");
    // Handled by their author, they leave by Seen as any report does.
    accept(&ws, "b", input("t3", version(&ws, &project), vec![op("resolve", "audit/pick"), op("resolve", "lint")])).await;
    assert_eq!(sections::mark_seen(&ws.store, &project, &[("audit".into(), 1), ("lint".into(), 1)]).unwrap()["archived"],
        json!(["audit", "lint"]));
}
