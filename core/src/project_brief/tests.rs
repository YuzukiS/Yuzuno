use super::{
    attachments, home, presentation, research, sections,
    update::{self, Checker},
    *,
};
use crate::model::AgentDetail;
use std::collections::BTreeMap;

/// Stands in for the generated validator: a section titled INVALID is
/// rejected, everything else comes back as sent.
fn fake(section: &Value) -> Result<Value, Value> {
    if section["title"] == "INVALID" {
        return Err(json!([{"code":"invalid_body","path":"body","reason":"Not a body.","guide":"brief_guide content"}]));
    }
    Ok(section.clone())
}
const FAKE: Checker = Checker::Fake(fake);

fn agent(id: &str) -> AgentDetail {
    serde_json::from_value(json!({"agent":{"id":id,"name":format!("Agent {id}"),"cwd":"/tmp","model":"test","color":"sage",
        "threadId":format!("session-{id}"),"status":"idle","createdAt":"","updatedAt":"","unreadCount":0,
        "pendingCount":0,"lastSeq":0,"reviewedSeq":0},"turns":[],"pending":[],"artifacts":[]}))
    .unwrap()
}

/// Connected and working on `turn`, every earlier Turn completed.
fn running(ws: &Workspace, id: &str, turn: &str) {
    ws.store
        .update(id, "test/running", &json!({}), |d| {
            for t in &mut d.turns {
                t["status"] = json!("completed");
            }
            d.turns.push(json!({"id":turn,"status":"inProgress","items":[]}));
            d.agent.status = "working".into();
            d.agent.connection_state = "connected".into();
        })
        .unwrap();
}

fn idle(ws: &Workspace, id: &str) {
    ws.store
        .update(id, "test/idle", &json!({}), |d| {
            for t in &mut d.turns {
                t["status"] = json!("completed");
            }
            d.agent.status = "idle".into();
        })
        .unwrap();
}

fn close(ws: &Workspace, id: &str, closed: bool) {
    ws.store.update(id, "test/closed", &json!({}), |d| d.agent.closed_at = closed.then(now)).unwrap();
}

/// A Workspace on disk next to the build (/tmp is memory here) with one
/// Project and Agents a, b and c in it, each running Turn t1.
pub(super) fn lab() -> (tempfile::TempDir, Arc<Workspace>, String) {
    let parent = concat!(env!("CARGO_MANIFEST_DIR"), "/../target");
    std::fs::create_dir_all(parent).unwrap();
    let dir = tempfile::tempdir_in(parent).unwrap();
    let ws = Workspace::new(dir.path().join("data"), "/tmp".into(), "unused-harness".into()).unwrap();
    let project = ws.store.create_project("Code", BTreeMap::new()).unwrap().id;
    for id in ["a", "b", "c", "d"] {
        ws.store.insert(&agent(id)).unwrap();
        if id != "d" {
            ws.store.set_agent_project(id, Some(&project)).unwrap();
        }
        running(&ws, id, "t1");
    }
    // Its members lead it, as the user's own Agents do (YN-2 S4): they edit Home.
    set_leads(&ws, &project, &["a", "b", "c"]);
    (dir, ws, project)
}

/// The user's choice of `project`'s leads (its Home editors, YN-2 S4),
/// saved against the version it has now.
pub(super) fn set_leads(ws: &Workspace, project: &str, ids: &[&str]) {
    let version = crate::agent_roles::get(&ws.store, project).unwrap().version;
    crate::agent_roles::save(&ws.store, project, version, ids.iter().map(|id| id.to_string()).collect()).unwrap();
}

fn body(text: &str) -> Value {
    json!({"root":"body","elements":{"body":{"type":"BriefBody","props":{},"children":["note"]},
        "note":{"type":"Markdown","props":{"text":text}}}})
}

fn put(key: &str, kind: &str) -> Value {
    let mut change = json!({"op":"put","key":key,"kind":kind,"title":format!("About {key}"),"body":body("Hello")});
    match kind {
        "ask" => change["ask"] = json!({"question":"Which way?","reply":{"options":[{"id":"left","label":"Left"},{"id":"right","label":"Right"}]}}),
        "status" => change["status"] = json!({"asOf":now(),"validFor":3600}),
        _ => {}
    }
    change
}

fn input(request: &str, version: i64, changes: Vec<Value>) -> Value {
    json!({"requestId":request,"expectedVersion":version,"changes":changes})
}

fn op(op: &str, key: &str) -> Value {
    json!({"op":op,"key":key})
}

async fn call(ws: &Arc<Workspace>, actor: &str, input: Value) -> Result<Result<Value, Value>> {
    update::update(ws, &FAKE, actor, input).await
}

async fn accept(ws: &Arc<Workspace>, actor: &str, input: Value) -> Value {
    let answer = call(ws, actor, input).await.unwrap();
    assert!(answer.is_ok(), "{answer:?}");
    answer.unwrap()
}

async fn reject(ws: &Arc<Workspace>, actor: &str, input: Value) -> Value {
    let answer = call(ws, actor, input).await.unwrap();
    assert!(answer.is_err(), "{answer:?}");
    answer.unwrap_err()
}

fn codes(rejected: &Value) -> Vec<String> {
    rejected["problems"].as_array().unwrap().iter().map(|p| p["code"].as_str().unwrap().to_owned()).collect()
}

fn version(ws: &Workspace, project: &str) -> i64 {
    sections::brief_version(&ws.store.db.read().unwrap(), project).unwrap()
}

fn brief(ws: &Workspace, actor: &str) -> Value {
    get(&ws.store, Some(actor), &json!({})).unwrap()
}

fn section<'a>(brief: &'a Value, key: &str) -> &'a Value {
    brief["sections"].as_array().unwrap().iter().find(|s| s["key"] == key).unwrap_or(&Value::Null)
}

fn rows(ws: &Workspace, sql: &str) -> i64 {
    ws.store.db.read().unwrap().query_row(sql, [], |r| r.get(0)).unwrap()
}

/// A Home reply's receipt origin without its snapshot and section identity,
/// and the snapshot (T-9).
fn sent_from(ws: &Workspace, agent: &str, id: &str) -> (Value, Value) {
    let mut origin = ws.store.receipt(agent, id).unwrap().expect("a receipt").origin.expect("an origin");
    origin.as_object_mut().unwrap().remove("sectionId");
    let home = origin.as_object_mut().unwrap().remove("home").unwrap_or(Value::Null);
    (origin, home)
}

/// The section a Home reply's receipt names by its identity on Home (T-9).
fn section_id(ws: &Workspace, agent: &str, id: &str) -> Value {
    ws.store.receipt(agent, id).unwrap().expect("a receipt").origin.expect("an origin")["sectionId"].clone()
}

/// The live section under `key`, by its identity on Home.
fn identity(ws: &Workspace, project: &str, key: &str) -> i64 {
    sections::live_key(&ws.store.db.read().unwrap(), project, key).unwrap().expect("a live section").identity
}

/// A Home reply's snapshot as Core writes it: these fields, the rest null.
fn snapshot(fields: Value) -> Value {
    let mut all = json!({"format":1,"projectName":"Code","sectionKind":null,"title":null,"question":null,"options":null,
        "choice":null,"text":null,"form":null});
    for (key, value) in fields.as_object().unwrap() {
        assert!(all.get(key).is_some(), "{key} is not a snapshot field");
        all[key] = value.clone();
    }
    all
}

/// The options `put` gives an ask.
fn two_ways() -> Value {
    json!([{"id":"left","label":"Left"},{"id":"right","label":"Right"}])
}

#[tokio::test]
async fn accepted_updates_and_no_change_each_leave_a_receipt_for_agent_project_and_turn() {
    let (_dir, ws, project) = lab();
    let first = accept(&ws, "a", input("r1", 0, vec![put("plan", "report")])).await;
    assert_eq!(first["version"], 1);
    assert_eq!(first["receipt"]["kind"], "updated");
    assert_eq!((first["receipt"]["agentId"].clone(), first["receipt"]["turnId"].clone()), (json!("a"), json!("t1")));
    assert_eq!(first["receipt"]["projectId"], project);
    assert_eq!(first["sections"], json!([{"key":"plan","version":1}]));
    // A retry gets its first answer; the same requestId with other content is refused.
    assert_eq!(accept(&ws, "a", input("r1", 0, vec![put("plan", "report")])).await, first);
    let conflict = call(&ws, "a", input("r1", 0, vec![put("other", "report")])).await.unwrap_err();
    assert!(conflict.to_string().starts_with("idempotency_conflict"), "{conflict}");
    let quiet = accept(&ws, "b", json!({"requestId":"q1","expectedVersion":1,"noChange":true})).await;
    assert_eq!((quiet["receipt"]["kind"].clone(), quiet["version"].clone(), quiet["sections"].clone()), (json!("noChange"), json!(1), json!([])));
    assert_eq!(turn_receipt(&ws.store, "a", "t1").unwrap().as_deref(), Some("updated"));
    assert_eq!(turn_receipt(&ws.store, "b", "t1").unwrap().as_deref(), Some("noChange"));
    assert_eq!(turn_receipt(&ws.store, "c", "t1").unwrap(), None);
    // An update in the Turn outweighs a later "no change".
    accept(&ws, "a", json!({"requestId":"q2","expectedVersion":1,"noChange":true})).await;
    assert_eq!(turn_receipt(&ws.store, "a", "t1").unwrap().as_deref(), Some("updated"));
    let both = reject(&ws, "a", json!({"requestId":"x","expectedVersion":1,"noChange":true,"changes":[put("p", "report")]})).await;
    assert_eq!(codes(&both), ["invalid_input"]);
    assert!(both["error"].as_str().unwrap().starts_with("brief_rejected: invalid_input"));
    assert_eq!(codes(&reject(&ws, "a", json!({"requestId":"y","expectedVersion":1})).await), ["empty_update"]);
    assert_eq!(codes(&reject(&ws, "a", json!({"requestId":"z","changes":[put("p", "report")]})).await), ["invalid_input"]);
    // The validator's problems come back under the change's path; nothing is kept.
    let mut invalid = put("bad", "report");
    invalid["title"] = json!("INVALID");
    let rejected = reject(&ws, "a", input("v", 1, vec![invalid])).await;
    assert_eq!((rejected["problems"][0]["code"].clone(), rejected["problems"][0]["path"].clone()), (json!("invalid_body"), json!("changes[0].body")));
    assert_eq!(rows(&ws, "SELECT COUNT(*) FROM project_brief_receipts"), 3);
    assert_eq!(version(&ws, &project), 1);
}

#[tokio::test]
async fn without_a_reliable_turn_nothing_counts_and_an_old_receipt_never_counts_for_a_new_turn() {
    let (_dir, ws, project) = lab();
    idle(&ws, "a");
    assert_eq!(codes(&reject(&ws, "a", input("r1", 0, vec![put("plan", "report")])).await), ["no_active_turn"]);
    running(&ws, "a", "t2");
    ws.store.update("a", "test/disconnected", &json!({}), |d| d.agent.connection_state = "disconnected".into()).unwrap();
    assert_eq!(codes(&reject(&ws, "a", input("r1", 0, vec![put("plan", "report")])).await), ["no_active_turn"]);
    assert_eq!(rows(&ws, "SELECT COUNT(*) FROM project_brief_receipts"), 0);
    running(&ws, "a", "t3");
    let first = accept(&ws, "a", input("r1", 0, vec![put("plan", "report")])).await;
    assert_eq!(first["receipt"]["turnId"], "t3");
    running(&ws, "a", "t4");
    // Replaying the earlier call answers as before, for t3; t4 still has none.
    assert_eq!(accept(&ws, "a", input("r1", 0, vec![put("plan", "report")])).await, first);
    assert_eq!(turn_receipt(&ws.store, "a", "t4").unwrap(), None);
    assert_eq!(turn_receipt(&ws.store, "a", "t3").unwrap().as_deref(), Some("updated"));
    // Only an Agent's own Project.
    assert_eq!(codes(&reject(&ws, "d", input("r", 0, vec![put("plan", "report")])).await), ["not_in_project"]);
    let other = ws.store.create_project("Research", BTreeMap::new()).unwrap().id;
    let elsewhere = json!({"requestId":"r9","projectId":other,"expectedVersion":0,"noChange":true});
    assert_eq!(codes(&reject(&ws, "a", elsewhere).await), ["not_in_project"]);
    assert_eq!(version(&ws, &project), 1);
}

/// What one MCP answer holds (mcp_views::BUDGET), in bytes of compact JSON.
const ANSWER_BUDGET: usize = 49_152;

/// YN-69 S8: a Brief larger than an MCP answer holds (48 KiB) reaches an
/// Agent's brief_get without keys as every section's index entry, exactly as
/// keys [] lists them, and the caller's own sections, newest first, while
/// they fit; brief_get keys reads every other whole. A smaller one is whole.
#[tokio::test]
async fn a_brief_larger_than_an_answer_is_its_index_and_the_callers_newest_sections() {
    let (_dir, ws, project) = lab();
    let big = |key: &str| {
        let mut change = put(key, "report");
        change["body"] = body(&format!("{key} {}", "x".repeat(9000)));
        change
    };
    let small = brief(&ws, "a");
    assert_eq!(crate::mcp_views::answer("brief_get", small.clone(), Some("whole")), small, "a Brief that fits is whole");
    for n in 0..6 {
        accept(&ws, "a", input(&format!("a{n}"), version(&ws, &project), vec![big(&format!("a-{n}"))])).await;
    }
    accept(&ws, "b", input("b1", version(&ws, &project), (0..3).map(|n| big(&format!("b-{n}"))).collect())).await;
    let whole = brief(&ws, "a");
    assert!(whole.to_string().len() > ANSWER_BUDGET, "{}", whole.to_string().len());
    let answer = crate::mcp_views::answer("brief_get", whole.clone(), Some("whole"));
    assert!(answer.to_string().len() <= ANSWER_BUDGET, "{}", answer.to_string().len());
    assert_eq!(answer["index"], get(&ws.store, Some("a"), &json!({"keys":[]})).unwrap()["index"], "as keys [] lists them");
    let shown: Vec<&str> = answer["sections"].as_array().unwrap().iter().map(|s| s["key"].as_str().unwrap()).collect();
    assert_eq!(shown, ["a-5", "a-4", "a-3", "a-2"], "the caller's own, newest first, while they fit");
    for key in &shown {
        assert_eq!(section(&answer, key), section(&whole, key), "{key} whole");
    }
    let more = answer["more"].as_str().unwrap();
    assert!(more.contains("a-1") && more.contains("a-0") && more.contains("brief_get"), "{more}");
    for kept in ["version", "you", "projectId", "limits", "contentEditors"] {
        assert_eq!(answer[kept], whole[kept], "{kept}");
    }
    // Everything left out is brief_get keys away.
    let rest = get(&ws.store, Some("a"), &json!({"keys":["a-1","a-0","b-0","b-1","b-2"]})).unwrap();
    assert_eq!(rest["sections"].as_array().unwrap().len(), 5);
}

#[tokio::test]
async fn a_stale_write_to_a_section_is_rejected_with_the_latest_brief_and_changes_nothing() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("a1", 0, vec![put("plan", "report")])).await;
    // Read at 0, before plan was written (T-9: per section; cas_tests has the rest).
    let rejected = reject(&ws, "a", input("a2", 0, vec![put("plan", "status")])).await;
    assert_eq!(codes(&rejected), ["version_conflict"]);
    assert_eq!(rejected["problems"][0]["path"], "changes[0].key");
    assert_eq!(rejected["latest"]["version"], 1);
    assert_eq!(rejected["latest"]["sections"][0]["key"], "plan");
    assert_eq!(rejected["latest"]["sections"][0]["owner"], json!({"agentId":"a","name":"Agent a","state":"active"}));
    assert_eq!((version(&ws, &project), section(&brief(&ws, "a"), "plan")["kind"].clone()), (1, json!("report")));
    // Another section from the same read is not stale.
    accept(&ws, "b", input("b1", 0, vec![put("notes", "report")])).await;
    assert_eq!(brief(&ws, "b")["sections"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn only_the_owner_changes_a_section_and_others_add_sub_topics() {
    let (_dir, ws, _project) = lab();
    accept(&ws, "a", input("a1", 0, vec![put("round-12", "report")])).await;
    let rejected = reject(&ws, "b", input("b1", 1, vec![put("round-12", "report")])).await;
    assert_eq!(codes(&rejected), ["not_owner"]);
    assert!(rejected["problems"][0]["reason"].as_str().unwrap().contains("round-12/your-part"));
    assert_eq!(rejected["problems"][0]["guide"], "brief_guide sections");
    accept(&ws, "b", input("b2", 1, vec![put("round-12/review", "report")])).await;
    let read = brief(&ws, "b");
    assert_eq!(read["version"], 2);
    assert_eq!(section(&read, "round-12")["owner"]["agentId"], "a");
    assert_eq!(section(&read, "round-12/review")["owner"]["agentId"], "b");
    assert_eq!(read["you"], json!({"agentId":"b","ownsKeys":["round-12/review"],"openAsks":0,"repliedAsks":[],"staleStatus":[],"recentlyLeft":[],"recentlyLeftMore":0,
        "cards":[],"cardsMore":0,"capabilities":{"editContent":true,"requiresTurnUpdate":false,"writeOwnAsk":true},"homeHint":outcome_hint()}));
    for change in [op("remove", "round-12"), op("claim", "round-12")] {
        let codes = codes(&reject(&ws, "b", input("b3", 2, vec![change])).await);
        assert!(codes == ["not_owner"] || codes == ["not_orphan"], "{codes:?}");
    }
    assert_eq!(codes(&reject(&ws, "b", input("b4", 2, vec![op("remove", "nothing")])).await), ["not_found"]);
    assert_eq!(codes(&reject(&ws, "b", input("b5", 2, vec![op("remove", "Bad Key")])).await), ["invalid_key"]);
    assert_eq!(codes(&reject(&ws, "b", input("b6", 2, vec![put("x", "report"), put("x", "status")])).await), ["duplicate_key"]);
    let removed = accept(&ws, "b", input("b7", 2, vec![op("remove", "round-12/review")])).await;
    assert_eq!(removed["sections"], json!([{"key":"round-12/review","version":1}]));
    assert!(section(&brief(&ws, "b"), "round-12/review").is_null());
}

#[tokio::test]
async fn a_closed_or_deleted_owners_sections_are_claimed_once_within_the_project() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("a1", 0, vec![put("plan", "report"), put("decide", "ask")])).await;
    close(&ws, "a", true);
    let read = brief(&ws, "b");
    assert_eq!(section(&read, "plan")["owner"]["state"], "closed");
    let rejected = reject(&ws, "b", input("b1", 1, vec![put("plan", "report")])).await;
    assert_eq!(codes(&rejected), ["not_owner"]);
    assert!(rejected["problems"][0]["reason"].as_str().unwrap().contains("claim"));
    // Claiming a section and changing it are two updates.
    let both = reject(&ws, "b", input("b1b", 1, vec![op("claim", "plan"), put("plan", "report")])).await;
    assert_eq!(codes(&both), ["duplicate_key"]);
    assert!(both["problems"][0]["reason"].as_str().unwrap().contains("send the claim alone"), "{both}");
    // Two claims at once: one wins, the other is refused, nobody else owns it.
    let (b, c) = tokio::join!(call(&ws, "b", input("b2", 1, vec![op("claim", "plan")])), call(&ws, "c", input("c2", 1, vec![op("claim", "plan")])));
    let (b, c) = (b.unwrap(), c.unwrap());
    assert_eq!([b.is_ok(), c.is_ok()].iter().filter(|ok| **ok).count(), 1, "{b:?} {c:?}");
    let (winner, loser) = if b.is_ok() { ("b", "c") } else { ("c", "b") };
    let read = brief(&ws, winner);
    assert_eq!(section(&read, "plan")["owner"], json!({"agentId":winner,"name":format!("Agent {winner}"),"state":"active"}));
    assert_eq!(section(&read, "plan")["version"], 1, "a claim does not change the content");
    assert_eq!(codes(&reject(&ws, loser, input("again", 2, vec![op("claim", "plan")])).await), ["not_orphan"]);
    accept(&ws, winner, input("w1", 2, vec![put("plan", "report")])).await;
    // The old owner, reopened, no longer owns it; its unclaimed ask is still its own.
    close(&ws, "a", false);
    assert_eq!(codes(&reject(&ws, "a", input("a2", 3, vec![put("plan", "report")])).await), ["not_owner"]);
    assert_eq!(codes(&reject(&ws, loser, input("l1", 3, vec![op("claim", "decide")])).await), ["not_orphan"]);
    // A deleted owner's section stays, under its last name, until claimed.
    accept(&ws, "c", input("c3", 3, vec![put("c-notes", "status")])).await;
    record_turn_outcome(&ws.store, "c", "t1", &project, "missing").unwrap();
    close(&ws, "c", true);
    ws.store.delete_closed_agent("c").unwrap();
    assert_eq!(rows(&ws, "SELECT COUNT(*) FROM project_brief_turns WHERE agent_id='c'"), 0);
    assert_eq!(rows(&ws, "SELECT COUNT(*) FROM project_brief_receipts WHERE agent_id='c'"), 0);
    let read = brief(&ws, "b");
    assert_eq!(section(&read, "c-notes")["owner"], json!({"agentId":"c","name":"Agent c","state":"deleted"}));
    accept(&ws, "b", input("b9", 4, vec![op("claim", "c-notes")])).await;
    assert_eq!(section(&brief(&ws, "b"), "c-notes")["owner"]["agentId"], "b");
}

#[tokio::test]
async fn topic_sub_topic_and_attachment_limits_are_rejected_with_their_codes() {
    let (_dir, ws, _project) = lab();
    let topics: Vec<Value> = (0..12).map(|n| put(&format!("t{n}"), "report")).collect();
    accept(&ws, "a", input("a1", 0, topics)).await;
    let rejected = reject(&ws, "a", input("a2", 1, vec![put("t12", "report")])).await;
    assert_eq!((codes(&rejected), rejected["problems"][0]["guide"].clone()), (vec!["topic_limit".to_owned()], json!("brief_guide limits")));
    let subs: Vec<Value> = (1..=4).map(|n| put(&format!("t0/s{n}"), "report")).collect();
    accept(&ws, "a", input("a3", 1, subs)).await;
    assert_eq!(codes(&reject(&ws, "a", input("a4", 2, vec![put("t0/s5", "report")])).await), ["topic_limit"]);
    let mut many = put("t3", "report");
    many["attachments"] = json!((0..13).map(|n| json!({"name":format!("f{n}.txt"),"url":"https://example.com"})).collect::<Vec<_>>());
    assert_eq!(codes(&reject(&ws, "a", input("a8", 2, vec![many])).await), ["attachment_limit"]);
    let changes: Vec<Value> = (0..25).map(|n| put(&format!("t4/x{n}"), "report")).collect();
    assert!(codes(&reject(&ws, "a", input("a9", 2, changes)).await).contains(&"invalid_input".to_owned()));
}

#[tokio::test]
async fn an_agent_with_three_unresolved_asks_still_puts_a_fourth_and_a_fifth() {
    // YN-11: the user wants no per-Agent cap on unresolved asks.
    let (_dir, ws, project) = lab();
    let asks: Vec<Value> = (1..=3).map(|n| put(&format!("q{n}"), "ask")).collect();
    accept(&ws, "a", input("a1", 0, asks)).await;
    // A replied ask is still unresolved.
    assert!(sections::mark_replied_live(&ws.store, &project, "q1", "Left").unwrap());
    assert_eq!(brief(&ws, "a")["you"]["openAsks"], 3);
    let fourth = call(&ws, "a", input("a2", 1, vec![put("q4", "ask")])).await.unwrap();
    assert!(fourth.is_ok(), "a fourth unresolved ask is accepted: {fourth:?}");
    let fifth = call(&ws, "a", input("a3", 2, vec![put("q5", "ask")])).await.unwrap();
    assert!(fifth.is_ok(), "a fifth unresolved ask is accepted: {fifth:?}");
    // An ask claimed from a closed Agent is added the same way.
    accept(&ws, "b", input("b1", 3, vec![put("theirs", "ask")])).await;
    close(&ws, "b", true);
    let claimed = call(&ws, "a", input("a4", 4, vec![op("claim", "theirs")])).await.unwrap();
    assert!(claimed.is_ok(), "a claimed sixth unresolved ask is accepted: {claimed:?}");
    // openAsks still counts them, as information; the contract's limits name
    // no cap (the_tools_come_from_the_contract_and_brief_get_and_update_load_without_search). brief_get carries no
    // limits (YN-192): brief_guide limits has them.
    let read = brief(&ws, "a");
    assert_eq!(read["you"]["openAsks"], 6);
    assert!(read.get("limits").is_none(), "{}", read["limits"]);
    // Needs you lists every open one; the replied q1 waits for its owner.
    let mut needs: Vec<Value> = home::build(&ws.store).unwrap()["needsYou"].as_array().unwrap().iter()
        .filter(|n| n["kind"] == "ask").map(|n| n["sectionKey"].clone()).collect();
    needs.sort_by_key(|key| key.to_string());
    assert_eq!(needs, ["q2", "q3", "q4", "q5", "theirs"].map(|key| json!(key)));
}

#[tokio::test]
async fn a_replied_ask_waits_for_its_owner_and_a_new_version_asks_again() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("a1", 0, vec![put("decide", "ask")])).await;
    let ask = |ws: &Workspace| section(&brief(ws, "a"), "decide")["ask"].clone();
    assert_eq!(ask(&ws)["state"], "open");
    let needs = |ws: &Workspace| home::build(&ws.store).unwrap()["needsYou"].as_array().unwrap().iter()
        .filter(|n| n["kind"] == "ask").map(|n| n["sectionKey"].clone()).collect::<Vec<_>>();
    assert_eq!(needs(&ws), [json!("decide")]);
    assert!(sections::mark_replied_live(&ws.store, &project, "decide", "Left: go").unwrap());
    let replied = ask(&ws);
    assert_eq!((replied["state"].clone(), replied["replyText"].clone()), (json!("replied"), json!("Left: go")));
    assert!(replied["repliedAt"].is_string());
    assert!(needs(&ws).is_empty(), "a replied ask waits for its owner, not the user");
    // Another section's update leaves it replied.
    accept(&ws, "a", input("a2", 1, vec![put("notes", "report")])).await;
    assert_eq!(ask(&ws)["state"], "replied");
    // The owner's new version is its next question: open again, for the user.
    accept(&ws, "a", input("a2b", 2, vec![put("decide", "ask")])).await;
    let again = ask(&ws);
    assert_eq!(again["state"], "open");
    assert!(again["replyText"].is_null() && again["repliedAt"].is_null(), "{again}");
    assert_eq!(needs(&ws), [json!("decide")]);
    assert!(sections::mark_replied_live(&ws.store, &project, "decide", "Right").unwrap());
    // It cannot slip away as another kind.
    assert_eq!(codes(&reject(&ws, "a", input("a3", 3, vec![put("decide", "report")])).await), ["ask_unresolved"]);
    assert_eq!(codes(&reject(&ws, "a", input("a4", 3, vec![op("remove", "decide")])).await), ["ask_unresolved"]);
    assert_eq!(codes(&reject(&ws, "b", input("b1", 3, vec![op("resolve", "decide")])).await), ["not_owner"]);
    let resolved = accept(&ws, "a", input("a5", 3, vec![op("resolve", "decide")])).await;
    assert_eq!(resolved["sections"], json!([{"key":"decide","version":3}]));
    assert!(section(&brief(&ws, "a"), "decide").is_null());
    let panel = &home::build(&ws.store).unwrap()["projects"][0];
    assert_eq!(panel["brief"]["history"][0]["ask"]["state"], "resolved");
    assert_eq!(panel["brief"]["history"][0]["history"], true);
    history_index_tests::check(&ws.store);
    assert!(!sections::mark_replied_live(&ws.store, &project, "decide", "late").unwrap());
    assert_eq!(codes(&reject(&ws, "a", input("a6", 4, vec![op("resolve", "decide")])).await), ["not_found"]);
}

#[tokio::test]
async fn brief_get_lists_your_own_replied_asks_until_you_resolve_them() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("a1", 0, vec![put("release", "ask"), put("budget", "ask")])).await;
    accept(&ws, "b", input("b1", 1, vec![put("other", "ask")])).await;
    let you = |ws: &Workspace, actor: &str| brief(ws, actor)["you"].clone();
    let keys = |you: &Value| you["repliedAsks"].as_array().unwrap().iter().map(|e| e["key"].clone()).collect::<Vec<_>>();
    // Open asks are the user's to answer: nothing for their owners to act on yet.
    assert_eq!((you(&ws, "a")["repliedAsks"].clone(), you(&ws, "a")["openAsks"].clone()), (json!([]), json!(2)));
    let long = "x".repeat(400);
    assert!(sections::mark_replied_live(&ws.store, &project, "release", &format!("Left: {long}")).unwrap());
    assert!(sections::mark_replied_live(&ws.store, &project, "other", "Right").unwrap());
    let entry = you(&ws, "a")["repliedAsks"].clone();
    assert_eq!(keys(&you(&ws, "a")), [json!("release")], "{entry}");
    let entry = &entry[0];
    assert_eq!((entry["title"].clone(), entry["updatedSinceReply"].clone()), (json!("About release"), json!(false)));
    assert_eq!(entry["repliedAt"], section(&brief(&ws, "a"), "release")["ask"]["repliedAt"]);
    // In short: the section beside it carries the whole reply.
    let reply = entry["reply"].as_str().unwrap();
    assert_eq!(reply.chars().count(), 301, "{reply}");
    assert!(reply.starts_with("Left: x") && reply.ends_with('…'), "{reply}");
    assert_eq!(section(&brief(&ws, "a"), "release")["ask"]["replyText"], json!(format!("Left: {long}")));
    // Only the caller's own; a replied ask still counts as unresolved.
    assert_eq!(keys(&you(&ws, "b")), [json!("other")]);
    assert_eq!(you(&ws, "a")["openAsks"], 2);
    // A second reply is the same entry with the latest answer.
    assert!(sections::mark_replied_live(&ws.store, &project, "release", "Right").unwrap());
    assert_eq!((keys(&you(&ws, "a")), you(&ws, "a")["repliedAsks"][0]["reply"].clone()), (vec![json!("release")], json!("Right")));
    // Progress after the reply (an edit) keeps it replied and says so.
    accept(&ws, "a", input("a2", 2, vec![edit("release", json!({"note":markdown("Started; waiting for CI.")}))])).await;
    let entry = you(&ws, "a")["repliedAsks"][0].clone();
    assert_eq!((entry["key"].clone(), entry["updatedSinceReply"].clone()), (json!("release"), json!(true)));
    assert_eq!(section(&brief(&ws, "a"), "release")["ask"]["state"], "replied");
    // Resolving it ends it.
    accept(&ws, "a", input("a3", 3, vec![op("resolve", "release")])).await;
    assert_eq!((you(&ws, "a")["repliedAsks"].clone(), you(&ws, "a")["openAsks"].clone()), (json!([]), json!(1)));
    // An Ask-only member reads and resolves its own the same way.
    set_leads(&ws, &project, &["a"]);
    let only = you(&ws, "b");
    assert_eq!((only["capabilities"]["editContent"].clone(), keys(&only)), (json!(false), vec![json!("other")]));
    accept(&ws, "b", input("b2", 4, vec![op("resolve", "other")])).await;
    assert_eq!(you(&ws, "b")["repliedAsks"], json!([]));
}

#[tokio::test]
async fn a_deferred_ask_leaves_needs_you_until_its_time() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("a1", 0, vec![put("decide", "ask"), put("plan", "report")])).await;
    // Home's Needs you, and the Asks push notifications compare (T-200): the same.
    let asks = |ws: &Workspace| {
        let shown = home::build(&ws.store).unwrap()["needsYou"].as_array().unwrap().iter().filter(|n| n["kind"] == "ask").count();
        let pushed = open_asks(&ws.store).unwrap();
        assert_eq!(pushed.len(), shown);
        assert!(pushed.iter().all(|ask| ask.project == project && ask.key == "decide" && ask.owner_id == "a" && ask.owner_name == "Agent a"));
        shown
    };
    assert_eq!(asks(&ws), 1);
    let later = (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339();
    sections::defer(&ws.store, &project, "decide", Some(&later)).unwrap();
    assert_eq!(asks(&ws), 0);
    assert!(section(&brief(&ws, "a"), "decide")["ask"]["deferredUntil"].is_string());
    sections::defer(&ws.store, &project, "decide", Some("2020-01-01T00:00:00Z")).unwrap();
    assert_eq!(asks(&ws), 1);
    sections::defer(&ws.store, &project, "decide", None).unwrap();
    assert_eq!(asks(&ws), 1);
    assert!(sections::defer(&ws.store, &project, "plan", None).unwrap_err().to_string().starts_with("not_ask"));
    assert!(sections::defer(&ws.store, &project, "decide", Some("tomorrow")).is_err());
}

#[tokio::test]
async fn seen_records_only_the_version_shown_and_a_seen_report_moves_to_history() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("a1", 0, vec![put("result", "report"), put("load", "status")])).await;
    accept(&ws, "a", input("a2", 1, vec![put("result", "report")])).await;
    // The user saw version 1 while version 2 existed: it stays unseen.
    let marked = sections::mark_seen(&ws.store, &project, &[("result".into(), 1)]).unwrap();
    assert_eq!((marked["unseen"].clone(), marked["archived"].clone()), (json!(2), json!([])));
    assert_eq!(section(&brief(&ws, "a"), "result")["seen"]["version"], 1);
    // A version beyond what exists is recorded as what exists; the report goes.
    let marked = sections::mark_seen(&ws.store, &project, &[("result".into(), 9), ("load".into(), 1), ("gone".into(), 1)]).unwrap();
    assert_eq!(marked["seen"], json!([{"key":"result","version":2},{"key":"load","version":1}]));
    assert_eq!((marked["unseen"].clone(), marked["archived"].clone()), (json!(0), json!(["result"])));
    let panel = &home::build(&ws.store).unwrap()["projects"][0];
    assert_eq!(panel["unseen"], 0);
    assert_eq!(panel["brief"]["sections"].as_array().unwrap().len(), 1, "a status stays");
    assert_eq!(panel["brief"]["history"][0]["key"], "result");
    assert_eq!(panel["brief"]["history"][0]["seen"]["version"], 2);
    history_index_tests::check(&ws.store);
    // Written again, it is newer than anything seen.
    let again = accept(&ws, "a", input("a3", 2, vec![put("result", "report")])).await;
    assert_eq!(again["sections"], json!([{"key":"result","version":3}]));
    assert_eq!(home::build(&ws.store).unwrap()["projects"][0]["unseen"], 1);
    // Marks never change versions.
    assert_eq!(version(&ws, &project), 3);
}

#[tokio::test]
async fn attachments_are_snapshots_on_the_core_host_and_references_otherwise() {
    let (dir, ws, project) = lab();
    let files = dir.path().join("files");
    std::fs::create_dir_all(files.join("folder")).unwrap();
    std::fs::write(files.join("loss.csv"), "step,loss\n1,0.5\n").unwrap();
    let big = std::fs::File::create(files.join("weights.bin")).unwrap();
    big.set_len(SNAPSHOT_FILE_BYTES + 1).unwrap();
    let path = |name: &str| files.join(name).to_string_lossy().into_owned();
    let mut change = put("run", "report");
    change["attachments"] = json!([
        {"name":"loss.csv","path":path("loss.csv"),"caption":"Loss"},
        {"name":"weights.bin","path":path("weights.bin")},
        {"name":"folder","path":path("folder")},
        {"name":"missing.log","path":path("missing.log")},
        {"name":"paper","url":"https://example.com/paper"},
    ]);
    accept(&ws, "a", input("a1", 0, vec![change])).await;
    let shown = section(&brief(&ws, "a"), "run")["attachments"].clone();
    let snapshot = &shown[0];
    assert_eq!(
        (snapshot["kind"].clone(), snapshot["mime"].clone(), snapshot["size"].clone(), snapshot["snapshot"].clone(), snapshot["mayChange"].clone()),
        (json!("data"), json!("text/csv"), json!(16), json!(true), json!(false))
    );
    assert!(snapshot.get("path").is_none() && snapshot.get("sha256").is_none(), "{snapshot}");
    // What it holds, for Home to compare versions by (R-107); a reference has none.
    assert_eq!(snapshot["contentId"].as_str().map(str::len), Some(32), "{snapshot}");
    assert!(shown[1].get("contentId").is_none(), "{}", shown[1]);
    assert_eq!(snapshot["caption"], "Loss");
    let large = &shown[1];
    assert_eq!((large["snapshot"].clone(), large["mayChange"].clone(), large["size"].clone()), (json!(false), json!(true), json!(SNAPSHOT_FILE_BYTES + 1)));
    assert_eq!(large["path"], path("weights.bin"));
    for reference in [&shown[2], &shown[3]] {
        assert_eq!((reference["snapshot"].clone(), reference["mayChange"].clone()), (json!(false), json!(true)), "{reference}");
    }
    assert_eq!((shown[4]["kind"].clone(), shown[4]["url"].clone()), (json!("link"), json!("https://example.com/paper")));
    // The snapshot is kept by content, and served as it was when written.
    std::fs::write(files.join("loss.csv"), "step,loss\n1,0.9\n").unwrap();
    let cache = attachments::dir(&ws.data_dir);
    let (file, mime) = attachments::snapshot_file(&ws.store, &cache, &project, "run", "loss.csv", None).unwrap().ok().unwrap();
    assert_eq!((std::fs::read_to_string(file).unwrap(), mime), ("step,loss\n1,0.5\n".to_owned(), "text/csv".to_owned()));
    let reference = attachments::snapshot_file(&ws.store, &cache, &project, "run", "weights.bin", None).unwrap().err().unwrap();
    assert_eq!(reference.code, "not_snapshot");
    // Yuzuno's own data is never attached; a path must be absolute.
    let mut own = put("own", "report");
    own["attachments"] = json!([{"name":"db","path":ws.data_dir.join("workspace.sqlite")},{"name":"rel","path":"notes.txt"}]);
    let rejected = reject(&ws, "a", input("a2", 1, vec![own])).await;
    assert_eq!(codes(&rejected), ["attachment_path", "attachment_path"]);
    assert_eq!(rejected["problems"][0]["path"], "changes[0].attachments[0].path");
    // A remote Agent's files are only referenced.
    ws.store.update("b", "test/remote", &json!({}), |d| {
        d.agent.remote = Some(serde_json::from_value(json!({"machine":{"id":"m","name":"lab_host","target":"lab_host","codex":"codex","defaultCwd":"/"},"runtime":null})).unwrap());
    }).unwrap();
    let mut remote = put("remote", "report");
    remote["attachments"] = json!([{"name":"loss.csv","path":path("loss.csv")}]);
    accept(&ws, "b", input("b1", 1, vec![remote])).await;
    assert_eq!(section(&brief(&ws, "b"), "remote")["attachments"][0]["snapshot"], false);
    assert_eq!(std::fs::read_dir(&cache).unwrap().count(), 1);
}

/// A synthetic picture of `format`, `width` by `height`.
fn picture(format: image::ImageFormat, width: u32, height: u32) -> Vec<u8> {
    let mut bytes = std::io::Cursor::new(vec![]);
    image::RgbImage::from_pixel(width, height, image::Rgb([90, 130, 170])).write_to(&mut bytes, format).unwrap();
    bytes.into_inner()
}

/// EXIF as a camera writes it for a picture taken turned: orientation 6, a
/// quarter clockwise (big-endian TIFF, one entry).
const QUARTER_EXIF: &[u8] = b"MM\x00\x2a\x00\x00\x00\x08\x00\x01\x01\x12\x00\x03\x00\x00\x00\x01\x00\x06\x00\x00\x00\x00\x00\x00";

/// `jpeg` with QUARTER_EXIF in an APP1 segment, after its JFIF one.
fn turned_jpeg(jpeg: &[u8]) -> Vec<u8> {
    let at = if jpeg[2..4] == [0xFF, 0xE0] { 4 + usize::from(u16::from_be_bytes([jpeg[4], jpeg[5]])) } else { 2 };
    let mut segment = vec![0xFF, 0xE1];
    segment.extend(u16::try_from(2 + 6 + QUARTER_EXIF.len()).unwrap().to_be_bytes());
    segment.extend(b"Exif\0\0");
    segment.extend(QUARTER_EXIF);
    [&jpeg[..at], &segment, &jpeg[at..]].concat()
}

/// `png` with QUARTER_EXIF in an eXIf chunk, after its IHDR.
fn turned_png(png: &[u8]) -> Vec<u8> {
    let crc = |bytes: &[u8]| {
        let mut crc = !0u32;
        for &byte in bytes {
            crc ^= u32::from(byte);
            for _ in 0..8 {
                crc = if crc & 1 == 1 { (crc >> 1) ^ 0xEDB8_8320 } else { crc >> 1 };
            }
        }
        !crc
    };
    let typed = [b"eXIf".as_slice(), QUARTER_EXIF].concat();
    let mut chunk = u32::try_from(QUARTER_EXIF.len()).unwrap().to_be_bytes().to_vec();
    chunk.extend(&typed);
    chunk.extend(crc(&typed).to_be_bytes());
    let at = 8 + 25;
    [&png[..at], &chunk, &png[at..]].concat()
}

#[tokio::test]
async fn a_kept_image_has_the_size_core_read_from_its_header_and_nothing_else_has_one() {
    let (dir, ws, project) = lab();
    let files = dir.path().join("pictures");
    std::fs::create_dir_all(&files).unwrap();
    let file = |name: &str, bytes: &[u8]| {
        std::fs::write(files.join(name), bytes).unwrap();
        files.join(name).to_string_lossy().into_owned()
    };
    let jpeg = picture(image::ImageFormat::Jpeg, 40, 20);
    let png = picture(image::ImageFormat::Png, 40, 20);
    let wide = file("wide.png", &png);
    let big = std::fs::File::create(files.join("big.png")).unwrap();
    big.set_len(SNAPSHOT_FILE_BYTES + 1).unwrap();
    let mut change = put("shots", "report");
    change["attachments"] = json!([
        {"name":"wide.png","path":wide},
        {"name":"plain.jpg","path":file("plain.jpg", &jpeg)},
        {"name":"turned.jpg","path":file("turned.jpg", &turned_jpeg(&jpeg))},
        {"name":"turned.png","path":file("turned.png", &turned_png(&png))},
        {"name":"broken.png","path":file("broken.png", b"\x89PNG\r\n\x1a\nnot a picture")},
        {"name":"tall.png","path":file("tall.png", &picture(image::ImageFormat::Png, 1, 70_000))},
        {"name":"moving.gif","path":file("moving.gif", b"GIF89a\x10\x00\x10\x00\x00\x00\x00;")},
        {"name":"claimed.png","path":wide,"width":900,"height":900},
        {"name":"big.png","path":files.join("big.png")},
        {"name":"linked.png","url":"https://example.com/linked.png"},
        {"name":"plain.webp","path":file("plain.webp", &picture(image::ImageFormat::WebP, 40, 20))},
    ]);
    accept(&ws, "a", input("a1", 0, vec![change])).await;
    let shown = section(&brief(&ws, "a"), "shots")["attachments"].clone();
    let size = |at: usize| (shown[at]["name"].clone(), shown[at].get("width").cloned(), shown[at].get("height").cloned());
    let sized = |at: usize, width: u32, height: u32| (shown[at]["name"].clone(), Some(json!(width)), Some(json!(height)));
    let without = |at: usize| (shown[at]["name"].clone(), None, None);
    assert_eq!(size(0), sized(0, 40, 20));
    assert_eq!(size(1), sized(1, 40, 20));
    // Drawn turned, as a browser draws it: as wide as it is stored high.
    assert_eq!(size(2), sized(2, 20, 40));
    // A PNG that says to turn it: browsers do not all do, so no shape is given.
    assert_eq!(size(3), without(3));
    // Not a picture, past the longest side, or a format Core reads no size of:
    // each is kept all the same, without a size.
    for at in [4, 5, 6] {
        assert_eq!(size(at), without(at));
        assert_eq!((shown[at]["kind"].clone(), shown[at]["snapshot"].clone()), (json!("image"), json!(true)), "{}", shown[at]);
    }
    // What an Agent says of a size is not taken: Core reads its own.
    assert_eq!(size(7), sized(7, 40, 20));
    // A file only referenced, or a link, has no bytes Core read.
    assert_eq!(shown[8]["snapshot"], false);
    assert_eq!(size(8), without(8));
    assert_eq!(shown[9]["kind"], "link");
    assert_eq!(size(9), without(9));
    assert_eq!(size(10), sized(10, 40, 20));
    // Home shows the same.
    let home = &home::build(&ws.store).unwrap()["projects"][0]["brief"]["sections"][0]["attachments"];
    assert_eq!((home[2]["width"].clone(), home[2]["height"].clone()), (json!(20), json!(40)));

    // Released into history, a snapshot is a reference and its size goes with it.
    sections::mark_seen(&ws.store, &project, &[("shots".into(), 1)]).unwrap();
    let mut writer = ws.store.db.write().unwrap();
    let tx = writer.transaction().unwrap();
    attachments::prune(&tx, &project, 0).unwrap();
    tx.commit().unwrap();
    drop(writer);
    let stored: String = ws.store.db.read().unwrap()
        .query_row("SELECT data FROM project_brief_sections WHERE key='shots' AND live=0", [], |r| r.get(0)).unwrap();
    let stored: Value = serde_json::from_str(&stored).unwrap();
    let released = &stored["attachments"][0];
    assert_eq!((released["snapshot"].clone(), released.get("width"), released.get("height")), (json!(false), None, None), "{released}");
    let history = &home::build(&ws.store).unwrap()["projects"][0]["brief"]["history"][0]["attachments"];
    assert!(history.as_array().unwrap().iter().all(|shown| shown.get("width").is_none() && shown.get("height").is_none()), "{history}");
    history_index_tests::check(&ws.store);
}

/// The test binary's allocator, armed only in a test process of its own
/// (`kept_apart`).
use crate::test_alloc::{ARMED, ARMED_LIMIT, LARGEST};

const APART: &str = "YUZUNO_TEST_KEPT_APART";

/// Keeps `bytes()` as the image `name` through Core in a test process of its
/// own, the allocator armed while Core reads and keeps it. In that process,
/// says what Core kept and the largest allocation asked for, and returns
/// None; here, returns them, after asserting that the process ended well
/// (refusing an allocation aborts it). `test` is the calling test's name.
fn kept_apart(test: &str, name: &str, bytes: fn() -> Vec<u8>) -> Option<(Value, usize)> {
    let test = format!("{}::{test}", module_path!().split_once("::").unwrap().1);
    if std::env::var(APART).as_deref() == Ok(test.as_str()) {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        runtime.block_on(async {
            let (dir, ws, _) = lab();
            let path = dir.path().join(name);
            std::fs::write(&path, bytes()).unwrap();
            let mut change = put("shots", "report");
            change["attachments"] = json!([{"name":name,"path":path}]);
            ARMED.store(true, std::sync::atomic::Ordering::SeqCst);
            accept(&ws, "a", input("a1", 0, vec![change])).await;
            ARMED.store(false, std::sync::atomic::Ordering::SeqCst);
            let kept = section(&brief(&ws, "a"), "shots")["attachments"][0].clone();
            println!("{APART}={}", json!({"kept":kept,"largest":LARGEST.load(std::sync::atomic::Ordering::SeqCst)}));
        });
        return None;
    }
    let out = std::process::Command::new(std::env::current_exe().unwrap())
        .args([test.as_str(), "--exact", "--nocapture", "--test-threads=1"])
        .env(APART, &test)
        .output()
        .unwrap();
    let (said, err) = (String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    let tail: String = err.lines().rev().take(8).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
    assert!(out.status.success(), "Core kept {name} asking for no allocation past {ARMED_LIMIT} bytes: {}\n{tail}", out.status);
    // The test harness prints the test's name, then what it says, on one line.
    let marker = format!("{APART}=");
    let line = said.lines().find_map(|line| line.split_once(marker.as_str()).map(|(_, said)| said))
        .unwrap_or_else(|| panic!("what the process kept, in what it said:\n{said}"));
    let report: Value = serde_json::from_str(line).unwrap();
    let largest = usize::try_from(report["largest"].as_u64().unwrap()).unwrap();
    println!("{name}: kept {}, the largest allocation asked for meanwhile {largest} bytes", report["kept"]);
    Some((report["kept"].clone(), largest))
}

/// A WebP whose EXIF chunk says it is 4 GiB long: VP8X, a 40 x 20 lossless
/// image, then that chunk's head and 16 bytes.
fn webp_with_a_4_gib_exif() -> Vec<u8> {
    let lossless = picture(image::ImageFormat::WebP, 40, 20);
    let mut body = b"WEBPVP8X\x0a\x00\x00\x00\x08\x00\x00\x00".to_vec();
    body.extend(&39u32.to_le_bytes()[..3]);
    body.extend(&19u32.to_le_bytes()[..3]);
    body.extend(&lossless[12..]);
    body.extend(b"EXIF");
    body.extend(0xFFFF_FFF0u32.to_le_bytes());
    body.extend([0; 16]);
    [b"RIFF".as_slice(), &u32::try_from(body.len()).unwrap().to_le_bytes()[..], &body[..]].concat()
}

/// A 40 x 20 PNG whose ICC profile, 32 KiB or so compressed, inflates to
/// 32 MiB of zeros: written a block at a time, so writing it asks for little.
fn png_with_a_32_mib_profile() -> Vec<u8> {
    use std::io::Write;
    let png = picture(image::ImageFormat::Png, 40, 20);
    let mut zlib = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::best());
    let zeros = [0u8; 64 * 1024];
    for _ in 0..512 {
        zlib.write_all(&zeros).unwrap();
    }
    let typed = [b"iCCPprofile\0\0".as_slice(), &zlib.finish().unwrap()[..]].concat();
    let mut crc = flate2::Crc::new();
    crc.update(&typed);
    let mut chunk = u32::try_from(typed.len() - 4).unwrap().to_be_bytes().to_vec();
    chunk.extend(&typed);
    chunk.extend(crc.sum().to_be_bytes());
    [&png[..33], &chunk[..], &png[33..]].concat()
}

#[test]
fn a_webp_whose_exif_chunk_says_4_gib_is_kept_without_core_asking_for_it() {
    let Some((kept, largest)) = kept_apart("a_webp_whose_exif_chunk_says_4_gib_is_kept_without_core_asking_for_it",
        "lying.webp", webp_with_a_4_gib_exif) else { return };
    // Kept, as an image Core gives no size: the chunk runs past the bytes.
    assert_eq!((kept["kind"].clone(), kept["snapshot"].clone()), (json!("image"), json!(true)), "{kept}");
    assert_eq!((kept.get("width"), kept.get("height")), (None, None), "{kept}");
    assert!(largest < 4 << 20, "the largest allocation while Core kept it: {largest} bytes");
}

#[test]
fn a_png_whose_icc_profile_inflates_to_32_mib_is_sized_without_inflating_it() {
    let Some((kept, largest)) = kept_apart("a_png_whose_icc_profile_inflates_to_32_mib_is_sized_without_inflating_it",
        "profiled.png", png_with_a_32_mib_profile) else { return };
    // Its header gives its size; its profile is passed by its length.
    assert_eq!((kept["kind"].clone(), kept["width"].clone(), kept["height"].clone()), (json!("image"), json!(40), json!(20)), "{kept}");
    assert!(largest < 4 << 20, "the largest allocation while Core kept it: {largest} bytes");
}

fn attach(file: &std::path::Path) -> Value {
    json!([{"name":file.file_name().unwrap().to_string_lossy(),"path":file}])
}

#[tokio::test]
async fn pruning_and_clearing_never_remove_a_snapshot_a_live_section_shows() {
    let (dir, ws, project) = lab();
    let file = |name: &str, bytes: usize| {
        let path = dir.path().join(name);
        std::fs::write(&path, "x".repeat(bytes) + name).unwrap();
        path
    };
    let (one, two, three) = (file("one.txt", 10), file("two.txt", 20), file("three.txt", 40));
    let mut changes = vec![];
    for (key, path) in [("one", &one), ("two", &two), ("three", &three)] {
        let mut change = put(key, "report");
        change["attachments"] = attach(path);
        changes.push(change);
    }
    // "copy" shows the same bytes as "two".
    let mut copy = put("copy", "report");
    copy["attachments"] = attach(&two);
    changes.push(copy);
    accept(&ws, "a", input("a1", 0, changes)).await;
    sections::mark_seen(&ws.store, &project, &[("one".into(), 1), ("copy".into(), 1)]).unwrap();
    let cache = attachments::dir(&ws.data_dir);
    let files = || std::fs::read_dir(&cache).unwrap().count();
    assert_eq!(files(), 3);
    let total = |ws: &Workspace| attachments::snapshot_bytes(&ws.store.db.read().unwrap(), &project).unwrap();
    // one.txt, two.txt (shown twice, counted once) and three.txt.
    assert_eq!(total(&ws), 17 + 27 + 49);
    let prune = |cap: u64| {
        let mut writer = ws.store.db.write().unwrap();
        let tx = writer.transaction().unwrap();
        let within = attachments::prune(&tx, &project, cap).unwrap();
        tx.commit().unwrap();
        within
    };
    // Oldest history first: "one" (then "copy", whose bytes "two" still shows).
    assert!(prune(total(&ws) - 1));
    let history = &home::build(&ws.store).unwrap()["projects"][0]["brief"]["history"];
    let kept: Vec<(Value, Value)> = history.as_array().unwrap().iter().map(|s| (s["key"].clone(), s["attachments"][0]["snapshot"].clone())).collect();
    assert!(kept.contains(&(json!("one"), json!(false))) && kept.contains(&(json!("copy"), json!(true))), "{kept:?}");
    history_index_tests::check(&ws.store);
    // The live sections alone are over this: nothing they show is released.
    assert!(!prune(10));
    assert_eq!(total(&ws), 27 + 49);
    let live = &home::build(&ws.store).unwrap()["projects"][0]["brief"]["sections"];
    assert!(live.as_array().unwrap().iter().all(|s| s["attachments"][0]["snapshot"] == true));
    attachments::collect_garbage(&ws.store, &cache).unwrap();
    assert_eq!(files(), 2, "one's file goes; two's stays though history no longer keeps it");
    let cleared = attachments::clear(&ws.store, &cache).unwrap();
    assert_eq!(cleared["removedFiles"], 0);
    assert_eq!(files(), 2);
    let (two_file, _) = attachments::snapshot_file(&ws.store, &cache, &project, "two", "two.txt", None).unwrap().ok().unwrap();
    assert!(two_file.is_file());
}

#[tokio::test]
async fn charts_read_snapshot_data_downsampled_per_series() {
    let (dir, ws, project) = lab();
    let mut csv = String::from("step,loss,\"acc, %\"\n");
    for step in 0..20_000 {
        csv.push_str(&format!("{step},{},{}\n", 1.0 / (step as f64 + 1.0), if step % 2 == 0 { "0.5".to_owned() } else { String::new() }));
    }
    let log = dir.path().join("log.csv");
    std::fs::write(&log, csv).unwrap();
    let rows = dir.path().join("rows.jsonl");
    std::fs::write(&rows, (0..100).map(|n| json!({"name":format!("run-{n}"),"score":n}).to_string() + "\n").collect::<String>()).unwrap();
    let chart = |kind: &str, attachment: &str, x: &str, series: Value| json!({"type":kind,"props":{"id":"c","title":"Chart",
        "x":{"label":"X"},"y":{"label":"Y"},"data":{"attachment":attachment,"x":x,"series":series}}});
    let mut change = put("curves", "report");
    change["body"] = json!({"root":"body","elements":{"body":{"type":"BriefBody","props":{},"children":["curve","bars","scatter"]},
        "curve":chart("LineChart", "log.csv", "step", json!([{"name":"loss","column":"loss"},{"name":"acc","column":"acc, %"}])),
        "bars":chart("BarChart", "rows.jsonl", "name", json!([{"name":"score","column":"score"}])),
        "scatter":chart("ScatterChart", "rows.jsonl", "name", json!([{"name":"score","column":"score"}]))}});
    change["attachments"] = json!([{"name":"log.csv","path":log},{"name":"rows.jsonl","path":rows},{"name":"paper","url":"https://example.com"}]);
    accept(&ws, "a", input("a1", 0, vec![change])).await;
    let cache = attachments::dir(&ws.data_dir);
    let read = |element: &str| attachments::chart(&ws.store, &cache, &project, "curves", element, None).unwrap();
    let curve = read("curve").ok().unwrap();
    assert_eq!((curve["downsampled"].clone(), curve["sourcePoints"].clone()), (json!(true), json!(30_000)));
    let loss = curve["series"][0]["points"].as_array().unwrap();
    assert_eq!(loss.len(), attachments::CHART_POINTS);
    assert_eq!((loss[0].clone(), loss.last().unwrap()[0].clone()), (json!([0.0, 1.0]), json!(19_999.0)));
    // Rows without a number are left out, not drawn as zero.
    assert_eq!(curve["series"][1]["points"].as_array().unwrap().len(), attachments::CHART_POINTS);
    assert_eq!((curve["x"].clone(), curve["series"][1]["name"].clone()), (json!({"label":"X"}), json!("acc")));
    let bars = read("bars").ok().unwrap();
    assert_eq!((bars["downsampled"].clone(), bars["series"][0]["points"][3].clone()), (json!(false), json!(["run-3", 3.0])));
    assert_eq!(read("scatter").ok().unwrap()["sourcePoints"], 0, "a scatter needs numeric x");
    assert_eq!(read("body").err().unwrap().code, "element_not_found");
    assert_eq!(read("nothing").err().unwrap().code, "element_not_found");
    let missing = attachments::chart(&ws.store, &cache, &project, "other", "curve", None).unwrap().err().unwrap();
    assert_eq!(missing.code, "section_not_found");
}

#[test]
fn downsampling_keeps_the_ends_and_the_shape() {
    let points: Vec<(f64, f64)> = (0..10_000).map(|x| (x as f64, if x == 4321 { 100.0 } else { (x as f64 / 100.0).sin() })).collect();
    let kept = attachments::lttb(&points, 500);
    assert_eq!(kept.len(), 500);
    assert_eq!((kept[0], *kept.last().unwrap()), (0, 9_999));
    assert!(kept.windows(2).all(|pair| pair[0] < pair[1]));
    assert!(kept.contains(&4321), "a spike survives");
    assert_eq!(attachments::lttb(&points[..10], 500), (0..10).collect::<Vec<_>>());
}

/// T-42: Needs you lists an Agent's open asynchronous questions beside the
/// requests, by Project priority and then wait, each naming the question to
/// open; and a Claude AskUserQuestion is titled by what it asks.
#[tokio::test]
async fn home_lists_open_questions_and_titles_claude_questions_by_what_they_ask() {
    let (_dir, ws, first) = lab();
    let item = json!({"id":"q1","type":"agentMessage","delivery":"async","status":"completed","text":"Which?",
        "questions":[{"title":"Which branch?","options":["main","next"]}]});
    let data = json!({"threadId":"session-a","turnId":"t1","item":item});
    ws.store.record_stream("a", crate::store::route("item/completed", &data), "item/completed", &data).unwrap();
    ws.store.update("b", "test/pending", &json!({}), |d| {
        d.pending.push(serde_json::from_value(json!({"id":"ask-1","agentId":"b","method":"claude/canUseTool",
            "params":{"toolName":"AskUserQuestion","turnId":"t1","input":{"questions":[{"question":"Which file?","options":[]}]}},
            "createdAt":"2026-01-01T00:00:00Z"})).unwrap());
    }).unwrap();
    let view = home::build(&ws.store).unwrap();
    let needs = view["needsYou"].as_array().unwrap();
    assert_eq!(needs.iter().map(|n| n["kind"].clone()).collect::<Vec<_>>(), [json!("approval"), json!("question")], "{needs:?}");
    assert_eq!(needs[0]["title"], "Which file?");
    let question = &needs[1];
    assert_eq!((question["agentId"].as_str(), question["projectId"].as_str()), (Some("a"), Some(first.as_str())));
    assert_eq!((question["turnId"].as_str(), question["itemId"].as_str(), question["title"].as_str()),
        (Some("t1"), Some("q1"), Some("Which branch?")));
    assert!(question["since"].as_str().is_some_and(|at| chrono::DateTime::parse_from_rfc3339(at).is_ok()), "{question}");
    // The question counts toward Agent a's pending_count, not its requests.
    let a = ws.store.agents().unwrap().into_iter().find(|a| a.id == "a").unwrap();
    assert_eq!((a.pending_count, a.open_questions, a.native_requests()), (1, 1, 0));
}

#[tokio::test]
async fn home_orders_projects_and_needs_you_by_priority_then_wait() {
    let (_dir, ws, first) = lab();
    let second = ws.store.create_project("Research", BTreeMap::new()).unwrap().id;
    ws.store.insert(&agent("e")).unwrap();
    ws.store.set_agent_project("e", Some(&second)).unwrap();
    running(&ws, "e", "t1");
    accept(&ws, "a", input("a1", 0, vec![put("decide", "ask"), put("plan", "report")])).await;
    accept(&ws, "e", input("e1", 0, vec![put("pick", "ask")])).await;
    ws.store.update("b", "test/pending", &json!({}), |d| {
        d.pending.push(serde_json::from_value(json!({"id":"req-1","agentId":"b","method":"item/commandExecution/requestApproval",
            "params":{"command":"rm -rf build","turnId":"t1"},"createdAt":"2026-01-01T00:00:00Z"})).unwrap());
        d.agent.error = Some("Rate limited".into());
    }).unwrap();
    record_turn_outcome(&ws.store, "c", "t0", &first, "remindFailed").unwrap();
    record_turn_outcome(&ws.store, "c", "t1", &first, "updated").unwrap();
    // A live Job filed under the second Project's task, though its Agent is in the first.
    let task = ws.store.collaboration_call(None, "task_create", json!({"requestId":"t","title":"Train","projectId":second})).unwrap();
    let task_id: String = ws.store.db.read().unwrap().query_row("SELECT id FROM collaboration_tasks", [], |r| r.get(0)).unwrap();
    ws.store.db.write().unwrap().execute("INSERT INTO local_jobs(id,task_id,agent_id,status,data) VALUES('job-1',?1,'a','queued',?2)",
        rusqlite::params![task_id, json!({"name":"train","agent":{"name":"Agent a"},"taskRef":task["task"]["id"]}).to_string()]).unwrap();
    let view = home::build(&ws.store).unwrap();
    assert_eq!(view["order"], json!([first, second]));
    let needs: Vec<(Value, Value)> = view["needsYou"].as_array().unwrap().iter().map(|n| (n["kind"].clone(), n["projectId"].clone())).collect();
    assert_eq!(needs, [(json!("approval"), json!(first)), (json!("ask"), json!(first)), (json!("ask"), json!(second))]);
    assert_eq!(view["needsYou"][0]["title"], "rm -rf build");
    let panel = &view["projects"][0];
    assert_eq!(panel["project"]["id"], first);
    assert_eq!(panel["agents"], json!({"working":3,"idle":0,"waiting":0,"error":0,"offline":0,"total":3}));
    assert_eq!(panel["errors"][0]["message"], "Rate limited");
    assert_eq!((panel["pending"][0]["id"].clone(), panel["pending"][0]["agentName"].clone()), (json!("req-1"), json!("Agent b")));
    assert_eq!(panel["missing"], json!([{"agentId":"c","agentName":"Agent c","turnId":"t0","at":panel["missing"][0]["at"],"outcome":"remindFailed"}]));
    assert_eq!(panel["unseen"], 2);
    assert_eq!(panel["jobs"], json!([]));
    assert_eq!(view["projects"][1]["jobs"][0]["name"], "train");
    assert_eq!(view["projects"][1]["jobs"][0]["agentName"], "Agent a");
    // The user's order puts the second Project first, panels and strip alike.
    assert_eq!(home::set_order(&ws.store, &[second.clone()]).unwrap(), [second.clone(), first.clone()]);
    let view = home::build(&ws.store).unwrap();
    assert_eq!(view["projects"][0]["project"]["id"], second);
    assert_eq!(view["needsYou"][0]["projectId"], second);
    assert!(home::set_order(&ws.store, &["nope".into()]).is_err());
    assert!(home::set_order(&ws.store, &[first.clone(), first.clone()]).is_err());
    // An archived Project leaves Home and needs no Brief.
    ws.store.update_project(&second, crate::projects::ProjectChange { name: None, key: None, default_dirs: BTreeMap::new(), archived: Some(true) }).unwrap();
    assert_eq!(home::build(&ws.store).unwrap()["order"], json!([first]));
    assert_eq!(agent_edits_brief(&ws.store, "e").unwrap(), None);
}

/// Home lists an Agent's waiting requests as its record has them, held or
/// not, without reading the whole record (T-120): it is rebuilt on every
/// change while one waits.
#[tokio::test]
async fn home_lists_waiting_requests_without_reading_whole_records() {
    let (_dir, ws, project) = lab();
    ws.store.update("b", "test/pending", &json!({}), |d| {
        d.pending.push(serde_json::from_value(json!({"id":"req-1","agentId":"b","method":"item/commandExecution/requestApproval",
            "params":{"command":"rm -rf build","turnId":"t1"},"createdAt":"2026-01-01T00:00:00Z"})).unwrap());
    }).unwrap();
    let listed = |ws: &Workspace| {
        let reads = ws.store.detail_reads("b");
        let view = home::build(&ws.store).unwrap();
        assert_eq!(ws.store.detail_reads("b"), reads, "Home read a whole record");
        assert_eq!(view["projects"][0]["project"]["id"], project);
        assert_eq!(view["needsYou"][0]["requestId"], "req-1");
        let mut requests = view["projects"][0]["pending"].clone();
        for request in requests.as_array_mut().unwrap() {
            assert_eq!(request.as_object_mut().unwrap().remove("agentName"), Some(json!("Agent b")));
        }
        requests
    };
    // Held, as a record is after every commit.
    let held = listed(&ws);
    assert_eq!(held, serde_json::to_value(ws.store.detail("b").unwrap().pending).unwrap());
    // Released, as a record idle since it was written is.
    assert!(ws.store.release_for_test("b"), "the record was held");
    assert_eq!(listed(&ws), held);
    assert!(!ws.store.release_for_test("b"), "listing held it again");
    assert_eq!(held[0]["params"]["command"], "rm -rf build");
}

#[tokio::test]
async fn live_references_show_core_state_or_not_found() {
    let (_dir, ws, project) = lab();
    let task = ws.store.collaboration_call(None, "task_create", json!({"requestId":"t","title":"Ship it","status":"doing"})).unwrap();
    let id = task["task"]["id"].as_str().unwrap().to_owned();
    let mut change = put("refs", "report");
    change["body"] = json!({"root":"body","elements":{"body":{"type":"BriefBody","props":{},"children":["refs"]},
        "refs":{"type":"LiveRefs","props":{"items":[{"kind":"task","id":id},{"kind":"agent","id":"b"},
            {"kind":"job","id":"nope"},{"kind":"machine","id":"local"}]}}}});
    accept(&ws, "a", input("a1", 0, vec![change])).await;
    let refs = section(&brief(&ws, "a"), "refs")["refs"].clone();
    let updated = task["task"]["updatedAt"].clone();
    assert_eq!(refs[format!("task:{id}")], json!({"kind":"task","id":id,"found":true,"title":"Ship it","state":"doing","tone":"active",
        "key":"T-1","assignee":null,"updatedAt":updated}));
    assert_eq!(refs["agent:b"]["state"], "working");
    assert_eq!(refs["job:nope"], json!({"kind":"job","id":"nope","found":false}));
    assert_eq!(refs["machine:local"]["title"], "Core host");
    let home = home::build(&ws.store).unwrap();
    assert_eq!(home["projects"][0]["brief"]["sections"][0]["refs"]["agent:b"]["title"], "Agent b");
    let _ = project;
}

/// YN-7 item 4: a section may name a run of stages. It shows the run's status
/// as Jobs derives it, how many stages are done, its task's key and the Job of
/// its newest attempt, where Jobs shows the run; an id no run has is not found.
#[tokio::test]
async fn a_live_reference_to_a_run_shows_its_status_stages_task_and_newest_job() {
    let (_dir, ws, _project) = lab();
    ws.store.collaboration_call(None, "task_create", json!({"requestId":"t","title":"Sweep"})).unwrap();
    let task_id: String = ws.store.db.read().unwrap().query_row("SELECT id FROM collaboration_tasks", [], |r| r.get(0)).unwrap();
    {
        let db = ws.store.db.write().unwrap();
        db.execute("INSERT INTO local_job_runs(id,task_id,agent_id,data) VALUES('run-1',?1,'a',?2)", rusqlite::params![task_id,
            json!({"id":"run-1","taskId":task_id,"taskRef":"T-1","name":"lr sweep","cancelRequestedAt":null,
                "stages":[{"key":"prep","needs":[]},{"key":"train","needs":["prep"]}]}).to_string()]).unwrap();
        for (job, stage, status) in [("job-prep", "prep", "succeeded"), ("job-train", "train", "running")] {
            db.execute("INSERT INTO local_jobs(id,task_id,agent_id,status,data) VALUES(?1,?2,'a',?3,?4)", rusqlite::params![job, task_id, status,
                json!({"id":job,"name":stage,"status":status,"run":{"id":"run-1","stage":stage,"attempt":1}}).to_string()]).unwrap();
            db.execute("INSERT INTO local_job_run_attempts(run_id,stage,attempt,job_id) VALUES('run-1',?1,1,?2)", [stage, job]).unwrap();
        }
    }
    let mut change = put("refs", "report");
    change["body"] = json!({"root":"body","elements":{"body":{"type":"BriefBody","props":{},"children":["refs"]},
        "refs":{"type":"LiveRefs","props":{"items":[{"kind":"run","id":"run-1"},{"kind":"run","id":"nope"}]}}}});
    accept(&ws, "a", input("a1", 0, vec![change])).await;
    let refs = section(&brief(&ws, "a"), "refs")["refs"].clone();
    assert_eq!(refs["run:run-1"], json!({"kind":"run","id":"run-1","found":true,"title":"lr sweep","state":"running","tone":"active",
        "taskId":"T-1","stages":{"done":1,"total":2},"jobId":"job-train"}), "the run as Jobs has it, its newest Job to open it by");
    assert_eq!(refs["run:nope"], json!({"kind":"run","id":"nope","found":false}));
}

/// YN-30: a run whose work is only queued reads "queued" in a neutral tone,
/// not "running" and active, with what its first stage in the queue waits for.
#[tokio::test]
async fn a_live_reference_to_a_queued_run_says_what_it_waits_for_and_is_not_active() {
    let (_dir, ws, _project) = lab();
    ws.store.collaboration_call(None, "task_create", json!({"requestId":"t","title":"Sweep"})).unwrap();
    let task_id: String = ws.store.db.read().unwrap().query_row("SELECT id FROM collaboration_tasks", [], |r| r.get(0)).unwrap();
    {
        let db = ws.store.db.write().unwrap();
        db.execute("INSERT INTO local_job_runs(id,task_id,agent_id,data) VALUES('run-q',?1,'a',?2)", rusqlite::params![task_id,
            json!({"id":"run-q","taskId":task_id,"taskRef":"T-1","name":"gpu sweep","cancelRequestedAt":null,
                "stages":[{"key":"train","needs":[]},{"key":"eval","needs":["train"]}]}).to_string()]).unwrap();
        for (job, stage, status, reason) in [("job-train", "train", "queued", "Waiting for a GPU: GPU-0 has 32 MiB free"),
            ("job-eval", "eval", "waiting", "Waiting for its upstream stages")] {
            db.execute("INSERT INTO local_jobs(id,task_id,agent_id,status,data) VALUES(?1,?2,'a',?3,?4)", rusqlite::params![job, task_id, status,
                json!({"id":job,"name":stage,"status":status,"reason":reason,"run":{"id":"run-q","stage":stage,"attempt":1}}).to_string()]).unwrap();
            db.execute("INSERT INTO local_job_run_attempts(run_id,stage,attempt,job_id) VALUES('run-q',?1,1,?2)", [stage, job]).unwrap();
        }
    }
    let mut change = put("queued", "report");
    change["body"] = json!({"root":"body","elements":{"body":{"type":"BriefBody","props":{},"children":["refs"]},
        "refs":{"type":"LiveRefs","props":{"items":[{"kind":"run","id":"run-q"}]}}}});
    accept(&ws, "a", input("q1", 0, vec![change])).await;
    let refs = section(&brief(&ws, "a"), "queued")["refs"].clone();
    assert_eq!(refs["run:run-q"], json!({"kind":"run","id":"run-q","found":true,"title":"gpu sweep","state":"queued","tone":"neutral",
        "waitingFor":"gpu","taskId":"T-1","stages":{"done":0,"total":2},"jobId":"job-eval"}));
}

/// YN-30: a queued Job, as a queued run, is waiting its turn and not at
/// work: its reference reads neutral; a running one stays active.
#[tokio::test]
async fn a_live_reference_to_a_queued_job_is_neutral_and_a_running_one_active() {
    let (_dir, ws, _project) = lab();
    ws.store.collaboration_call(None, "task_create", json!({"requestId":"t","title":"Sweep"})).unwrap();
    let task_id: String = ws.store.db.read().unwrap().query_row("SELECT id FROM collaboration_tasks", [], |r| r.get(0)).unwrap();
    {
        let db = ws.store.db.write().unwrap();
        for (job, status) in [("job-q", "queued"), ("job-r", "running")] {
            db.execute("INSERT INTO local_jobs(id,task_id,agent_id,status,data) VALUES(?1,?2,'a',?3,?4)", rusqlite::params![job, task_id, status,
                json!({"id":job,"name":job,"status":status,"taskId":task_id}).to_string()]).unwrap();
        }
    }
    let mut change = put("jobs", "report");
    change["body"] = json!({"root":"body","elements":{"body":{"type":"BriefBody","props":{},"children":["refs"]},
        "refs":{"type":"LiveRefs","props":{"items":[{"kind":"job","id":"job-q"},{"kind":"job","id":"job-r"}]}}}});
    accept(&ws, "a", input("j1", 0, vec![change])).await;
    let refs = section(&brief(&ws, "a"), "jobs")["refs"].clone();
    assert_eq!((refs["job:job-q"]["state"].clone(), refs["job:job-q"]["tone"].clone()), (json!("queued"), json!("neutral")));
    assert_eq!((refs["job:job-r"]["state"].clone(), refs["job:job-r"]["tone"].clone()), (json!("running"), json!("active")));
}

/// T-56: a section may name a task by any key it has or had; it shows with
/// the key it has now, through a Project key change too.
#[tokio::test]
async fn live_task_references_take_every_key_and_show_the_one_it_has_now() {
    let (_dir, ws, project) = lab();
    let created = ws.store.collaboration_call(None, "task_create", json!({"requestId":"t","title":"Keyed","projectId":project})).unwrap();
    assert_eq!(created["task"]["id"], "COD-1");
    let mut change = put("keys", "report");
    change["body"] = json!({"root":"body","elements":{"body":{"type":"BriefBody","props":{},"children":["refs"]},
        "refs":{"type":"LiveRefs","props":{"items":[{"kind":"task","id":"COD-1"},{"kind":"task","id":"T-1"}]}}}});
    accept(&ws, "a", input("k1", 0, vec![change])).await;
    ws.store.update_project(&project, crate::projects::ProjectChange { name: None, key: Some("CODE".into()),
        default_dirs: BTreeMap::new(), archived: None }).unwrap();
    let refs = section(&brief(&ws, "a"), "keys")["refs"].clone();
    for named in ["COD-1", "T-1"] {
        let shown = &refs[format!("task:{named}")];
        assert_eq!((shown["found"].clone(), shown["title"].clone(), shown["key"].clone()), (json!(true), json!("Keyed"), json!("CODE-1")),
            "a task named by any of its keys shows the key it has now ({named}: {shown})");
    }
}

/// T-9: a task the Agent names shows as its compact row is now: who has it
/// and when it changed. The section's body and version stay
/// as written while the tasks change; an unknown task is not found, and one
/// that can't be read says so rather than looking unknown.
#[tokio::test]
async fn live_task_references_follow_the_task_without_rewriting_the_section() {
    let (_dir, ws, _project) = lab();
    let created = ws.store.collaboration_call(None, "task_create", json!({"requestId":"t","title":"Ask versions","status":"todo"})).unwrap();
    let id = created["task"]["id"].as_str().unwrap().to_owned();
    let broken = ws.store.collaboration_call(None, "task_create", json!({"requestId":"u","title":"Broken","status":"todo"})).unwrap();
    let broken = broken["task"]["id"].as_str().unwrap().to_owned();
    let mut change = put("work", "report");
    change["body"] = json!({"root":"body","elements":{"body":{"type":"BriefBody","props":{},"children":["refs"]},
        "refs":{"type":"LiveRefs","props":{"items":[{"kind":"task","id":id},
            {"kind":"task","id":"T-999"},{"kind":"task","id":broken}]}}}});
    accept(&ws, "a", input("w1", 0, vec![change])).await;
    let before = section(&brief(&ws, "a"), "work").clone();
    assert_eq!(before["refs"][format!("task:{id}")]["state"], "todo");
    assert_eq!(before["refs"][format!("task:{id}")]["assignee"], Value::Null);
    assert_eq!(before["refs"]["task:T-999"], json!({"kind":"task","id":"T-999","found":false}));

    // The task moves on: assigned, in review, retitled.
    let version = created["task"]["version"].as_i64().unwrap();
    let moved = ws.store.collaboration_call(None, "task_update", json!({"requestId":"m","taskId":id,"expectedVersion":version,
        "patch":{"status":"review","assigneeAgentId":"b","title":"Ask versions, both halves"}})).unwrap();
    // Home reads the same facts.
    let home = home::build(&ws.store).unwrap();
    let card = home["projects"][0]["brief"]["sections"].as_array().unwrap().iter().find(|s| s["key"] == "work").unwrap().clone();
    assert_eq!(card["refs"][format!("task:{id}")]["state"], "review");
    // One stored row stops reading as a task; nothing else is touched.
    ws.store.db.write().unwrap().execute("UPDATE collaboration_tasks SET data='{' WHERE seq=?1",
        [broken.trim_start_matches("T-").parse::<i64>().unwrap()]).unwrap();
    let after = section(&brief(&ws, "a"), "work").clone();
    let shown = &after["refs"][format!("task:{id}")];
    assert_eq!((shown["title"].as_str(), shown["state"].as_str(), shown["tone"].as_str()),
        (Some("Ask versions, both halves"), Some("review"), Some("active")));
    assert_eq!((shown["assignee"]["id"].as_str(), shown["assignee"]["name"].as_str()), (Some("b"), Some("Agent b")));
    assert_eq!(shown["updatedAt"], moved["task"]["updatedAt"]);
    assert_eq!(after["refs"][format!("task:{broken}")], json!({"kind":"task","id":broken,"found":false,"unavailable":true}));
    // What the Agent wrote, and its version, are as they were.
    assert_eq!((after["version"].clone(), after["body"].clone(), after["updatedAt"].clone()),
        (before["version"].clone(), before["body"].clone(), before["updatedAt"].clone()));
}

#[tokio::test]
async fn turn_outcomes_are_final_except_reminded_and_follow_project_membership() {
    let (_dir, ws, project) = lab();
    assert_eq!(agent_edits_brief(&ws.store, "a").unwrap(), Some(project.clone()));
    assert_eq!(agent_edits_brief(&ws.store, "d").unwrap(), None);
    assert!(record_turn_outcome(&ws.store, "a", "t9", &project, "reminded").unwrap());
    assert_eq!(turn_outcome(&ws.store, "a", "t9").unwrap(), Some(("reminded".into(), 1)));
    assert!(record_turn_outcome(&ws.store, "a", "t9", &project, "reminded").unwrap());
    assert!(record_turn_outcome(&ws.store, "a", "t9", &project, "updated").unwrap());
    assert_eq!(turn_outcome(&ws.store, "a", "t9").unwrap(), Some(("updated".into(), 2)));
    assert!(!record_turn_outcome(&ws.store, "a", "t9", &project, "missing").unwrap());
    assert_eq!(turn_outcome(&ws.store, "a", "t9").unwrap(), Some(("updated".into(), 2)));
    assert!(record_turn_outcome(&ws.store, "a", "t9", &project, "sideways").is_err());
    assert_eq!(turn_outcome(&ws.store, "a", "nope").unwrap(), None);
}

#[tokio::test]
async fn a_reply_quotes_its_section_joins_the_running_turn_and_marks_the_ask_only_when_sent() {
    let (_dir, ws, project) = lab();
    let mut ask = put("decide", "ask");
    ask["ask"]["reply"]["choice"] = json!({"a":{"id":"fast","label":"Fast path"},"b":{"id":"safe","label":"Safe path"}});
    accept(&ws, "a", input("a1", 0, vec![ask])).await;
    let row = sections::live_key(&ws.store.db.read().unwrap(), &project, "decide").unwrap().unwrap();
    assert_eq!(home::choice(&row, "right"), Some(("right".into(), "Right".into())));
    assert_eq!(home::choice(&row, "safe"), Some(("safe".into(), "Safe path".into())));
    assert_eq!(home::choice(&row, "up"), None);
    let message = home::compose("Code", Some(&row), home::choice(&row, "left").as_ref(), "Because it is shorter");
    assert!(message.contains("`decide`") && message.contains("> Which way?") && message.contains("Chose: Left (left)"), "{message}");
    assert!(message.contains("Because it is shorter") && message.contains("Resolve with brief_update"), "{message}");
    // How the owner closes it: when, and that the reply authorizes no more than it
    // says. The whole rule (keep it replied while it runs, infer no retry, merge or
    // permission) is the Brief's hard rule 4, which brief-contract.test.mjs pins.
    assert!(message.contains(r#"{op:"resolve", key:"decide"}"#) && message.contains("once handled (an action: once done, with its result recorded)"), "{message}");
    assert!(message.ends_with("This reply authorizes only what it says."), "{message}");
    assert!(home::compose("Code", None, None, " Hi ").ends_with("Code:\n\nHi"));
    // A pick that also sends its label as text says it once.
    let picked = home::compose("Code", Some(&row), home::choice(&row, "safe").as_ref(), "Safe path");
    assert_eq!(picked.matches("Safe path").count(), 1, "{picked}");
    // The Turn a reply joins, as the composer chooses it.
    let detail = |id: &str| ws.store.detail(id).unwrap();
    assert_eq!(home::follow_up_turn(&detail("b")).as_deref(), Some("t1"));
    idle(&ws, "b");
    assert_eq!(home::follow_up_turn(&detail("b")), None);
    let mut claude = detail("c");
    claude.agent.harness = "claude".into();
    assert_eq!(home::follow_up_turn(&claude).as_deref(), Some("t1"));
    // A turn of Claude's own takes it too (T-45), the newest running one.
    claude.turns.last_mut().unwrap()["_yuzunoSource"] = json!("native");
    assert_eq!(home::follow_up_turn(&claude).as_deref(), Some("t1"), "a turn of Claude's own takes it too");
    claude.turns.push(json!({"id":"native-n","status":"inProgress","_yuzunoSource":"native","items":[]}));
    assert_eq!(home::follow_up_turn(&claude).as_deref(), Some("native-n"));
    claude.agent.status = "idle".into();
    assert_eq!(home::follow_up_turn(&claude), None);
    // A reply that is not sent leaves the ask open.
    close(&ws, "c", true);
    let workspace = ws.store.workspace_id().unwrap();
    let reply = |choice: Option<&str>| home::ReplyInput { shown_version: None, about_version: None, key: Some("decide".into()), agent_id: "c".into(),
        text: "Go".into(), client_message_id: "m1".into(), choice: choice.map(str::to_owned), version: None, title: None,
        ask_version: Some(1), workspace_id: Some(workspace.clone()), form: None, images: vec![], files: vec![], intent: Default::default(), note: None };
    assert!(home::reply(&ws, project.clone(), reply(Some("left"))).await.is_err());
    assert_eq!(section(&brief(&ws, "a"), "decide")["ask"]["state"], "open");
    let unknown = home::reply(&ws, project.clone(), reply(Some("up"))).await.unwrap_err();
    assert!(unknown.to_string().starts_with("choice_not_found"), "{unknown}");
    let sent = |status: &str| home::delivered(&serde_json::from_value(json!({"input":{"clientMessageId":"m","text":"t"},
        "status":status,"turnId":null,"error":null})).unwrap());
    assert!(sent("accepted") && sent("queued") && !sent("rejected") && !sent("uncertain") && !sent("sending"));
}

// T-174: a reply to a report or status card names exactly the version on
// screen. Another version or a removed card sends nothing and says so; a
// retry of a message already sent returns its receipt, card changed or not.
#[tokio::test]
async fn a_card_reply_names_the_version_on_screen_and_never_another() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("c1", 0, vec![put("news", "report"), put("now", "status"), put("decide", "ask")])).await;
    let reply = |key: &str, version: i64, title: &str, text: &str, id: &str| home::ReplyInput { shown_version: None, about_version: None,
        key: Some(key.into()), agent_id: "b".into(), text: text.into(), client_message_id: id.into(),
        choice: None, version: Some(version), title: Some(title.into()), ask_version: None, workspace_id: None, form: None, images: vec![], files: vec![], intent: Default::default(), note: None };
    let refused = |error: anyhow::Error, code: &str| {
        assert!(error.to_string().starts_with(code), "{error}");
        assert!(error.is::<crate::collaboration_credentials::MessageNotSubmitted>(), "nothing was sent: {error}");
    };
    // Core's own Workspace, whatever a client might say.
    let workspace = ws.store.workspace_id().unwrap();
    assert!(!workspace.is_empty());
    let message = home::compose_card("Code", "news", 1, "About news", " Looks good \n");
    assert_eq!(message, "Reply from the user on Home to card `news` v1 (\"About news\") in Code:\n\nLooks good");
    // A message already sent under this id: its retry returns it, though the card changed since; so does one sent
    // before YN-260 shortened the head, which opens with the longer one.
    let legacy = format!("{}\n\nLooks good", home::legacy_card_head(&workspace, "Code", &project, "news", 1, "About news"));
    for (id, text) in [("r1", &message), ("r0", &legacy)] {
        let sent = crate::model::MessageReceipt { binding: None, files: vec![], file_paths: vec![], skills: vec![], origin: None, status: "accepted".into(), turn_id: Some("t1".into()), error: None,
            input: crate::model::MessageInput { client_message_id: id.into(), text: text.clone(), text_blocks: None, images: vec![],
                expected_turn_id: Some("t1".into()), question: None, clarification: None } };
        ws.store.update_meta("b", "message/requested", &json!({}), move |m| m.message_receipts.push(sent)).unwrap();
    }
    accept(&ws, "a", input("c2", 1, vec![put("news", "report")])).await;
    assert_eq!(section(&brief(&ws, "a"), "news")["version"], 2);
    let again = home::reply(&ws, project.clone(), reply("news", 1, "About news", "Looks good", "r1")).await.unwrap();
    assert_eq!((again.status.as_str(), again.input.text.as_str()), ("accepted", message.as_str()));
    let before = home::reply(&ws, project.clone(), reply("news", 1, "About news", "Looks good", "r0")).await.unwrap();
    assert_eq!((before.status.as_str(), before.input.text.as_str()), ("accepted", legacy.as_str()), "sent as it was then");
    let other = home::reply(&ws, project.clone(), reply("news", 1, "About news", "Something else", "r0")).await.unwrap_err();
    assert!(other.to_string().contains("already used for another message"), "{other}");
    let other = home::reply(&ws, project.clone(), reply("news", 1, "About news", "Something else", "r1")).await.unwrap_err();
    assert!(other.to_string().contains("already used for another message"), "{other}");
    // A new message to version 1, now gone: kept by the client, sent nowhere.
    refused(home::reply(&ws, project.clone(), reply("news", 1, "About news", "Looks good", "r2")).await.unwrap_err(), "section_changed");
    // Not another card's version, title or kind, and never an ask.
    refused(home::reply(&ws, project.clone(), reply("now", 2, "About now", "Hi", "r3")).await.unwrap_err(), "section_changed");
    refused(home::reply(&ws, project.clone(), reply("now", 1, "About news", "Hi", "r3")).await.unwrap_err(), "section_changed");
    refused(home::reply(&ws, project.clone(), reply("decide", 1, "About decide", "Hi", "r3")).await.unwrap_err(), "section_changed");
    // A removed card: its version is still in history, and still not replied to.
    accept(&ws, "a", input("c3", 2, vec![op("remove", "now")])).await;
    refused(home::reply(&ws, project.clone(), reply("now", 1, "About now", "Hi", "r4")).await.unwrap_err(), "section_removed");
    // A report the user marked seen is still the version they saw.
    sections::mark_seen(&ws.store, &project, &[("news".into(), 2)]).unwrap();
    let seen = home::reply(&ws, project.clone(), reply("news", 2, "About news", "Thanks", "r5")).await;
    assert!(seen.as_ref().is_ok() || !seen.as_ref().unwrap_err().to_string().starts_with("section_"), "{seen:?}");
    // Malformed: a title without a version, a choice, no text.
    let mut bare = reply("news", 2, "About news", "Hi", "r6");
    bare.version = None;
    assert!(home::reply(&ws, project.clone(), bare).await.is_err());
    let mut picked = reply("news", 2, "About news", "Hi", "r6");
    picked.choice = Some("left".into());
    assert!(home::reply(&ws, project.clone(), picked).await.is_err());
    assert!(home::reply(&ws, project.clone(), reply("news", 2, "About news", "  ", "r6")).await.is_err());
    // Nothing on Home changed: no ask replied, the seen mark as it was.
    let after = brief(&ws, "a");
    assert_eq!(section(&after, "decide")["ask"]["state"], "open");
    let seen_marks = sections::seen(&ws.store.db.read().unwrap(), &project).unwrap();
    assert_eq!(seen_marks.get("news").map(|(version, _)| *version), Some(2));
    assert_eq!(seen_marks.len(), 1);
    // A reply's receipt says it came from Home, from which section and
    // version of which Workspace (T-6), a card's and an ask's alike,
    // delivered or not, and keeps what the user saw there (T-9).
    let origin = |id: &str| sent_from(&ws, "b", id);
    assert_eq!(origin("r5"), (json!({"kind":"home","projectId":project,"key":"news","version":2,"workspaceId":workspace}),
        snapshot(json!({"sectionKind":"report","title":"About news","text":"Thanks"}))));
    let answer = home::ReplyInput { shown_version: None, about_version: None, key: Some("decide".into()), agent_id: "b".into(), text: String::new(),
        client_message_id: "r7".into(), choice: Some("left".into()), version: None, title: None,
        ask_version: Some(1), workspace_id: Some(workspace.clone()), form: None, images: vec![], files: vec![], intent: Default::default(), note: None };
    let _ = home::reply(&ws, project.clone(), answer).await;
    assert_eq!(origin("r7"), (json!({"kind":"home","projectId":project,"key":"decide","version":1,
        "workspaceId":workspace,"reply":home::reply_digest(Some("left"), "", None, &[], &[])}),
        snapshot(json!({"sectionKind":"ask","title":"About decide","question":"Which way?","options":two_ways(),
            "choice":{"id":"left","label":"Left"}}))));
}

// YN-91: a long reply from Home goes to the Agent whole. 8,000 Chinese
// characters are 24,000 bytes, and 30,000 ASCII characters 30,000: a message
// that long is one the conversation sends (workspace.rs), so a reply that
// long is not refused for its length, and Core hands the Agent's send all of
// it. Whether the lab's Agent then takes it is not this test's: the receipt
// records what was handed over.
#[tokio::test]
async fn a_long_reply_from_home_is_handed_to_the_agent_whole() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("c1", 0, vec![put("news", "report")])).await;
    let workspace = ws.store.workspace_id().unwrap();
    for (id, words) in [("chinese", "长".repeat(8_000)), ("ascii", "a".repeat(30_000))] {
        let reply = home::ReplyInput { shown_version: None, about_version: None,
            key: Some("news".into()), agent_id: "b".into(), text: words.clone(), client_message_id: id.into(),
            choice: None, version: Some(1), title: Some("About news".into()), ask_version: None, workspace_id: None, form: None, images: vec![], files: vec![], intent: Default::default(), note: None };
        let result = home::reply(&ws, project.clone(), reply).await;
        let receipt = ws.store.receipt("b", id).unwrap();
        assert!(receipt.is_some(), "{id}: a reply of {} bytes is handed to the Agent, not refused: {:?}", words.len(), result.err());
        let message = home::compose_card("Code", "news", 1, "About news", &words);
        assert_eq!(receipt.unwrap().input.text, message, "{id}: the whole reply, as composed");
    }
}

/// `MAX_REPLY` bytes: Chinese characters, then what is left of the limit.
fn longest_reply() -> String {
    let words = "长".repeat(home::MAX_REPLY / 3) + &"a".repeat(home::MAX_REPLY % 3);
    assert_eq!(words.len(), home::MAX_REPLY);
    words
}

// YN-91: the longest reply Home sends, with Core's quote of its card, is a
// message Core takes (the receipt is written only after send_message_from
// admits it). One byte longer, nothing is sent, and Core says how long it
// is and the limit, in the unit it counts.
#[tokio::test]
async fn a_reply_over_the_limit_is_refused_and_says_its_bytes() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("c1", 0, vec![put("news", "report")])).await;
    let reply = |id: &str, text: String| home::ReplyInput { shown_version: None, about_version: None,
        key: Some("news".into()), agent_id: "b".into(), text, client_message_id: id.into(),
        choice: None, version: Some(1), title: Some("About news".into()), ask_version: None, workspace_id: None, form: None, images: vec![], files: vec![], intent: Default::default(), note: None };
    let _ = home::reply(&ws, project.clone(), reply("most", longest_reply())).await;
    assert!(ws.store.receipt("b", "most").unwrap().is_some(), "the longest reply is handed to the Agent");
    let error = home::reply(&ws, project.clone(), reply("over", longest_reply() + "a")).await.unwrap_err();
    assert!(error.is::<crate::collaboration_credentials::MessageNotSubmitted>(), "nothing was sent: {error}");
    assert_eq!(error.to_string(), "reply_too_long: this reply is 92001 bytes; a reply from Home is at most 92000 bytes in UTF-8, \
        where a Chinese character is 3. Nothing was sent, and your reply is kept.");
    assert!(ws.store.receipt("b", "over").unwrap().is_none(), "no receipt");
}

// YN-91: Core's quote of what a reply answers fits in the room MAX_REPLY
// leaves of a message, at the longest Brief sections allow: a project name of
// 100 bytes, a key of two 48-character parts, a title of 120 and a question
// of 500 characters (core/src/projects.rs, brief-contract.ts), an option of
// 160, each character 4 bytes, or the question broken into lines.
#[test]
fn the_longest_quote_fits_beside_the_longest_reply() {
    let wide = |n: usize| "😀".repeat(n);
    let words = longest_reply();
    let (project_id, name) = ("p".repeat(64), "n".repeat(100));
    let key = format!("{}/{}", "k".repeat(48), "s".repeat(48));
    let choice = ("c".repeat(64), wide(160));
    for question in [wide(500), "😀\n".repeat(250), "\n".repeat(500)] {
        let row = sections::Row {
            seq: 1, project_id: project_id.clone(), key: key.clone(), live: true, kind: "ask".into(), version: i64::MAX,
            owner_id: "a".into(), owner_name: "A".into(),
            data: json!({"title": wide(120), "ask": {"question": question, "reply": {}}}),
            ask_state: Some("open".into()), ask_since: None, replied_at: None, reply_text: None, deferred_until: None,
            updated_at: String::new(), updated_turn_id: None, history_reason: None, history_at: None, identity: 1, task_id: None,
            reply_images: vec![],
            reply_files: vec![],
            author_id: "a".into(), author_name: "A".into(), author_known: true,
        };
        let report = sections::Row { kind: "report".into(), ..row.clone() };
        for message in [
            home::compose_ask(&name, &row, Some(&choice), &words),
            home::compose(&name, Some(&report), None, &words),
            home::compose_card(&name, &key, i64::MAX, &wide(120), &words),
            // A card bound to a task (YN-86 S2a) says so in one more line;
            // a task key is a Project key of at most 10 characters and a number (task_keys.rs).
            home::compose_bound_card(&name, &key, i64::MAX, &wide(120), Some(&format!("{}-{}", "K".repeat(10), i64::MAX)), &words),
            home::compose(&name, None, None, &words),
        ] {
            assert!(message.contains(&words), "the reply whole");
            assert!(message.len() - words.len() <= home::QUOTE_ROOM, "a quote of {} bytes", message.len() - words.len());
            assert!(message.len() <= crate::model::MAX_MESSAGE_TEXT);
        }
    }
}

// T-9: a reply to an ask is bound to the Workspace, Project, key and version
// the user saw. A Home that does not say which version, another Workspace,
// or a version no longer live sends nothing; a retry of a message already
// sent returns its receipt after the ask changed; and a reply marks only the
// version it answered, never one asked again under the same key.
#[tokio::test]
async fn an_ask_reply_is_bound_to_the_version_on_screen_and_marks_only_that_version() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("q1", 0, vec![put("decide", "ask"), put("news", "report"), put("gone", "report")])).await;
    let workspace = ws.store.workspace_id().unwrap();
    let reply = |version: Option<i64>, choice: Option<&str>, text: &str, id: &str| home::ReplyInput { shown_version: None, about_version: None,
        key: Some("decide".into()), agent_id: "b".into(), text: text.into(), client_message_id: id.into(),
        choice: choice.map(str::to_owned), version: None, title: None, ask_version: version, workspace_id: Some(workspace.clone()), form: None, images: vec![], files: vec![], intent: Default::default(), note: None };
    let refused = |error: anyhow::Error, code: &str| {
        assert!(error.to_string().starts_with(code), "{error}");
        assert!(error.is::<crate::collaboration_credentials::MessageNotSubmitted>(), "nothing was sent: {error}");
    };
    let receipt = |id: &str| ws.store.receipt("b", id).unwrap();
    let state = |ws: &Workspace| section(&brief(ws, "a"), "decide")["ask"].clone();

    // A Home that does not say the version: refused, never matched to the ask as it is now.
    let mut old = reply(None, Some("left"), "Go", "m0");
    old.workspace_id = None;
    refused(home::reply(&ws, project.clone(), old).await.unwrap_err(), "ask_version_required");
    assert!(receipt("m0").is_none());
    // Another Workspace's Home.
    let mut elsewhere = reply(Some(1), Some("left"), "Go", "m0");
    elsewhere.workspace_id = Some("another-workspace".into());
    refused(home::reply(&ws, project.clone(), elsewhere).await.unwrap_err(), "workspace_changed");
    // Not both a card's version and an ask's.
    let mut both = reply(Some(1), None, "Go", "m0");
    both.version = Some(1);
    both.title = Some("About decide".into());
    assert!(home::reply(&ws, project.clone(), both).await.is_err());
    assert!(receipt("m0").is_none());

    // The message names the ask, its version and the Project it answers; the Project and Workspace IDs are on its
    // origin (below).
    let row = sections::live_key(&ws.store.db.read().unwrap(), &project, "decide").unwrap().unwrap();
    let message = home::compose_ask("Code", &row, home::choice(&row, "left").as_ref(), "Go");
    assert!(message.starts_with("Reply from the user on Home to ask `decide` v1 (\"About decide\") in Code:\n> Which way?"), "{message}");
    assert!(message.contains("Chose: Left (left)") && message.contains("\nGo\n") && message.contains(r#"{op:"resolve", key:"decide"}"#), "{message}");
    assert!(message.ends_with("This reply authorizes only what it says."), "{message}");

    // A reply to version 1 already sent under m1: its retry returns it and marks version 1.
    let sent = crate::model::MessageReceipt { binding: None, files: vec![], file_paths: vec![], skills: vec![], status: "accepted".into(), turn_id: Some("t1".into()), error: None,
        origin: Some(json!({"kind":"home","projectId":project,"key":"decide","version":1,"workspaceId":workspace,
            "reply":home::reply_digest(Some("left"), "Go", None, &[], &[])})),
        input: crate::model::MessageInput { client_message_id: "m1".into(), text: message.clone(), text_blocks: None, images: vec![],
            expected_turn_id: Some("t1".into()), question: None, clarification: None } };
    let kept = sent.clone();
    ws.store.update_meta("b", "message/requested", &json!({}), move |m| m.message_receipts.push(kept)).unwrap();
    let first = home::reply(&ws, project.clone(), reply(Some(1), Some("left"), "Go", "m1")).await.unwrap();
    assert_eq!((first.status.as_str(), first.input.text.as_str()), ("accepted", message.as_str()));
    assert_eq!((state(&ws)["state"].clone(), state(&ws)["replyText"].clone()), (json!("replied"), json!("Left: Go")));

    // Its owner asks again under the same key: version 2, open again.
    let mut again = put("decide", "ask");
    again["ask"]["question"] = json!("Which way now?");
    accept(&ws, "a", input("q2", 1, vec![again])).await;
    assert_eq!((section(&brief(&ws, "a"), "decide")["version"].clone(), state(&ws)["state"].clone()), (json!(2), json!("open")));
    // The retry of the reply to version 1: its receipt, and version 2 stays open.
    let retried = home::reply(&ws, project.clone(), reply(Some(1), Some("left"), "Go", "m1")).await.unwrap();
    assert_eq!((retried.status.as_str(), retried.input.text.as_str()), ("accepted", message.as_str()));
    assert_eq!(state(&ws)["state"], "open", "an old reply never marks the new ask");
    // The same id for other words, or another version: not this message.
    let other = home::reply(&ws, project.clone(), reply(Some(1), Some("right"), "Go", "m1")).await.unwrap_err();
    assert!(other.to_string().contains("already used for another message"), "{other}");
    let newer = home::reply(&ws, project.clone(), reply(Some(2), Some("left"), "Go", "m1")).await.unwrap_err();
    assert!(newer.to_string().contains("already used for another message"), "{newer}");
    // A new message to version 1, which Home no longer has: refused and kept. A Home that knows rounds is told what
    // changed (R-107 §2.4); one older than Core, which would send again for version 2 on ask_changed, to reload.
    let mut shown = reply(Some(1), None, "Go anyway", "m2");
    shown.shown_version = Some(1);
    refused(home::reply(&ws, project.clone(), shown).await.unwrap_err(), "ask_changed");
    refused(home::reply(&ws, project.clone(), reply(Some(1), None, "Go anyway", "m2")).await.unwrap_err(), "refresh_required");
    assert!(receipt("m2").is_none());
    // Marking binds the version too: version 1's reply leaves version 2 as it is.
    assert!(!sections::mark_replied(&ws.store, &project, "decide", 1, "late").unwrap());
    assert_eq!(state(&ws)["state"], "open");

    // A free-text reply to version 2 (a form's answers are text too) is
    // recorded with its version, Workspace and words.
    let _ = home::reply(&ws, project.clone(), reply(Some(2), None, "Answers to \u{201c}Form\u{201d}:\n- Way: left", "m3")).await;
    assert_eq!(sent_from(&ws, "b", "m3"), (json!({"kind":"home","projectId":project,"key":"decide","version":2,
        "workspaceId":workspace,"reply":home::reply_digest(None, "Answers to \u{201c}Form\u{201d}:\n- Way: left", None, &[], &[])}),
        snapshot(json!({"sectionKind":"ask","title":"About decide","question":"Which way now?","options":two_ways(),
            "text":"Answers to \u{201c}Form\u{201d}:\n- Way: left"}))));
    // A choice the version doesn't offer.
    let unknown = home::reply(&ws, project.clone(), reply(Some(2), Some("up"), "", "m4")).await.unwrap_err();
    assert!(unknown.to_string().starts_with("choice_not_found"), "{unknown}");

    // Resolved, removed, and not an ask: refused and kept.
    accept(&ws, "a", input("q3", 2, vec![op("resolve", "decide"), op("remove", "gone")])).await;
    refused(home::reply(&ws, project.clone(), reply(Some(2), Some("left"), "Go", "m5")).await.unwrap_err(), "ask_resolved");
    let mut removed = reply(Some(1), Some("left"), "Go", "m6");
    removed.key = Some("gone".into());
    refused(home::reply(&ws, project.clone(), removed).await.unwrap_err(), "section_removed");
    let mut report = reply(Some(1), None, "Go", "m7");
    report.key = Some("news".into());
    refused(home::reply(&ws, project.clone(), report).await.unwrap_err(), "ask_changed");
    assert!(["m5", "m6", "m7"].iter().all(|id| receipt(id).is_none()), "nothing was recorded for them");
}

/// YN-74: a form reply that reached the ask's owner keeps the answers Home
/// checked on the ask, by option id, with the version they answer; what
/// Core itself reads of an approval (cleanup_apply). Asked again, none.
#[tokio::test]
async fn a_delivered_form_reply_keeps_its_answers_by_id_with_the_version_it_answered() {
    let (_dir, ws, project) = lab();
    let mut setup = put("setup", "ask");
    setup["ask"]["reply"] = json!({"form":{"id":"prefs","title":"Preview setup","fields":[
        {"id":"checks","type":"multi","label":"Checks","required":true,
         "options":[{"id":"keys","label":"Keyboard"},{"id":"wide","label":"Wide text"},{"id":"dark","label":"Dark mode"}]}]}});
    accept(&ws, "a", input("s1", 0, vec![setup])).await;
    let workspace = ws.store.workspace_id().unwrap();
    let form: home::FormReply = serde_json::from_value(json!({"formId":"prefs","answers":{"checks":["wide","keys"]}})).unwrap();
    let text = "Answers to \u{201c}Preview setup\u{201d}:\n- Checks: Wide text, Keyboard\n\n{\"formId\":\"prefs\",\"answers\":{\"checks\":[\"wide\",\"keys\"]}}".to_owned();
    let kept = |ws: &Arc<Workspace>| -> Option<Value> {
        let raw: Option<String> = ws.store.db.read().unwrap().query_row(
            "SELECT reply_form FROM project_brief_sections WHERE project_id=?1 AND key='setup' AND live=1", [&project], |r| r.get(0)).unwrap();
        raw.map(|raw| serde_json::from_str(&raw).unwrap())
    };
    // Home's first send was accepted (as in the test above): its retry marks the ask.
    let row = sections::live_key(&ws.store.db.read().unwrap(), &project, "setup").unwrap().unwrap();
    let message = home::compose_ask("Code", &row, None, &text);
    let sent = crate::model::MessageReceipt { binding: None, files: vec![], file_paths: vec![], skills: vec![], status: "accepted".into(), turn_id: Some("t1".into()), error: None,
        origin: Some(json!({"kind":"home","projectId":project,"key":"setup","version":1,"workspaceId":workspace,
            "reply":home::reply_digest(None, &text, Some(&form), &[], &[])})),
        input: crate::model::MessageInput { client_message_id: "f1".into(), text: message, text_blocks: None, images: vec![],
            expected_turn_id: Some("t1".into()), question: None, clarification: None } };
    ws.store.update_meta("b", "message/requested", &json!({}), move |m| m.message_receipts.push(sent)).unwrap();
    let reply = home::ReplyInput { shown_version: None, about_version: None, key: Some("setup".into()), agent_id: "b".into(), text: text.clone(), client_message_id: "f1".into(),
        choice: None, version: None, title: None, ask_version: Some(1), workspace_id: Some(workspace.clone()), form: Some(form.clone()), images: vec![], files: vec![], intent: Default::default(), note: None };
    home::reply(&ws, project.clone(), reply).await.unwrap();
    assert_eq!(kept(&ws), Some(json!({"version":1,"formId":"prefs","answers":{"checks":["wide","keys"]}})));
    // YN-223: Home shows the answers as given; a reply from before Core kept that is read by the answers kept by id,
    // as this version's form labels them, only while its text says exactly those answers and the ask is that version.
    // YN-230: with the options the choice offered, by label, so what was not chosen shows beside what was.
    let answers = json!({"id":"prefs","title":"Preview setup","fields":[{"id":"checks","label":"Checks","type":"multi","answer":["Wide text","Keyboard"],
        "options":["Keyboard","Wide text","Dark mode"]}]});
    let given = snapshot(json!({"sectionKind":"ask","title":"About setup","question":"Which way?","options":[],"form":answers}));
    // A snapshot kept before Core kept those options: only the answers.
    let mut before = given.clone();
    before["form"]["fields"][0].as_object_mut().unwrap().remove("options");
    let shown = |ws: &Arc<Workspace>| -> Value {
        let home = home::build(&ws.store).unwrap();
        let setup = home["projects"][0]["brief"]["sections"].as_array().unwrap().iter().find(|s| s["key"] == "setup").unwrap().clone();
        setup["ask"].get("replySnapshot").cloned().unwrap_or(Value::Null)
    };
    let set = |ws: &Arc<Workspace>, column: &str, value: Option<&str>| {
        ws.store.db.write().unwrap().execute(&format!("UPDATE project_brief_sections SET {column}=?2 WHERE project_id=?1 AND key='setup' AND live=1"),
            rusqlite::params![project, value]).unwrap();
    };
    assert_eq!(shown(&ws), given);
    set(&ws, "reply_snapshot", Some(before.to_string().as_str()));
    assert_eq!(shown(&ws), given, "an earlier snapshot: the options of the very version answered");
    set(&ws, "reply_snapshot", None);
    assert_eq!(shown(&ws), given, "an earlier reply, read by the answers kept by id");
    set(&ws, "reply_text", Some(format!("{text}\n\nAnd dark mode").as_str()));
    assert_eq!(shown(&ws), Value::Null, "a note beside them: the reply as sent, nothing guessed");
    set(&ws, "reply_text", Some(text.as_str()));
    accept(&ws, "a", input("s1e", 1, vec![edit("setup", json!({"note":markdown("Later context.")}))])).await;
    assert_eq!(shown(&ws), Value::Null, "the ask no longer that version: the reply as sent");
    // An earlier snapshot of an ask no longer the version answered: its answers only, never another version's options,
    // not even of a form with the same id whose options changed.
    set(&ws, "reply_snapshot", Some(before.to_string().as_str()));
    assert_eq!(shown(&ws), before, "a later version's form is not read for the options");
    ws.store.db.write().unwrap().execute(
        "UPDATE project_brief_sections SET data=json_set(data,'$.ask.reply.form.fields[0].options',json(?2)) WHERE project_id=?1 AND key='setup' AND live=1",
        rusqlite::params![project, r#"[{"id":"keys","label":"Keyboard"},{"id":"wide","label":"Wide text"},{"id":"other","label":"Something else"}]"#]).unwrap();
    assert_eq!(shown(&ws), before, "nor one with the same form id and other options");
    // Asked again: the earlier reply's answers never count for the new question.
    accept(&ws, "a", input("s2", 2, vec![put("setup", "ask")])).await;
    assert_eq!(kept(&ws), None);
}

// T-9: a Home reply's receipt keeps the reply as the user saw it, beside
// where it came from: the Project, the section's kind, title and question,
// the options it offered, the choice, the user's whole words, and a form's
// answers by label as that version's form offered them. A retry keeps the
// first, after the ask changed too. A form that is not that version's, or a
// text that does not end with its answers, sends nothing; nor does another
// Workspace's Home. Read back, a reply shows so only from Core's receipt,
// never from text that reads like one.
#[tokio::test]
async fn a_home_reply_keeps_what_the_user_saw_and_its_retry_keeps_the_first() {
    let (_dir, ws, project) = lab();
    let mut setup = put("setup", "ask");
    setup["ask"]["reply"] = json!({"freeText":true,"form":{"id":"prefs","title":"Preview setup","fields":[
        {"id":"dir","type":"text","label":"Working directory","required":true},
        {"id":"theme","type":"single","label":"Theme","required":true,"options":[{"id":"light","label":"Light"},{"id":"dark","label":"Dark"}]},
        {"id":"checks","type":"multi","label":"Checks","required":false,"options":[{"id":"keys","label":"Keyboard"},{"id":"wide","label":"Wide text"}]}]}});
    accept(&ws, "a", input("s1", 0, vec![setup, put("decide", "ask"), put("news", "report")])).await;
    let workspace = ws.store.workspace_id().unwrap();
    let ask = |key: &str, choice: Option<&str>, text: &str, form: Option<&Value>, id: &str| home::ReplyInput { shown_version: None, about_version: None,
        key: Some(key.into()), agent_id: "b".into(), text: text.into(), client_message_id: id.into(), choice: choice.map(str::to_owned),
        version: None, title: None, ask_version: Some(1), workspace_id: Some(workspace.clone()),
        form: form.map(|form| serde_json::from_value(form.clone()).unwrap()), images: vec![], files: vec![], intent: Default::default(), note: None };
    let card = |text: &str, id: &str| {
        let mut card = ask("news", None, text, None, id);
        (card.version, card.title, card.ask_version, card.workspace_id) = (Some(1), Some("About news".into()), None, None);
        card
    };
    let refused = |error: anyhow::Error, code: &str| {
        assert!(error.to_string().starts_with(code), "{error}");
        assert!(error.is::<crate::collaboration_credentials::MessageNotSubmitted>(), "nothing was sent: {error}");
    };
    let receipt = |id: &str| ws.store.receipt("b", id).unwrap();
    // What Home sends of a form (AskReply.tsx, formText): readable lines, then the ids in the form's order.
    let form = json!({"formId":"prefs","answers":{"dir":"/home/me/project","theme":"dark","checks":["wide","keys"]}});
    let text = "Answers to \u{201c}Preview setup\u{201d}:\n- Working directory: /home/me/project\n- Theme: Dark\n\
        - Checks: Wide text, Keyboard\n\n{\"formId\":\"prefs\",\"answers\":{\"dir\":\"/home/me/project\",\"theme\":\"dark\",\"checks\":[\"wide\",\"keys\"]}}"
        .to_owned();

    // Not this version's form, its fields, its options, nor the text's answers.
    let changed = |path: &[&str], value: Value| {
        let mut form = form.clone();
        let (last, parents) = path.split_last().unwrap();
        let at = parents.iter().fold(&mut form, |at, key| &mut at[*key]);
        if value.is_null() { at.as_object_mut().unwrap().remove(*last); } else { at[*last] = value; }
        form
    };
    refused(home::reply(&ws, project.clone(), ask("setup", None, &text, Some(&changed(&["formId"], json!("other"))), "f0")).await.unwrap_err(),
        "form_not_found");
    for wrong in [changed(&["answers", "checks"], Value::Null), changed(&["answers", "more"], json!("x")),
        changed(&["answers", "theme"], json!("blue")), changed(&["answers", "theme"], json!(["dark"])),
        changed(&["answers", "checks"], json!(["wide", "wide"])), changed(&["answers", "dir"], json!("  "))] {
        refused(home::reply(&ws, project.clone(), ask("setup", None, &text, Some(&wrong), "f0")).await.unwrap_err(), "form_answers");
    }
    refused(home::reply(&ws, project.clone(), ask("setup", None, &text, Some(&changed(&["answers", "theme"], json!("light"))), "f0"))
        .await.unwrap_err(), "form_mismatch");
    // A text whose lines say other answers than its ids, and the form's: not these answers.
    let says_light = text.replace("- Theme: Dark", "- Theme: Light");
    refused(home::reply(&ws, project.clone(), ask("setup", None, &says_light, Some(&form), "f0")).await.unwrap_err(), "form_mismatch");
    // Not with a choice, to a card, from a Home that does not say the version, or from another Workspace's.
    assert!(home::reply(&ws, project.clone(), ask("decide", Some("left"), &text, Some(&form), "f0")).await.is_err());
    let mut to_card = card("Hi", "f0");
    to_card.form = ask("setup", None, "", Some(&form), "f0").form;
    assert!(home::reply(&ws, project.clone(), to_card).await.is_err());
    let mut unversioned = ask("news", None, "Hi", Some(&form), "f0");
    (unversioned.ask_version, unversioned.workspace_id) = (None, None);
    assert!(home::reply(&ws, project.clone(), unversioned).await.is_err());
    let mut elsewhere = ask("setup", None, &text, Some(&form), "f0");
    elsewhere.workspace_id = Some("another-workspace".into());
    refused(home::reply(&ws, project.clone(), elsewhere).await.unwrap_err(), "workspace_changed");
    assert!(receipt("f0").is_none(), "nothing was recorded for them");

    // The form's answers by label (its text is Home's composition of them),
    // and the text the Agent gets as Home wrote it.
    let _ = home::reply(&ws, project.clone(), ask("setup", None, &text, Some(&form), "f1")).await;
    let (origin, kept) = sent_from(&ws, "b", "f1");
    let setup_id = identity(&ws, &project, "setup");
    assert_eq!(section_id(&ws, "b", "f1"), json!(setup_id), "the receipt names the section answered");
    let digest = home::reply_digest(None, &text, Some(&serde_json::from_value(form.clone()).unwrap()), &[], &[]);
    assert_ne!(digest, home::reply_digest(None, &text, None, &[], &[]));
    assert_eq!(origin, json!({"kind":"home","projectId":project,"key":"setup","version":1,"workspaceId":workspace,"reply":digest}));
    assert_eq!(kept, snapshot(json!({"sectionKind":"ask","title":"About setup","question":"Which way?","options":[],
        "form":{"id":"prefs","title":"Preview setup","fields":[
            {"id":"dir","label":"Working directory","type":"text","answer":"/home/me/project"},
            {"id":"theme","label":"Theme","type":"single","answer":"Dark","options":["Light","Dark"]},
            {"id":"checks","label":"Checks","type":"multi","answer":["Wide text","Keyboard"],"options":["Keyboard","Wide text"]}]}})));
    let message = receipt("f1").unwrap().input.text;
    assert!(message.contains(&format!("\n{text}\n")), "{message}");
    // Its retry is that message; the same words with other answers are not.
    let other = home::reply(&ws, project.clone(), ask("setup", None, &text, Some(&changed(&["answers", "theme"], json!("light"))), "f1"))
        .await.unwrap_err();
    assert!(other.to_string().contains("already used for another message"), "{other}");
    // The ask asked again: the retry keeps the version it answered, never the current one.
    let mut again = put("setup", "ask");
    again["ask"]["question"] = json!("Which way now?");
    accept(&ws, "a", input("s2", 1, vec![again])).await;
    let _ = home::reply(&ws, project.clone(), ask("setup", None, &text, Some(&form), "f1")).await;
    assert_eq!(sent_from(&ws, "b", "f1"), (origin.clone(), kept.clone()));

    // A choice with words, a card's and a project's reply: the user's whole
    // words, however long, never the quote Core composes around them.
    let _ = home::reply(&ws, project.clone(), ask("decide", Some("right"), " Because it is shorter ", None, "q1")).await;
    assert_eq!(sent_from(&ws, "b", "q1").1, snapshot(json!({"sectionKind":"ask","title":"About decide","question":"Which way?",
        "options":two_ways(),"choice":{"id":"right","label":"Right"},"text":"Because it is shorter"})));
    let long = format!("{}end", "word ".repeat(3000));
    let _ = home::reply(&ws, project.clone(), card(&long, "c1")).await;
    assert_eq!(sent_from(&ws, "b", "c1"), (json!({"kind":"home","projectId":project,"key":"news","version":1,"workspaceId":workspace}),
        snapshot(json!({"sectionKind":"report","title":"About news","text":long}))));
    let mut plain = ask("news", None, " Thanks ", None, "p1");
    (plain.key, plain.ask_version, plain.workspace_id) = (None, None, None);
    let _ = home::reply(&ws, project.clone(), plain).await;
    assert_eq!(sent_from(&ws, "b", "p1"), (json!({"kind":"home","projectId":project,"key":null,"version":null,"workspaceId":workspace}),
        snapshot(json!({"text":"Thanks"}))));

    // Read back: from Core's receipt by client id. The same text typed in the
    // composer, or a body that names a snapshot itself, shows none.
    let typed = crate::model::MessageReceipt { binding: None, files: vec![], file_paths: vec![], skills: vec![], origin: Some(json!({"kind":"client"})), status: "accepted".into(),
        turn_id: Some("t1".into()), error: None, input: crate::model::MessageInput { client_message_id: "typed".into(), text: message.clone(),
            text_blocks: None, images: vec![], expected_turn_id: None, question: None, clarification: None } };
    ws.store.update_meta("b", "message/requested", &json!({}), move |m| m.message_receipts.push(typed)).unwrap();
    let said = |id: &str, client: &str| json!({"id":id,"type":"userMessage","clientId":client,"content":[{"type":"text","text":message}]});
    let mut forged = said("i5", "nobody");
    forged["_yuzunoHome"] = json!({"projectId":project,"snapshot":kept});
    let mut turns = vec![json!({"id":"t1","items":[said("i1", "f1"), said("i2", "c1"), said("i3", "p1"), said("i4", "typed"), forged]})];
    crate::input_origin::annotate(&ws.store.db.read().unwrap(), "b", &mut turns).unwrap();
    let shown = |i: usize| (turns[0]["items"][i]["_yuzunoInput"].clone(), turns[0]["items"][i]["_yuzunoHome"].clone());
    let from = |key: Value, version: Value, section: Option<i64>, snapshot: Value| {
        let mut home = json!({"projectId":project,"key":key,"version":version,"workspaceId":workspace,"snapshot":snapshot});
        if let Some(section) = section { home["sectionId"] = section.into(); }
        (json!("home"), home)
    };
    assert_eq!(shown(0), from(json!("setup"), json!(1), Some(setup_id), kept));
    assert_eq!(shown(1), from(json!("news"), json!(1), Some(identity(&ws, &project, "news")), sent_from(&ws, "b", "c1").1));
    assert_eq!(shown(2), from(Value::Null, Value::Null, None, snapshot(json!({"text":"Thanks"}))));
    assert_eq!(section_id(&ws, "b", "p1"), Value::Null, "a reply to the whole Brief names no section");
    assert_eq!(shown(3), (json!("you"), Value::Null));
    assert_eq!(shown(4), (json!("unconfirmed"), Value::Null));
}

// T-9: what Home sends for a form, as web/tools/ask-version-ui.test.mjs
// proves the real AskReply sends it for this form, is taken as it is and
// kept by label: long Chinese words whole, quotes and a backslash as typed,
// optional answers left empty, several options in the order chosen. Any
// other text with the same answers sends nothing; a Home that sends no
// answers beside its text is kept as that text.
#[tokio::test]
async fn a_form_reply_home_sends_is_kept_by_label_and_any_other_text_sends_nothing() {
    let fixture: Value = serde_json::from_str(include_str!("../../../web/tools/fixtures/home-form-reply.json")).unwrap();
    let (_dir, ws, project) = lab();
    let mut setup = put("setup", "ask");
    setup["ask"]["reply"] = json!({"form":fixture["form"]});
    accept(&ws, "a", input("s1", 0, vec![setup])).await;
    let workspace = ws.store.workspace_id().unwrap();
    let sent = fixture["sent"]["text"].as_str().unwrap();
    let reply = |text: &str, id: &str, answers: bool| home::ReplyInput { shown_version: None, about_version: None, key: Some("setup".into()), agent_id: "b".into(), text: text.into(),
        client_message_id: id.into(), choice: None, version: None, title: None, ask_version: Some(1), workspace_id: Some(workspace.clone()),
        form: answers.then(|| serde_json::from_value(fixture["sent"]["form"].clone()).unwrap()), images: vec![], files: vec![], intent: Default::default(), note: None };
    for (id, other) in [("x1", format!("{sent}\n")), ("x2", sent.replacen("\u{6df1}\u{8272}", "\u{6d45}\u{8272}", 1)),
        ("x3", sent.replacen("(no answer)", "", 1)), ("x4", sent.replacen("\u{5bbd}\u{5b57}, \u{952e}\u{76d8}", "\u{952e}\u{76d8}, \u{5bbd}\u{5b57}", 1))] {
        assert_ne!(other, sent, "{id}");
        let error = home::reply(&ws, project.clone(), reply(&other, id, true)).await.unwrap_err();
        assert!(error.to_string().starts_with("form_mismatch") && error.is::<crate::collaboration_credentials::MessageNotSubmitted>(), "{id}: {error}");
        assert!(ws.store.receipt("b", id).unwrap().is_none(), "{id}");
    }
    let _ = home::reply(&ws, project.clone(), reply(sent, "f1", true)).await;
    let (origin, kept) = sent_from(&ws, "b", "f1");
    assert_eq!((origin["key"].clone(), origin["version"].clone()), (json!("setup"), json!(1)));
    assert_eq!(kept, snapshot(json!({"sectionKind":"ask","title":"About setup","question":"Which way?","options":[],"form":fixture["kept"]})));
    assert!(ws.store.receipt("b", "f1").unwrap().unwrap().input.text.contains(&format!("\n{sent}\n")));
    // An older Home, without the answers beside the text: its text, whole, and no form.
    let _ = home::reply(&ws, project.clone(), reply(sent, "o1", false)).await;
    assert_eq!(sent_from(&ws, "b", "o1").1, snapshot(json!({"sectionKind":"ask","title":"About setup","question":"Which way?","options":[],
        "text":sent})));
}

/// An ask whose form takes a pasted review and a note (YN-103), and what
/// Home sends for its answers (AskReply.tsx, formReply; home.rs,
/// form_answers): each answer in its line, then by id as JSON.
fn round_ask() -> Value {
    let mut after = put("after", "ask");
    after["ask"]["reply"] = json!({"form":{"id":"round","title":"After round 28","fields":[
        {"id":"review","type":"text","label":"Codex review","required":false},
        {"id":"note","type":"text","label":"Note","required":false}]}});
    after
}
fn round_text(review: &str, note: &str) -> String {
    let said = |words: &str| if words.is_empty() { "(no answer)".to_owned() } else { words.to_owned() };
    format!("Answers to \u{201c}After round 28\u{201d}:\n- Codex review: {}\n- Note: {}\n\n{{\"formId\":\"round\",\"answers\":{{\"review\":{},\"note\":{}}}}}",
        said(review), said(note), Value::from(review), Value::from(note))
}
fn round_reply(workspace: &str, text: &str, review: &str, id: &str) -> home::ReplyInput {
    home::ReplyInput { shown_version: None, about_version: None, key: Some("after".into()), agent_id: "b".into(), text: text.into(), client_message_id: id.into(), choice: None,
        version: None, title: None, ask_version: Some(1), workspace_id: Some(workspace.into()),
        form: Some(serde_json::from_value(json!({"formId":"round","answers":{"review":review,"note":""}})).unwrap()), images: vec![], files: vec![], intent: Default::default(), note: None }
}

/// YN-103: a form's text answer is as long as the reply it is in may be, no
/// longer 2,000 characters. A pasted review of 481 lines, with CRLF endings,
/// tabs, quotes, a backslash and Chinese, goes to the Agent whole, is kept
/// whole by label in the receipt's snapshot and, once delivered, by id on
/// the ask.
#[tokio::test]
async fn a_form_reply_takes_a_long_pasted_answer_whole() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("s1", 0, vec![round_ask()])).await;
    let workspace = ws.store.workspace_id().unwrap();
    let review: String = (1..=481).map(|n| format!("{n}\t\"评审\" 第 {n} 行：C:\\work\\round-28 ok\r\n")).collect();
    assert!(review.encode_utf16().count() > 2000 && review.lines().count() == 481);
    let text = round_text(&review, "");
    let _ = home::reply(&ws, project.clone(), round_reply(&workspace, &text, &review, "f1")).await;
    let message = ws.store.receipt("b", "f1").unwrap().expect("Core took the reply").input.text;
    assert!(message.contains(&format!("\n{text}\n")), "the Agent reads the answers whole");
    assert_eq!(sent_from(&ws, "b", "f1").1["form"]["fields"],
        json!([{"id":"review","label":"Codex review","type":"text","answer":review},{"id":"note","label":"Note","type":"text","answer":""}]));
    // Delivered: Home's retry of a send Core accepted marks the ask with the answers by id.
    let row = sections::live_key(&ws.store.db.read().unwrap(), &project, "after").unwrap().unwrap();
    let digest = home::reply_digest(None, &text, round_reply(&workspace, &text, &review, "f2").form.as_ref(), &[], &[]);
    let sent = crate::model::MessageReceipt { binding: None, files: vec![], file_paths: vec![], skills: vec![], status: "accepted".into(), turn_id: Some("t1".into()), error: None,
        origin: Some(json!({"kind":"home","projectId":project,"key":"after","version":1,"workspaceId":workspace,"reply":digest})),
        input: crate::model::MessageInput { client_message_id: "f2".into(), text: home::compose_ask("Code", &row, None, &text),
            text_blocks: None, images: vec![], expected_turn_id: Some("t1".into()), question: None, clarification: None } };
    ws.store.update_meta("b", "message/requested", &json!({}), move |m| m.message_receipts.push(sent)).unwrap();
    home::reply(&ws, project.clone(), round_reply(&workspace, &text, &review, "f2")).await.unwrap();
    let raw: String = ws.store.db.read().unwrap().query_row(
        "SELECT reply_form FROM project_brief_sections WHERE project_id=?1 AND key='after' AND live=1", [&project], |r| r.get(0)).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&raw).unwrap(), json!({"version":1,"formId":"round","answers":{"review":review,"note":""}}));
}

/// YN-103: the longest form reply Home may send, MAX_REPLY bytes, is taken,
/// and the conversation still shows its snapshot: each answer is said twice
/// in the reply and once in the snapshot. Here the answer is mostly ESC, as
/// in a pasted terminal log, the character that costs most as JSON (6
/// bytes, \u001b, beside its 1 in the line). One byte more sends nothing.
#[tokio::test]
async fn the_longest_form_reply_keeps_its_snapshot() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("s1", 0, vec![round_ask()])).await;
    let workspace = ws.store.workspace_id().unwrap();
    // Every byte but the review's own: an empty one's reply, without its "(no answer)".
    let room = home::MAX_REPLY - (round_text("", "").len() - "(no answer)".len());
    // ESC costs 1 + 6 bytes, a quote 1 + 2, a letter 1 + 1.
    let mut esc = room / 7;
    if room - 7 * esc == 1 {
        esc -= 1;
    }
    let rest = room - 7 * esc;
    let review = format!("{}{}{}", "\u{1b}".repeat(esc), "\"".repeat(rest % 2), "a".repeat((rest - 3 * (rest % 2)) / 2));
    let text = round_text(&review, "");
    assert_eq!(text.len(), home::MAX_REPLY);
    let _ = home::reply(&ws, project.clone(), round_reply(&workspace, &text, &review, "f1")).await;
    let (_, kept) = sent_from(&ws, "b", "f1");
    assert_eq!(kept["form"]["fields"][0]["answer"], json!(review));
    // Shown with it: within what Core shows of a snapshot (input_origin).
    let mut turns = vec![json!({"id":"t1","items":[{"id":"i1","type":"userMessage","clientId":"f1","content":[{"type":"text","text":"x"}]}]})];
    crate::input_origin::annotate(&ws.store.db.read().unwrap(), "b", &mut turns).unwrap();
    assert_eq!(turns[0]["items"][0]["_yuzunoHome"]["snapshot"], kept);
    // YN-201: in the conversation's window this message, over an Item's
    // bound, is sent as its preview: with the snapshot still, within the
    // bound a Home preview is held to, its escapes counted.
    turns[0]["items"][0]["content"] = json!([{"type":"text","text":text}]);
    let shown = crate::conversation_window::bounded_item(&turns[0]["items"][0]);
    assert_eq!((shown["type"].as_str(), &shown["_yuzunoHome"]["snapshot"]), (Some("historyPreview"), &kept));
    assert!(serde_json::to_vec(&shown).unwrap().len() <= crate::conversation_window::MAX_HOME_PREVIEW_BYTES);
    // One byte more: refused before anything is recorded.
    let error = home::reply(&ws, project.clone(), round_reply(&workspace, &format!("{text} "), &review, "f2")).await.unwrap_err();
    assert!(error.to_string().starts_with("reply_too_long"), "{error}");
    assert!(ws.store.receipt("b", "f2").unwrap().is_none());
}

// T-9: a reply's receipt names the section it answered by its identity on
// Home, which is what tells that section's fate from another's later under
// the same key. Asked again and resolved, an ask keeps its identity; a card
// removed and its key written anew is another section, with later versions.
// Home shows each history entry with its identity and why it ended.
#[tokio::test]
async fn a_reply_names_its_section_so_home_tells_it_from_a_later_one_under_its_key() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("k1", 0, vec![put("plan", "report"), put("decide", "ask")])).await;
    let workspace = ws.store.workspace_id().unwrap();
    let (plan, decide) = (identity(&ws, &project, "plan"), identity(&ws, &project, "decide"));
    assert_ne!(plan, decide);
    let card = home::ReplyInput { shown_version: None, about_version: None, key: Some("plan".into()), agent_id: "b".into(), text: "Looks right".into(), client_message_id: "r1".into(),
        choice: None, version: Some(1), title: Some("About plan".into()), ask_version: None, workspace_id: None, form: None, images: vec![], files: vec![], intent: Default::default(), note: None };
    let _ = home::reply(&ws, project.clone(), card).await;
    let ask = home::ReplyInput { shown_version: None, about_version: None, key: Some("decide".into()), agent_id: "b".into(), text: String::new(), client_message_id: "r2".into(),
        choice: Some("left".into()), version: None, title: None, ask_version: Some(1), workspace_id: Some(workspace), form: None, images: vec![], files: vec![], intent: Default::default(), note: None };
    let _ = home::reply(&ws, project.clone(), ask).await;
    assert_eq!((section_id(&ws, "b", "r1"), section_id(&ws, "b", "r2")), (json!(plan), json!(decide)));
    // The ask asked again, then resolved; the card removed, its key written as an ask, which is resolved.
    let mut again = put("decide", "ask");
    again["ask"]["question"] = json!("Which way now?");
    accept(&ws, "a", input("k2", 1, vec![again, op("remove", "plan")])).await;
    assert_eq!(identity(&ws, &project, "decide"), decide, "asked again, the same section");
    accept(&ws, "a", input("k3", 2, vec![op("resolve", "decide"), put("plan", "ask")])).await;
    let later = identity(&ws, &project, "plan");
    assert_ne!(later, plan, "a key written anew is another section");
    accept(&ws, "a", input("k4", 3, vec![op("resolve", "plan")])).await;
    let read = home::build(&ws.store).unwrap();
    let history: Vec<(String, i64, i64, String)> = read["projects"][0]["brief"]["history"].as_array().unwrap().iter()
        .map(|s| (s["key"].as_str().unwrap().into(), s["id"].as_i64().unwrap(), s["version"].as_i64().unwrap(), s["historyReason"].as_str().unwrap().into()))
        .collect();
    let entry = |key: &str, id: i64| history.iter().find(|(k, i, _, _)| k == key && *i == id).cloned();
    let (_, _, decided, why) = entry("decide", decide).expect("the ask answered, in History");
    assert_eq!(why, "resolved");
    assert!(decided > 1, "resolving moved it past the version answered: {history:?}");
    history_index_tests::check(&ws.store);
    let (_, _, removed, why) = entry("plan", plan).expect("the card answered, in History");
    assert_eq!(why, "removed");
    let (_, _, resolved, why) = entry("plan", later).expect("the later ask under its key, in History");
    assert_eq!(why, "resolved");
    // Removing keeps the version answered; the key's later section continues past it.
    assert_eq!(removed, 1, "{history:?}");
    assert!(resolved > removed, "versions keep rising under a key: {history:?}");
    assert!(read["projects"][0]["brief"]["sections"].as_array().unwrap().iter().all(|s| s["key"] != "plan" && s["key"] != "decide"));
}

#[test]
fn the_tools_come_from_the_contract_and_brief_get_and_update_load_without_search() {
    let listed = crate::collaboration_store::tool_definitions();
    for name in TOOLS {
        let tool = listed.iter().find(|t| t["name"] == name).expect("listed with the collaboration tools");
        assert_eq!(tool, &tool_definition(name));
        assert_eq!(tool["_meta"]["anthropic/alwaysLoad"].as_bool(), (name != "brief_guide").then_some(true), "{name}");
        assert_eq!(tool["description"], brief_contract().unwrap()["toolDescriptions"][name], "{name}");
        let parsed: rmcp::model::Tool = serde_json::from_value(tool.clone()).unwrap();
        assert_eq!(parsed.meta.is_some(), name != "brief_guide");
    }
    let schema = &tool_definition("brief_update")["inputSchema"];
    assert_eq!(schema["required"], json!(["requestId", "expectedVersion"]));
    assert!(schema["properties"].as_object().unwrap().keys().all(|key| !key.contains("agent") && key != "turnId"));
    // Core enforces the numbers the contract tells Agents.
    let limits = &brief_contract().unwrap()["limits"];
    assert!(limits.get("openAsksPerAgent").is_none(), "no per-Agent ask limit (YN-11)");
    for (key, value) in [("topics", MAX_TOPICS as u64), ("subtopicsPerTopic", MAX_SUBTOPICS as u64),
        ("attachments", MAX_ATTACHMENTS as u64), ("snapshotFileBytes", SNAPSHOT_FILE_BYTES), ("snapshotBriefBytes", SNAPSHOT_BRIEF_BYTES),
        ("historyDays", HISTORY_DAYS as u64), ("recentlyLeft", sections::RECENTLY_LEFT as u64), ("chartSeries", attachments::CHART_SERIES as u64),
        ("chartPointsPerSeriesFromData", attachments::CHART_POINTS as u64)] {
        assert_eq!(limits[key].as_u64(), Some(value), "{key}");
    }
    assert!(hard_rules().chars().count() <= 1500);
    assert_eq!(hard_rules(), brief_contract().unwrap()["hardRules"]);
}

/// YN-212 C3 R1: an Ask-only member may write the card of a Task it answers
/// for. The generated rules say so, and so do the rules and guide Core falls
/// back on without the contract, never "only your own Asks" alone.
#[test]
fn the_rules_and_their_fallbacks_say_the_card_of_a_task_answered_for() {
    assert!(hard_rules().contains("write only your own Asks and a card of a Task you answer for."), "{}", hard_rules());
    assert!(FALLBACK_RULES.contains("and the card of a Task you answer for: its status or report at its key (yn-90), bound with task"));
    assert!(FALLBACK_RULES.contains("apart from a Task's card, which its Project's leads and the Agent answering for the Task write too"));
    assert!(FALLBACK_GUIDE.contains("apart from a Task's card, which its Project's leads and the Agent answering for the Task write too"));
}

#[test]
fn the_guide_is_served_whole_or_by_part() {
    let whole = guide(&json!({})).unwrap();
    assert_eq!(whole["guide"], brief_contract().unwrap()["guide"]);
    assert_eq!(whole["schemaVersion"], json!(brief_schema_version()));
    assert_eq!(guide(&json!({"part":"charts"})).unwrap()["guide"], brief_contract().unwrap()["guideParts"]["charts"]);
    assert!(guide(&json!({"part":"nope"})).unwrap_err().to_string().starts_with("invalid_input"));
    assert!(guide(&json!({"other":1})).is_err());
}

#[tokio::test]
async fn the_generated_validator_checks_sections_for_core() {
    let (_dir, ws, project) = lab();
    let checker = Checker::Node(Arc::new(crate::results::Validator::from_env()));
    let mut good = put("decide", "ask");
    good["time"] = json!({"due":"2026-11-01T00:00:00Z"});
    let accepted = update::update(&ws, &checker, "a", input("a1", 0, vec![good])).await.unwrap();
    assert!(accepted.is_ok(), "{accepted:?}");
    let read = brief(&ws, "a");
    assert_eq!(section(&read, "decide")["ask"]["question"], "Which way?");
    assert_eq!(section(&read, "decide")["time"]["due"], "2026-11-01T00:00:00Z");
    let mut bad = put("other", "ask");
    bad["ask"]["reply"] = json!({});
    let rejected = update::update(&ws, &checker, "a", input("a2", 1, vec![bad])).await.unwrap().unwrap_err();
    assert_eq!(rejected["problems"][0]["code"], "ask_without_reply", "{rejected}");
    assert_eq!(rejected["problems"][0]["path"], "changes[0].ask.reply");
    assert_eq!(rejected["problems"][0]["guide"], "brief_guide ask");
    assert_eq!(version(&ws, &project), 1);
}

/// YN-14 A1: a section Core can repair is accepted with its repairs; they
/// stay with it until a put replaces it or an edit replaces the repaired block.
#[tokio::test]
async fn a_repaired_section_is_accepted_and_keeps_its_repairs_until_written_again() {
    let (_dir, ws, project) = lab();
    let checker = Checker::Node(Arc::new(crate::results::Validator::from_env()));
    let mut change = put("review", "report");
    change["body"] = json!({"root":"body","elements":{"body":{"type":"BriefBody","props":{},"children":["note","log"]},
        "note":markdown("Hello"),"log":{"type":"Code","props":{"code":"FAIL x"}}}});
    let sent = input("r1", 0, vec![change]);

    // validateOnly says what Core would repair, and writes nothing.
    let mut only = sent.clone();
    only["validateOnly"] = json!(true);
    let previewed = update::update(&ws, &checker, "a", only).await.unwrap().unwrap();
    assert_eq!((previewed["valid"].clone(), previewed["repairs"][0]["code"].clone()), (json!(true), json!("component_to_markdown")));
    assert_eq!(version(&ws, &project), 0);

    let accepted = update::update(&ws, &checker, "a", sent.clone()).await.unwrap().unwrap();
    assert_eq!(accepted["repairs"][0]["code"], "component_to_markdown", "{accepted}");
    assert_eq!(accepted["repairs"][0]["path"], "changes[0].body.elements.log");
    assert!(accepted["repairs"][0]["reason"].as_str().unwrap().contains("\"Code\" became Markdown"));
    let shown = section(&brief(&ws, "a"), "review").clone();
    assert_eq!(shown["body"]["elements"]["log"], json!({"type":"Markdown","props":{"text":"```\nFAIL x\n```"}}));
    assert_eq!(shown["repairs"].as_array().map(Vec::len), Some(1));
    assert_eq!(shown["repairs"][0]["path"], "body.elements.log");
    // Home reads the same repairs.
    let home = home::build(&ws.store).unwrap();
    let on_home = home["projects"][0]["brief"]["sections"].as_array().unwrap().iter().find(|s| s["key"] == "review").unwrap().clone();
    assert_eq!(on_home["repairs"], shown["repairs"]);
    // The same requestId replays the first answer, repairs and all.
    assert_eq!(update::update(&ws, &checker, "a", sent).await.unwrap().unwrap(), accepted);

    // An edit of another block keeps them; its answer has none of its own.
    let kept = update::update(&ws, &checker, "a", input("r2", 1, vec![edit("review", json!({"note":markdown("Hi")}))])).await.unwrap().unwrap();
    assert_eq!(kept["repairs"], Value::Null);
    assert_eq!(section(&brief(&ws, "a"), "review")["repairs"], shown["repairs"]);
    // An edit that replaces the repaired block as it should be ends them.
    update::update(&ws, &checker, "a", input("r3", 2, vec![edit("review", json!({"log":markdown("Fixed.")}))])).await.unwrap().unwrap();
    assert_eq!(section(&brief(&ws, "a"), "review")["repairs"], Value::Null);
    // A section that needs none is stored with none.
    let mut again = put("review", "report");
    again["body"]["elements"]["note"] = json!({"type":"Markdown","props":{"text":"Hello","format":"gfm"}});
    let repaired = update::update(&ws, &checker, "a", input("r4", 3, vec![again])).await.unwrap().unwrap();
    assert_eq!(repaired["repairs"][0]["code"], "dropped_field");
    update::update(&ws, &checker, "a", input("r5", 4, vec![put("review", "report")])).await.unwrap().unwrap();
    assert_eq!(section(&brief(&ws, "a"), "review")["repairs"], Value::Null);
    assert_eq!(version(&ws, &project), 5);
}

#[tokio::test]
async fn an_html_attachment_is_found_for_a_preview_as_its_kept_snapshot() {
    let (dir, ws, project) = lab();
    let file = dir.path().join("proto.html");
    std::fs::write(&file, "<button>Try</button>").unwrap();
    let mut change = put("design", "report");
    change["attachments"] = json!([{"name":"proto.html","path":file}]);
    accept(&ws, "a", input("a1", 0, vec![change])).await;
    // The source file changes; the preview reads the snapshot kept with the section.
    std::fs::write(&file, "changed").unwrap();
    let kept = crate::project_brief::attachment_file(&ws, &project, "design", "proto.html", None).await.unwrap();
    assert_eq!(std::fs::read_to_string(&kept.path).unwrap(), "<button>Try</button>");
    assert_eq!(kept.path.file_name().and_then(|n| n.to_str()), Some(kept.sha256.as_str()), "named by its SHA-256");
    assert!(crate::project_brief::attachment_file(&ws, &project, "design", "other.html", None).await.is_err());
    assert!(crate::project_brief::attachment_file(&ws, &project, "nope", "proto.html", None).await.is_err());
}

#[tokio::test]
async fn routes_take_a_percent_encoded_section_key_as_one_segment() {
    use tower::ServiceExt;
    let (dir, ws, project) = lab();
    let data = dir.path().join("loss.csv");
    std::fs::write(&data, "step,loss\n1,2\n").unwrap();
    let mut change = put("round-12/review", "report");
    change["attachments"] = json!([{"name":"loss.csv","path":data}]);
    accept(&ws, "a", input("a1", 0, vec![change])).await;
    let app = router().with_state(ws.clone());
    let get = |uri: String| axum::http::Request::builder().uri(uri).body(axum::body::Body::empty()).unwrap();
    let response = app.clone().oneshot(get(format!("/api/projects/{project}/brief/attachments/round-12%2Freview/loss.csv"))).await.unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.headers()["content-type"], "text/csv");
    assert_eq!(response.headers()["content-security-policy"], "sandbox; default-src 'none'");
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.unwrap();
    assert_eq!(&bytes[..], b"step,loss\n1,2\n");
    let response = app.clone().oneshot(get(format!("/api/projects/{project}/brief/attachments/round-12%2Fnope/loss.csv"))).await.unwrap();
    assert_eq!(response.status(), 404);
    let response = app.oneshot(get("/api/home".into())).await.unwrap();
    assert_eq!(response.status(), 200);
}

#[tokio::test]
async fn over_mcp_brief_update_answers_with_structured_receipts_and_rejections() {
    use rmcp::{
        model::CallToolRequestParams,
        transport::{streamable_http_client::StreamableHttpClientTransportConfig, StreamableHttpClientTransport},
        ServiceExt as _,
    };
    let (_dir, ws, project) = lab();
    // The brief_ prefix reaches this module through Workspace::collaboration_call.
    assert_eq!(ws.collaboration_call(Some("a"), "brief_get", json!({})).await.unwrap()["projectId"], project);
    assert_eq!(ws.collaboration_call(Some("a"), "brief_guide", json!({"part":"ask"})).await.unwrap()["part"], "ask");
    assert!(ws.collaboration_call(None, "brief_update", json!({"requestId":"u"})).await.unwrap_err().to_string().starts_with("agent_only"));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let config = crate::collaboration_mcp::agent_http_config(&ws, "a", &format!("http://127.0.0.1:{port}")).unwrap();
    let token = config["headers"]["Authorization"].as_str().unwrap().strip_prefix("Bearer ").unwrap().to_owned();
    let app = crate::collaboration_mcp::router(ws.clone(), port);
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let transport = StreamableHttpClientTransport::with_client(
        reqwest::Client::builder().timeout(std::time::Duration::from_secs(15)).build().unwrap(),
        StreamableHttpClientTransportConfig::with_uri(format!("http://127.0.0.1:{port}/mcp/a")).auth_header(token),
    );
    let client = tokio::time::timeout(std::time::Duration::from_secs(10), ().serve(transport)).await.unwrap().unwrap();
    let tools = client.list_all_tools().await.unwrap();
    for (name, always) in [("brief_get", true), ("brief_update", true), ("brief_guide", false)] {
        let tool = tools.iter().find(|tool| tool.name == name).unwrap();
        assert_eq!(tool.meta.as_ref().and_then(|meta| meta.0.get("anthropic/alwaysLoad")).cloned(), always.then_some(json!(true)), "{name}");
    }
    let update = |arguments: Value| CallToolRequestParams::new("brief_update").with_arguments(arguments.as_object().unwrap().clone());
    let rejected = client.call_tool(update(json!({"requestId":"m1","expectedVersion":5,"noChange":true}))).await.unwrap();
    assert_eq!(rejected.is_error, Some(true));
    let rejected = rejected.structured_content.unwrap();
    assert_eq!((rejected["accepted"].clone(), rejected["problems"][0]["code"].clone()), (json!(false), json!("version_conflict")));
    assert_eq!(rejected["latest"]["version"], 0);
    let accepted = client.call_tool(update(json!({"requestId":"m2","expectedVersion":0,"changes":[put("plan", "report")]}))).await.unwrap();
    assert_ne!(accepted.is_error, Some(true), "{:?}", accepted.structured_content);
    let accepted = accepted.structured_content.unwrap();
    assert_eq!((accepted["receipt"]["agentId"].clone(), accepted["receipt"]["turnId"].clone()), (json!("a"), json!("t1")));
    // Identity comes from the endpoint, never from arguments.
    let claimed = client.call_tool(update(json!({"requestId":"m3","expectedVersion":1,"noChange":true,"agentId":"b"}))).await.unwrap();
    assert_eq!(claimed.is_error, Some(true));
    assert_eq!(turn_receipt(&ws.store, "b", "t1").unwrap(), None);
    // No Agent-facing operation changes the list; only the user HTTP route.
    assert!(!tools.iter().any(|tool| tool.name.contains("editor")));
    assert!(ws.collaboration_call(Some("a"), "home_editors_set", json!({"editorAgentIds":["a"]})).await.is_err());
    set_leads(&ws, &project, &[]);
    let refused = client.call_tool(update(input("m4", 1, vec![put("plan", "report")]))).await.unwrap();
    assert_eq!(refused.structured_content.unwrap()["problems"][0]["code"], "ask_only");
    let ask = client.call_tool(update(input("m5", 1, vec![put("plan/question", "ask")]))).await.unwrap();
    assert_ne!(ask.is_error, Some(true), "{:?}", ask.structured_content);
    let _ = client.cancel().await;
    server.abort();
}

#[tokio::test]
async fn an_owner_moved_out_of_the_project_leaves_its_sections_to_claim_unless_moved_back_first() {
    let (_dir, ws, project) = lab();
    let other = ws.store.create_project("Research", BTreeMap::new()).unwrap().id;
    accept(&ws, "a", input("a1", 0, vec![put("plan", "report")])).await;
    accept(&ws, "c", input("c1", 1, vec![put("notes", "status")])).await;
    // a moves to another Project, c to none.
    ws.store.set_agent_project("a", Some(&other)).unwrap();
    ws.store.set_agent_project("c", None).unwrap();
    let read = brief(&ws, "b");
    assert_eq!(section(&read, "plan")["owner"], json!({"agentId":"a","name":"Agent a","state":"moved"}));
    assert_eq!(section(&read, "notes")["owner"]["state"], "moved");
    // On Home they leave the main view: moved away, their owners lead the Project no more (YN-2 S4).
    let home = home::build(&ws.store).unwrap();
    let team = home["projects"][0]["brief"]["teamSections"].as_array().unwrap().clone();
    assert_eq!(team.iter().find(|s| s["key"] == "plan").unwrap()["owner"]["state"], "moved");
    // The moved owner can no longer write there.
    let left = reject(&ws, "a", json!({"requestId":"a2","projectId":project,"expectedVersion":2,"changes":[put("plan", "report")]})).await;
    assert_eq!(codes(&left), ["not_owner"]);
    assert!(left["problems"][0]["reason"].as_str().unwrap().contains("left this Project"), "{left}");
    let rejected = reject(&ws, "b", input("b1", 2, vec![put("plan", "report")])).await;
    assert_eq!(codes(&rejected), ["not_owner"]);
    assert!(rejected["problems"][0]["reason"].as_str().unwrap().contains("left this Project"));
    accept(&ws, "b", input("b2", 2, vec![op("claim", "plan")])).await;
    assert_eq!(section(&brief(&ws, "b"), "plan")["owner"]["agentId"], "b");
    // Moved back by the user after the claim (it leads again): the section stays the claimer's.
    ws.store.user_moves_agent("a", Some(&project)).unwrap();
    assert_eq!(codes(&reject(&ws, "a", input("a3", 3, vec![put("plan", "report")])).await), ["not_owner"]);
    // Moved back by the user before anyone claims: c owns its section again.
    ws.store.user_moves_agent("c", Some(&project)).unwrap();
    assert_eq!(section(&brief(&ws, "b"), "notes")["owner"]["state"], "active");
    assert_eq!(codes(&reject(&ws, "b", input("b3", 3, vec![op("claim", "notes")])).await), ["not_orphan"]);
    accept(&ws, "c", input("c2", 3, vec![put("notes", "status")])).await;
    // An Agent that never owned anything there is simply not in the Project.
    let outsider = json!({"requestId":"d1","projectId":project,"expectedVersion":4,"noChange":true});
    assert_eq!(codes(&reject(&ws, "d", outsider).await), ["not_in_project"]);
}

#[path = "editors_tests.rs"]
mod editors_tests;
#[path = "release_handover_tests.rs"]
mod release_handover_tests;
#[path = "patch_tests.rs"]
mod patch_tests;
#[path = "executor_needs_tests.rs"]
mod executor_needs_tests;
#[path = "executor_gate_tests.rs"]
mod executor_gate_tests;
#[path = "recently_left_tests.rs"]
mod recently_left_tests;
#[path = "cas_tests.rs"]
mod cas_tests;
#[path = "opened_tests.rs"]
mod opened_tests;
#[path = "card_tests.rs"]
mod card_tests;
#[path = "history_index_tests.rs"]
pub(super) mod history_index_tests;
#[path = "reply_image_tests.rs"]
mod reply_image_tests;
#[path = "reply_file_tests.rs"]
mod reply_file_tests;
#[path = "ask_note_tests.rs"]
mod ask_note_tests;
#[path = "reply_order_tests.rs"]
mod reply_order_tests;
#[path = "follow_through_tests.rs"]
mod follow_through_tests;
#[path = "ask_hint_tests.rs"]
mod ask_hint_tests;
#[path = "as_of_tests.rs"]
mod as_of_tests;
#[path = "proposal_tests.rs"]
mod proposal_tests;
#[path = "designation_tests.rs"]
mod designation_tests;
#[path = "revision_tests.rs"]
mod revision_tests;
#[path = "report_ask_tests.rs"]
mod report_ask_tests;

/// The user's Overview layout: a summary across the top, then two columns.
fn overview() -> Value {
    json!({"op":"put","key":"overview","kind":"status","title":"Overview",
        "status":{"asOf":"2026-10-18T05:00:00Z","validFor":86400},
        "attachments":[{"name":"spec","url":"https://example.com/spec","caption":"The plan"}],
        "body":{"root":"body","elements":{
            "body":{"type":"BriefBody","props":{},"children":["now","split","files"]},
            "files":{"type":"Attachments","props":{"items":[{"name":"spec"}]}},
            "now":{"type":"Group","props":{"title":"Where we are","tone":"accent"},"children":["summary"]},
            "summary":{"type":"Markdown","props":{"text":"Converging."}},
            "split":{"type":"Columns","props":{"widths":[3,2]},"children":["work","next"]},
            "work":{"type":"Group","props":{"title":"Progress"},"children":["progress"]},
            "progress":{"type":"Markdown","props":{"text":"Step 1 of 3."}},
            "next":{"type":"Group","props":{"title":"Findings"},"children":["findings"]},
            "findings":{"type":"Markdown","props":{"text":"None yet."}}}}})
}

fn edit(key: &str, elements: Value) -> Value {
    json!({"op":"edit","key":key,"elements":elements})
}

fn markdown(text: &str) -> Value {
    json!({"type":"Markdown","props":{"text":text}})
}

/// YN-195: a status edited or patched without status is current as of that
/// write, its validity kept; one that sends status says when its facts are
/// from; and an edit may send a status section's status alone.
#[tokio::test]
async fn a_status_edited_without_status_is_current_as_of_the_write() {
    let (_dir, ws, project) = lab();
    let mut old = put("state", "status");
    old["status"] = json!({"asOf":"2026-01-01T00:00:00Z","validFor":60});
    accept(&ws, "a", input("a1", 0, vec![old, put("notes", "report")])).await;
    assert_eq!(section(&brief(&ws, "a"), "state")["status"]["stale"], true);
    let fresh = |read: &Value| {
        let status = &section(read, "state")["status"];
        let at = chrono::DateTime::parse_from_rfc3339(status["asOf"].as_str().unwrap()).unwrap();
        assert!((chrono::Utc::now() - at.with_timezone(&chrono::Utc)).num_seconds() < 60, "{status}");
        assert_eq!((status["validFor"].clone(), status["stale"].clone()), (json!(60), json!(false)), "{status}");
    };
    accept(&ws, "a", input("a2", 1, vec![edit("state", json!({"note":markdown("Steady.")}))])).await;
    fresh(&brief(&ws, "a"));
    let mut stale = put("state", "status");
    stale["status"] = json!({"asOf":"2026-01-01T00:00:00Z","validFor":60});
    accept(&ws, "a", input("a3", 2, vec![stale])).await;
    let patched = json!({"op":"patch","key":"state","patch":[{"op":"replace","path":"/elements/note/props/text","value":"Still steady."}]});
    accept(&ws, "a", input("a4", 3, vec![patched])).await;
    fresh(&brief(&ws, "a"));
    // Sent with the edit, the status is the author's: when its facts are from.
    let mut dated = edit("state", json!({"note":markdown("As of the morning run.")}));
    dated["status"] = json!({"asOf":"2026-10-18T06:00:00Z","validFor":600});
    accept(&ws, "a", input("a5", 4, vec![dated])).await;
    assert_eq!(section(&brief(&ws, "a"), "state")["status"]["asOf"], "2026-10-18T06:00:00Z");
    // The status alone, no block: the body stays as it was.
    let body = section(&brief(&ws, "a"), "state")["body"].clone();
    let alone = json!({"op":"edit","key":"state","status":{"asOf":"2026-10-18T07:00:00Z","validFor":900}});
    let changed = accept(&ws, "a", input("a6", 5, vec![alone])).await;
    assert_eq!(changed["sections"], json!([{"key":"state","version":6}]));
    let read = brief(&ws, "a");
    assert_eq!((section(&read, "state")["body"].clone(), section(&read, "state")["status"]["asOf"].clone(), section(&read, "state")["status"]["validFor"].clone()),
        (body, json!("2026-10-18T07:00:00Z"), json!(900)));
    // A report has no status to refresh; an edit with neither blocks nor status nor task changes nothing and is refused.
    accept(&ws, "a", input("a7", 6, vec![edit("notes", json!({"note":markdown("Done.")}))])).await;
    assert!(section(&brief(&ws, "a"), "notes").get("status").is_none());
    let empty = reject(&ws, "a", input("a8", 7, vec![json!({"op":"edit","key":"state"})])).await;
    assert_eq!(codes(&empty), ["invalid_change"], "{empty}");
    assert_eq!(version(&ws, &project), 7);
}

/// YN-195: Asks take no sub-topic place. Reports and statuses fill a topic's
/// four, and a new Ask under a full topic is still taken.
#[tokio::test]
async fn asks_take_no_sub_topic_place() {
    let (_dir, ws, _project) = lab();
    let mut changes: Vec<Value> = (1..=3).map(|n| put(&format!("t0/s{n}"), "report")).collect();
    changes.extend([put("t0/q1", "ask"), put("t0/q2", "ask")]);
    accept(&ws, "a", input("a1", 0, changes)).await;
    accept(&ws, "a", input("a2", 1, vec![put("t0/s4", "status")])).await;
    let full = reject(&ws, "a", input("a3", 2, vec![put("t0/s5", "report")])).await;
    assert_eq!(codes(&full), ["topic_limit"], "{full}");
    assert!(full["problems"][0]["reason"].as_str().unwrap().contains("Asks take none"), "{full}");
    accept(&ws, "a", input("a4", 2, vec![put("t0/q3", "ask")])).await;
    let keys: Vec<String> = brief(&ws, "a")["sections"].as_array().unwrap().iter().map(|s| s["key"].as_str().unwrap().to_owned()).collect();
    assert_eq!(keys.iter().filter(|key| key.starts_with("t0/")).count(), 7, "{keys:?}");
}

#[tokio::test]
async fn an_edit_replaces_only_the_named_blocks_and_keeps_layout_attachments_and_status() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("a1", 0, vec![overview()])).await;
    let before = section(&brief(&ws, "a"), "overview").clone();
    let changed = accept(&ws, "a", input("a2", 1, vec![edit("overview", json!({"progress":markdown("Step 2 of 3.")}))])).await;
    assert_eq!(changed["sections"], json!([{"key":"overview","version":2}]));
    let after = section(&brief(&ws, "a"), "overview").clone();
    assert_eq!(after["body"]["elements"]["progress"]["props"]["text"], "Step 2 of 3.");
    // Every other block, the order, the title, the attachment snapshot and the status's validity are as they were;
    // the status, edited without one, is current as of this edit (YN-195).
    let mut expected = before["body"].clone();
    expected["elements"]["progress"] = markdown("Step 2 of 3.");
    assert_eq!(after["body"], expected);
    for field in ["title", "attachments", "kind", "owner"] {
        assert_eq!(after[field], before[field], "{field}");
    }
    assert_eq!(after["status"]["validFor"], before["status"]["validFor"]);
    assert!(after["status"]["asOf"].as_str().unwrap() > before["status"]["asOf"].as_str().unwrap(), "{after}");
    // A second edit, with the status refreshed, changes just that block and the status.
    let at = "2026-10-18T06:00:00Z";
    let mut second = edit("overview", json!({"findings":markdown("Loss falls 6% after warm-up.")}));
    second["status"] = json!({"asOf":at,"validFor":86400});
    accept(&ws, "a", input("a3", 2, vec![second])).await;
    let latest = section(&brief(&ws, "a"), "overview").clone();
    assert_eq!(latest["body"]["elements"]["findings"]["props"]["text"], "Loss falls 6% after warm-up.");
    assert_eq!(latest["body"]["elements"]["progress"]["props"]["text"], "Step 2 of 3.");
    assert_eq!(latest["status"]["asOf"], at);
    assert_eq!(latest["attachments"], before["attachments"]);
    assert_eq!(latest["version"], 3);
    // A new block may join as the child of a block the edit replaces.
    let grown = edit("overview", json!({
        "next":{"type":"Group","props":{"title":"Findings"},"children":["findings","jobs"]},
        "jobs":{"type":"LiveRefs","props":{"items":[{"kind":"task","id":"T-12"}]}}}));
    accept(&ws, "a", input("a4", 3, vec![grown])).await;
    let grown = section(&brief(&ws, "a"), "overview").clone();
    assert_eq!(grown["body"]["elements"]["next"]["children"], json!(["findings","jobs"]));
    assert_eq!(grown["body"]["elements"]["jobs"]["type"], "LiveRefs");
    assert_eq!(version(&ws, &project), 4);
}

#[tokio::test]
async fn an_edit_never_reopens_a_replied_ask() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("a1", 0, vec![put("decide", "ask")])).await;
    assert!(sections::mark_replied_live(&ws.store, &project, "decide", "Left: go").unwrap());
    accept(&ws, "a", input("a2", 1, vec![edit("decide", json!({"note":markdown("More context.")}))])).await;
    let ask = section(&brief(&ws, "a"), "decide").clone();
    assert_eq!((ask["ask"]["state"].clone(), ask["ask"]["replyText"].clone()), (json!("replied"), json!("Left: go")));
    assert_eq!(ask["ask"]["question"], "Which way?");
    assert_eq!(ask["body"]["elements"]["note"]["props"]["text"], "More context.");
}

// YN-223: Home draws an answered ask from the reply as the user gave it to
// that version (the snapshot its receipt keeps): kept through an edit of its
// body, gone once its owner asks again; a reply from before Core kept one has
// none, and an Agent's brief_get never carries it.
#[tokio::test]
async fn home_shows_a_replied_asks_reply_as_the_user_gave_it_to_that_version() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("q1", 0, vec![put("decide", "ask")])).await;
    let workspace = ws.store.workspace_id().unwrap();
    let row = sections::live_key(&ws.store.db.read().unwrap(), &project, "decide").unwrap().unwrap();
    let message = home::compose_ask("Code", &row, home::choice(&row, "left").as_ref(), "Go");
    // Home's first send was accepted: its retry marks version 1.
    let sent = crate::model::MessageReceipt { binding: None, files: vec![], file_paths: vec![], skills: vec![], status: "accepted".into(), turn_id: Some("t1".into()), error: None,
        origin: Some(json!({"kind":"home","projectId":project,"key":"decide","version":1,"workspaceId":workspace,
            "reply":home::reply_digest(Some("left"), "Go", None, &[], &[])})),
        input: crate::model::MessageInput { client_message_id: "m1".into(), text: message, text_blocks: None, images: vec![],
            expected_turn_id: Some("t1".into()), question: None, clarification: None } };
    ws.store.update_meta("b", "message/requested", &json!({}), move |m| m.message_receipts.push(sent)).unwrap();
    let reply = || home::ReplyInput { shown_version: None, about_version: None, key: Some("decide".into()), agent_id: "b".into(), text: "Go".into(), client_message_id: "m1".into(),
        choice: Some("left".into()), version: None, title: None, ask_version: Some(1), workspace_id: Some(workspace.clone()), form: None,
        images: vec![], files: vec![], intent: Default::default(), note: None };
    home::reply(&ws, project.clone(), reply()).await.unwrap();
    let shown = |ws: &Workspace| -> Value {
        let home = home::build(&ws.store).unwrap();
        home["projects"][0]["brief"]["sections"].as_array().unwrap().iter().find(|s| s["key"] == "decide").unwrap().clone()
    };
    let given = snapshot(json!({"sectionKind":"ask","title":"About decide","question":"Which way?","options":two_ways(),
        "choice":{"id":"left","label":"Left"},"text":"Go"}));
    let answered = shown(&ws);
    assert_eq!((answered["ask"]["state"].clone(), answered["ask"]["replyText"].clone()), (json!("replied"), json!("Left: Go")));
    assert_eq!(answered["ask"]["replySnapshot"], given);
    // A reply Core accepted after it, whose mark never ran: its retry marks it (review 62a6e4eb).
    let accepted = |client: &str, choice: &str, label: &str, text: &str| crate::model::MessageReceipt { binding: None, files: vec![], file_paths: vec![],
        skills: vec![], status: "accepted".into(), turn_id: Some("t1".into()), error: None,
        origin: Some(json!({"kind":"home","projectId":project,"key":"decide","version":1,"workspaceId":workspace,
            "reply":home::reply_digest(Some(choice), text, None, &[], &[])})),
        input: crate::model::MessageInput { client_message_id: client.into(),
            text: home::compose_ask("Code", &row, Some(&(choice.to_owned(), label.to_owned())), text), text_blocks: None,
            images: vec![], expected_turn_id: Some("t1".into()), question: None, clarification: None } };
    let again = |client: &str, choice: &str, text: &str| home::ReplyInput { shown_version: None, about_version: None, key: Some("decide".into()), agent_id: "b".into(), text: text.into(),
        client_message_id: client.into(), choice: Some(choice.into()), version: None, title: None, ask_version: Some(1),
        workspace_id: Some(workspace.clone()), form: None, images: vec![], files: vec![], intent: Default::default(), note: None };
    let m2 = accepted("m2", "right", "Right", "Delivered on its retry");
    ws.store.update_meta("b", "message/requested", &json!({}), move |m| m.message_receipts.push(m2)).unwrap();
    home::reply(&ws, project.clone(), again("m2", "right", "Delivered on its retry")).await.unwrap();
    let retried = snapshot(json!({"sectionKind":"ask","title":"About decide","question":"Which way?","options":two_ways(),
        "choice":{"id":"right","label":"Right"},"text":"Delivered on its retry"}));
    let marked = shown(&ws);
    assert_eq!((marked["ask"]["replyText"].clone(), marked["ask"]["replySnapshot"].clone()), (json!("Right: Delivered on its retry"), retried));
    // The user replies again; a late retry of an earlier reply then never overwrites that newer one.
    let later = snapshot(json!({"sectionKind":"ask","title":"About decide","question":"Which way?","options":two_ways(),
        "choice":{"id":"right","label":"Right"},"text":"On second thought"}));
    let m3 = accepted("m3", "right", "Right", "On second thought");
    ws.store.update_meta("b", "message/requested", &json!({}), move |m| m.message_receipts.push(m3)).unwrap();
    assert!(sections::mark_replied_form(&ws.store, &project, "decide", 1, "Right: On second thought", sections::Marked {
        snapshot: Some(&later), sent: Some(sections::Sent { agent: "b", client: "m3", fresh: true }), ..Default::default() }).unwrap());
    for (retry, choice, text) in [(reply(), "left", "Go"), (again("m2", "right", "Delivered on its retry"), "right", "Delivered on its retry")] {
        let answered = home::reply(&ws, project.clone(), retry).await.unwrap();
        assert_eq!(answered.status, "accepted", "the retry of {choice}: {text} answers with its first send's receipt");
        let kept_later = shown(&ws);
        assert_eq!((kept_later["ask"]["replyText"].clone(), kept_later["ask"]["replySnapshot"].clone()), (json!("Right: On second thought"), later.clone()));
    }
    let given = later;
    // Its owner's edit of the body keeps the reply as it was given; an Agent's read never carries it.
    accept(&ws, "a", input("q2", 1, vec![edit("decide", json!({"note":markdown("Started on the left.")}))])).await;
    let edited = shown(&ws);
    assert_eq!((edited["version"].clone(), edited["ask"]["state"].clone()), (json!(2), json!("replied")));
    assert_eq!(edited["ask"]["replySnapshot"], given);
    assert!(section(&brief(&ws, "a"), "decide")["ask"].get("replySnapshot").is_none());
    // Asked again: open, and the earlier reply's snapshot is gone with its text.
    accept(&ws, "a", input("q3", 2, vec![put("decide", "ask")])).await;
    let again = shown(&ws);
    assert_eq!(again["ask"]["state"], "open");
    assert!(again["ask"].get("replySnapshot").is_none(), "{again}");
    let kept: Option<String> = ws.store.db.read().unwrap().query_row(
        "SELECT reply_snapshot FROM project_brief_sections WHERE project_id=?1 AND key='decide' AND live=1", [&project], |r| r.get(0)).unwrap();
    assert_eq!(kept, None);
    // A reply marked without one, as before Core kept them: replied, with no snapshot.
    assert!(sections::mark_replied_live(&ws.store, &project, "decide", "Right").unwrap());
    let earlier = shown(&ws);
    assert_eq!(earlier["ask"]["state"], "replied");
    assert!(earlier["ask"].get("replySnapshot").is_none(), "{earlier}");
}

#[tokio::test]
async fn an_edit_is_refused_whole_for_unknown_or_root_blocks_other_owners_and_stale_versions() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("a1", 0, vec![overview()])).await;
    let unchanged = section(&brief(&ws, "a"), "overview").clone();
    let refused = reject(&ws, "a", input("a2", 1, vec![edit("overview", json!({"nope":markdown("x")}))])).await;
    assert_eq!(codes(&refused), ["unknown_element"]);
    assert_eq!(refused["problems"][0]["path"], "changes[0].elements.nope");
    let refused = reject(&ws, "a", input("a3", 1, vec![edit("overview", json!({"body":{"type":"BriefBody","props":{},"children":["now"]}}))])).await;
    assert_eq!(codes(&refused), ["edit_root"]);
    assert_eq!(codes(&reject(&ws, "b", input("b1", 1, vec![edit("overview", json!({"progress":markdown("Mine now.")}))])).await), ["not_owner"]);
    assert_eq!(codes(&reject(&ws, "a", input("a4", 1, vec![edit("missing", json!({"x":markdown("x")}))])).await), ["not_found"]);
    assert_eq!(codes(&reject(&ws, "a", input("a5", 0, vec![edit("overview", json!({"progress":markdown("Late.")}))])).await), ["version_conflict"]);
    // Malformed edits.
    let mut titled = edit("overview", json!({"progress":markdown("x")}));
    titled["title"] = json!("New title");
    assert_eq!(codes(&reject(&ws, "a", input("a6", 1, vec![titled])).await), ["invalid_change"]);
    assert_eq!(codes(&reject(&ws, "a", input("a7", 1, vec![edit("overview", json!({}))])).await), ["invalid_change"]);
    assert_eq!(codes(&reject(&ws, "a", input("a8", 1, vec![edit("overview", json!({"progress":"text"}))])).await), ["invalid_change"]);
    // A batch is all or nothing: the valid put beside a refused edit is not kept.
    let mixed = input("a9", 1, vec![put("notes", "report"), edit("overview", json!({"nope":markdown("x")}))]);
    assert_eq!(codes(&reject(&ws, "a", mixed).await), ["unknown_element"]);
    let read = brief(&ws, "a");
    assert!(section(&read, "notes").is_null(), "nothing of the batch is kept");
    assert_eq!(section(&read, "overview"), &unchanged);
    assert_eq!(version(&ws, &project), 1);
}

#[tokio::test]
async fn a_retried_edit_is_answered_once_and_not_applied_twice() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("a1", 0, vec![overview()])).await;
    let call = input("same", 1, vec![edit("overview", json!({"progress":markdown("Step 2 of 3.")}))]);
    let first = accept(&ws, "a", call.clone()).await;
    let again = accept(&ws, "a", call).await;
    assert_eq!(first, again);
    assert_eq!(version(&ws, &project), 2);
    assert_eq!(section(&brief(&ws, "a"), "overview")["version"], 2);
}

/// An author's card size (T-18, Lead 2457, 2473), through brief_update and
/// the generated validator: kept with the body and read as written on
/// brief_get, Home and History; a size outside the three is refused where it
/// stands; a summary without one is accepted and advised, and still takes an
/// edit, a status and an unchanged put, nothing written into it.
#[tokio::test]
async fn an_authors_card_size_is_kept_with_its_summary_and_read_as_written() {
    let (_dir, ws, project) = lab();
    let checker = Checker::Node(Arc::new(crate::results::Validator::from_env()));
    let sized = |size: Option<&str>| {
        let mut summary = json!({"lead":"answer"});
        if let Some(size) = size {
            summary["size"] = json!(size);
        }
        json!({"root":"body","elements":{
            "body":{"type":"BriefBody","props":{"summary":summary},"children":["answer"]},
            "answer":{"type":"Markdown","props":{"text":"B lowers loss."}}}})
    };
    let size_of = |section: &Value| section["body"]["elements"]["body"]["props"]["summary"]["size"].clone();
    let advice = |answer: &Value| answer["advice"].as_array().cloned().unwrap_or_default();
    let mut card = put("eval", "report");
    card["body"] = sized(Some("wide"));
    let accepted = update::update(&ws, &checker, "a", input("s1", 0, vec![card.clone()])).await.unwrap().unwrap();
    assert!(advice(&accepted).is_empty(), "{accepted}");
    assert_eq!(size_of(section(&brief(&ws, "a"), "eval")), "wide");
    let on_home = |ws: &Workspace, list: &str, key: &str| {
        let home = home::build(&ws.store).unwrap();
        home["projects"][0]["brief"][list].as_array().unwrap().iter().find(|s| s["key"] == key).cloned().unwrap_or(Value::Null)
    };
    assert_eq!(size_of(&on_home(&ws, "sections", "eval")), "wide");
    // An edit of another block keeps it.
    let v = version(&ws, &project);
    update::update(&ws, &checker, "a", input("s2", v, vec![edit("eval", json!({"answer":markdown("B lowers loss by 4%.")}))])).await.unwrap().unwrap();
    assert_eq!(size_of(section(&brief(&ws, "a"), "eval")), "wide");
    // A size outside the three is refused where it stands, and nothing
    // changes; one in another letter case is repaired (YN-14).
    let v = version(&ws, &project);
    for bad in [json!("huge"), json!(2)] {
        let mut wrong = card.clone();
        wrong["body"]["elements"]["body"]["props"]["summary"]["size"] = bad.clone();
        let rejected = update::update(&ws, &checker, "a", input("s3", v, vec![wrong])).await.unwrap().unwrap_err();
        assert_eq!((rejected["problems"][0]["code"].clone(), rejected["problems"][0]["path"].clone()),
            (json!("invalid_field"), json!("changes[0].body.elements.body.props.summary.size")), "{bad}: {rejected}");
    }
    assert_eq!(version(&ws, &project), v);
    let mut cased = card.clone();
    cased["body"]["elements"]["body"]["props"]["summary"]["size"] = json!("Wide");
    let mut check = input("s3", v, vec![cased]);
    check["validateOnly"] = json!(true);
    let validated = update::update(&ws, &checker, "a", check).await.unwrap().unwrap();
    assert_eq!((validated["valid"].clone(), validated["repairs"][0]["code"].clone()), (json!(true), json!("normalized_value")), "{validated}");
    assert_eq!(version(&ws, &project), v);
    // The author's next size, in the next version; seen, it goes to History with it.
    card["body"] = sized(Some("large"));
    update::update(&ws, &checker, "a", input("s4", v, vec![card.clone()])).await.unwrap().unwrap();
    assert_eq!(size_of(section(&brief(&ws, "a"), "eval")), "large");
    let shown = section(&brief(&ws, "a"), "eval")["version"].as_i64().unwrap();
    sections::mark_seen(&ws.store, &project, &[("eval".into(), shown)]).unwrap();
    assert_eq!(size_of(&on_home(&ws, "history", "eval")), "large");
    // A summary without a size: accepted and advised once, at the summary.
    let mut old = put("load", "status");
    old["body"] = sized(None);
    let v = version(&ws, &project);
    let accepted = update::update(&ws, &checker, "a", input("s5", v, vec![old])).await.unwrap().unwrap();
    assert_eq!(advice(&accepted).iter().map(|a| (a["code"].clone(), a["path"].clone())).collect::<Vec<_>>(),
        [(json!("summary_size_missing"), json!("changes[0].body.elements.body.props.summary"))], "{accepted}");
    // Its Markdown alone, its status with an unchanged block, and the whole section put again as it reads:
    // each accepted as before, and no size written into its summary.
    let v = version(&ws, &project);
    update::update(&ws, &checker, "a", input("s6", v, vec![edit("load", json!({"answer":markdown("Load is steady.")}))])).await.unwrap().unwrap();
    let mut status_only = edit("load", json!({"answer":markdown("Load is steady.")}));
    status_only["status"] = json!({"asOf":now(),"validFor":600});
    update::update(&ws, &checker, "a", input("s7", version(&ws, &project), vec![status_only])).await.unwrap().unwrap();
    let read = section(&brief(&ws, "a"), "load").clone();
    assert_eq!(read["status"]["validFor"], 600);
    let mut again = put("load", "status");
    again["body"] = read["body"].clone();
    update::update(&ws, &checker, "a", input("s8", version(&ws, &project), vec![again])).await.unwrap().unwrap();
    assert_eq!(size_of(section(&brief(&ws, "a"), "load")), Value::Null);
    assert_eq!(size_of(&on_home(&ws, "sections", "load")), Value::Null);
}

#[tokio::test]
async fn the_generated_validator_checks_layout_and_edits_whole() {
    let (_dir, ws, project) = lab();
    let checker = Checker::Node(Arc::new(crate::results::Validator::from_env()));
    let accepted = update::update(&ws, &checker, "a", input("a1", 0, vec![overview()])).await.unwrap();
    assert!(accepted.is_ok(), "{accepted:?}");
    // An edit is checked whole. One that leaves a block out of the tree has
    // it removed, as the edit unlinked it (YN-14), and the repair names the
    // edit's own path.
    let orphaning = edit("overview", json!({"next":{"type":"Group","props":{"title":"Findings"},"children":[]}}));
    let repaired = update::update(&ws, &checker, "a", input("a2", 1, vec![orphaning])).await.unwrap().unwrap();
    assert_eq!(repaired["repairs"][0]["code"], "fixed_tree", "{repaired}");
    assert_eq!(repaired["repairs"][0]["path"], "changes[0].elements");
    assert_eq!(section(&brief(&ws, "a"), "overview")["body"]["elements"]["findings"], Value::Null);
    // Columns widths that do not match its children are dropped.
    let mismatched = edit("overview", json!({"split":{"type":"Columns","props":{"widths":[1,1,1]},"children":["work","next"]}}));
    let repaired = update::update(&ws, &checker, "a", input("a3", 2, vec![mismatched])).await.unwrap().unwrap();
    assert_eq!(repaired["repairs"][0]["code"], "dropped_layout", "{repaired}");
    assert_eq!(repaired["repairs"][0]["path"], "changes[0].elements.split.props");
    assert_eq!(section(&brief(&ws, "a"), "overview")["body"]["elements"]["split"]["props"], json!({}));
    // status only on a status section: the envelope is never repaired.
    update::update(&ws, &checker, "a", input("a4", 3, vec![put("notes", "report")])).await.unwrap().unwrap();
    let mut misplaced = edit("notes", json!({"note":markdown("x")}));
    misplaced["status"] = json!({"asOf":"2026-10-18T06:00:00Z","validFor":600});
    let rejected = update::update(&ws, &checker, "a", input("a5", 4, vec![misplaced])).await.unwrap().unwrap_err();
    assert_eq!(rejected["problems"][0]["code"], "misplaced_field", "{rejected}");
    assert_eq!(rejected["problems"][0]["path"], "changes[0].status");
    let edited = update::update(&ws, &checker, "a", input("a6", 4, vec![edit("overview", json!({"progress":markdown("Step 2 of 3.")}))])).await.unwrap();
    assert!(edited.is_ok(), "{edited:?}");
    assert_eq!(version(&ws, &project), 5);
}

#[tokio::test]
async fn an_edit_keeps_the_snapshots_and_the_charts_that_read_them() {
    let (dir, ws, project) = lab();
    let checker = Checker::Node(Arc::new(crate::results::Validator::from_env()));
    let file = dir.path().join("loss.csv");
    std::fs::write(&file, "step,loss\n1,0.5\n2,0.4\n").unwrap();
    let change = json!({"op":"put","key":"curves","kind":"report","title":"Curves",
        "attachments":[{"name":"loss.csv","path":file,"caption":"Loss per step"}],
        "body":{"root":"body","elements":{
            "body":{"type":"BriefBody","props":{},"children":["note","loss"]},
            "note":markdown("Falling."),
            "loss":{"type":"LineChart","props":{"id":"loss","title":"Loss","x":{"label":"Step"},"y":{"label":"Loss"},
                "data":{"attachment":"loss.csv","x":"step","series":[{"name":"Loss","column":"loss"}]}}}}}});
    update::update(&ws, &checker, "a", input("a1", 0, vec![change])).await.unwrap().unwrap();
    let before = section(&brief(&ws, "a"), "curves")["attachments"].clone();
    // The file changes on disk; the edit takes no new snapshot of it.
    std::fs::write(&file, "step,loss\n1,9\n").unwrap();
    let edited = update::update(&ws, &checker, "a", input("a2", 1, vec![edit("curves", json!({"note":markdown("Still falling.")}))])).await.unwrap();
    assert!(edited.is_ok(), "{edited:?}");
    let after = section(&brief(&ws, "a"), "curves").clone();
    assert_eq!((after["version"].clone(), after["attachments"].clone()), (json!(2), before));
    let cache = attachments::dir(&ws.data_dir);
    let (snapshot, _) = attachments::snapshot_file(&ws.store, &cache, &project, "curves", "loss.csv", Some(2)).unwrap().ok().unwrap();
    assert_eq!(std::fs::read_to_string(snapshot).unwrap(), "step,loss\n1,0.5\n2,0.4\n");
    let chart = attachments::chart(&ws.store, &cache, &project, "curves", "loss", Some(2)).unwrap().ok().unwrap();
    assert_eq!(chart["series"][0]["points"], json!([[1.0, 0.5], [2.0, 0.4]]));
    // With the file gone from disk, an edit still keeps the snapshot as written.
    std::fs::remove_file(&file).unwrap();
    let edited = update::update(&ws, &checker, "a", input("a3", 2, vec![edit("curves", json!({"note":markdown("Flat now.")}))])).await.unwrap();
    assert!(edited.is_ok(), "{edited:?}");
    let latest = section(&brief(&ws, "a"), "curves").clone();
    assert_eq!((latest["version"].clone(), latest["attachments"].clone()), (json!(3), after["attachments"].clone()));
    let (snapshot, _) = attachments::snapshot_file(&ws.store, &cache, &project, "curves", "loss.csv", Some(3)).unwrap().ok().unwrap();
    assert_eq!(std::fs::read_to_string(snapshot).unwrap(), "step,loss\n1,0.5\n2,0.4\n");
    assert_eq!(rows(&ws, "SELECT COUNT(*) FROM project_brief_snapshots"), 1);
    let rejected = update::update(&ws, &checker, "a", input("hide-chart", 3, vec![edit("curves", json!({"loss":markdown("No chart now.")}))])).await.unwrap().unwrap_err();
    assert_eq!(codes(&rejected), ["unused_attachment"]);
    assert_eq!(section(&brief(&ws, "a"), "curves"), &latest);
}

#[tokio::test]
async fn a_puts_unused_attachment_is_shown_and_an_edit_removing_its_last_use_is_refused_atomically() {
    for key in ["tasks-board", "development"] {
        let (dir, ws, project) = lab();
        let checker = Checker::Node(Arc::new(crate::results::Validator::from_env()));
        let file = dir.path().join("preview.png");
        std::fs::write(&file, b"fixture image bytes").unwrap();
        let mut change = put(key, "status");
        change["attachments"] = json!([{"name":"preview.png","path":file}]);
        // A put's registration nothing shows is repaired (YN-14): Core shows it
        // in an Attachments block at the end of the root and says so.
        let accepted = update::update(&ws, &checker, "a", input("unused", 0, vec![change])).await.unwrap().unwrap();
        assert_eq!(accepted["repairs"][0]["code"], "showed_attachment", "{accepted}");
        assert_eq!(accepted["repairs"][0]["path"], "changes[0].body.elements.files");
        assert_eq!(accepted["repairs"][0]["guide"], "brief_guide attachments");
        let before = section(&brief(&ws, "a"), key).clone();
        assert_eq!(before["body"]["elements"]["body"]["children"], json!(["note", "files"]));
        assert_eq!(before["body"]["elements"]["files"], json!({"type":"Attachments","props":{"items":[{"name":"preview.png"}]}}));
        assert_eq!(before["repairs"][0]["path"], "body.elements.files");
        assert_eq!(rows(&ws, "SELECT COUNT(*) FROM project_brief_snapshots"), 1);

        // An edit that stops showing it is not repaired: refused, nothing changed.
        let remove_last = edit(key, json!({"files":markdown("Preview removed.")}));
        let rejected = update::update(&ws, &checker, "a", input("remove-last", 1, vec![remove_last])).await.unwrap().unwrap_err();
        assert_eq!(codes(&rejected), ["unused_attachment"]);
        assert_eq!(section(&brief(&ws, "a"), key), &before);
        assert_eq!(version(&ws, &project), 1);
        assert_eq!(rows(&ws, "SELECT COUNT(*) FROM project_brief_receipts"), 1);
        let (snapshot, _) = attachments::snapshot_file(&ws.store, &attachments::dir(&ws.data_dir), &project, key, "preview.png", None).unwrap().ok().unwrap();
        assert_eq!(std::fs::read(snapshot).unwrap(), b"fixture image bytes");
    }
}

#[tokio::test]
async fn legacy_unused_attachments_stay_readable_and_unrelated_edits_keep_asks_and_snapshots() {
    let (dir, ws, project) = lab();
    let checker = Checker::Node(Arc::new(crate::results::Validator::from_env()));
    let file = dir.path().join("old.png");
    std::fs::write(&file, b"original snapshot").unwrap();
    let mut ask = put("legacy", "ask");
    ask["attachments"] = json!([{"name":"old.png","path":file}]);
    let mut report = put("old-report", "report");
    report["attachments"] = ask["attachments"].clone();
    // Persist exactly what pre-upgrade Core accepted, without the new validator.
    accept(&ws, "a", input("legacy", 0, vec![ask.clone(), report.clone()])).await;
    assert!(sections::mark_replied_live(&ws.store, &project, "legacy", "Left: go").unwrap());
    let before = section(&brief(&ws, "a"), "legacy").clone();
    std::fs::remove_file(&file).unwrap();
    // Editing an unrelated block must not restage files or reopen an Ask.
    update::update(&ws, &checker, "a", input("text", 1, vec![edit("legacy", json!({"note":markdown("More context.")}))])).await.unwrap().unwrap();
    let after = section(&brief(&ws, "a"), "legacy").clone();
    assert_eq!(after["attachments"], before["attachments"]);
    assert_eq!(after["ask"], before["ask"]);
    assert_eq!(after["body"]["elements"]["note"]["props"]["text"], "More context.");
    let (snapshot, _) = attachments::snapshot_file(&ws.store, &attachments::dir(&ws.data_dir), &project, "legacy", "old.png", None).unwrap().ok().unwrap();
    assert_eq!(std::fs::read(snapshot).unwrap(), b"original snapshot");
    // Historical reads likewise do not run today's write validator.
    sections::mark_seen(&ws.store, &project, &[("old-report".into(), 1)]).unwrap();
    let home = home::build(&ws.store).unwrap();
    let historical = &home["projects"][0]["brief"]["history"][0];
    assert_eq!(historical["key"], "old-report");
    assert_eq!(historical["body"], report["body"]);
    assert_eq!(historical["attachments"][0]["snapshot"], true);
    history_index_tests::check(&ws.store);

    // An edit cannot forge context.
    let mut forged = edit("legacy", json!({"note":markdown("Spoofed.")}));
    forged["previousBody"] = body("fake");
    assert_eq!(codes(&reject(&ws, "a", input("forged", 2, vec![forged])).await), ["invalid_change"]);
    assert_eq!(section(&brief(&ws, "a"), "legacy"), &after);

    // Repair through edit keeps the attachment snapshot and the replied Ask.
    update::update(&ws, &checker, "a", input("show", 2, vec![edit("legacy", json!({"note":{"type":"Attachments","props":{"items":[{"name":"old.png"}]}}}))])).await.unwrap().unwrap();
    let repaired = section(&brief(&ws, "a"), "legacy").clone();
    let rejected = update::update(&ws, &checker, "a", input("regress", 3, vec![edit("legacy", json!({"note":markdown("Hidden again.")}))])).await.unwrap().unwrap_err();
    assert_eq!(codes(&rejected), ["unused_attachment"]);
    assert_eq!(section(&brief(&ws, "a"), "legacy"), &repaired);
    assert_eq!(repaired["ask"], before["ask"]);
    assert_eq!(repaired["attachments"], before["attachments"]);
    assert_eq!(version(&ws, &project), 3);

    // A full replacement checks every registration again, legacy ones
    // included: an unused one is shown (YN-14), and a put asks again.
    let replaced = update::update(&ws, &checker, "a", input("put", 3, vec![ask.clone()])).await.unwrap().unwrap();
    assert_eq!(replaced["repairs"][0]["code"], "showed_attachment", "{replaced}");
    let after_put = section(&brief(&ws, "a"), "legacy").clone();
    assert_eq!(after_put["body"]["elements"]["files"], json!({"type":"Attachments","props":{"items":[{"name":"old.png"}]}}));
    assert_eq!(after_put["ask"]["state"], "open");
}

#[tokio::test]
async fn an_ask_only_member_edits_only_its_own_ask_by_its_stored_kind() {
    let (_dir, ws, project) = lab();
    // b wrote a status and an ask while it could edit content; then only a may.
    accept(&ws, "b", input("b1", 0, vec![put("old", "status"), put("question", "ask")])).await;
    set_leads(&ws, &project, &["a"]);
    // Its old status is regular content: the edit is refused and nothing changes.
    assert_eq!(codes(&reject(&ws, "b", input("b2", 1, vec![edit("old", json!({"note":markdown("Still mine?")}))])).await), ["ask_only"]);
    // A batch of an allowed ask edit and a refused status edit is refused whole.
    let mixed = input("b3", 1, vec![edit("question", json!({"note":markdown("Context.")})), edit("old", json!({"note":markdown("x")}))]);
    assert!(codes(&reject(&ws, "b", mixed).await).contains(&"ask_only".into()));
    assert_eq!(version(&ws, &project), 1);
    assert_eq!(section(&brief(&ws, "b"), "question")["body"]["elements"]["note"]["props"]["text"], "Hello");
    // Its own ask it may edit, and a reply stays a reply.
    assert!(sections::mark_replied_live(&ws.store, &project, "question", "Left").unwrap());
    accept(&ws, "b", input("b4", 1, vec![edit("question", json!({"note":markdown("Context.")}))])).await;
    let ask = section(&brief(&ws, "b"), "question").clone();
    assert_eq!((ask["ask"]["state"].clone(), ask["body"]["elements"]["note"]["props"]["text"].clone()), (json!("replied"), json!("Context.")));
    // An editor still edits only its own sections.
    assert_eq!(codes(&reject(&ws, "a", input("a1", 2, vec![edit("question", json!({"note":markdown("Mine now.")}))])).await), ["not_owner"]);
}

thread_local! {
    /// Run once by the next FAKE_THEN check: while Core checks a change,
    /// after it read the section and before it writes.
    static BETWEEN: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = std::cell::RefCell::new(None);
}
fn fake_then(section: &Value) -> Result<Value, Value> {
    if let Some(run) = BETWEEN.with(|between| between.borrow_mut().take()) {
        run();
    }
    fake(section)
}

#[tokio::test]
async fn a_reply_arriving_while_an_edit_is_checked_is_kept() {
    let (_dir, ws, project) = lab();
    accept(&ws, "a", input("a1", 0, vec![put("decide", "ask")])).await;
    let (store, at) = (ws.clone(), project.clone());
    BETWEEN.with(|between| {
        *between.borrow_mut() = Some(Box::new(move || assert!(sections::mark_replied_live(&store.store, &at, "decide", "Left: go").unwrap())))
    });
    let answer = update::update(&ws, &Checker::Fake(fake_then), "a", input("a2", 1, vec![edit("decide", json!({"note":markdown("More context.")}))]))
        .await
        .unwrap();
    assert!(answer.is_ok(), "{answer:?}");
    assert!(BETWEEN.with(|between| between.borrow().is_none()), "the reply landed between the read and the write");
    let ask = section(&brief(&ws, "a"), "decide").clone();
    assert_eq!((ask["ask"]["state"].clone(), ask["ask"]["replyText"].clone()), (json!("replied"), json!("Left: go")));
    assert_eq!(ask["body"]["elements"]["note"]["props"]["text"], "More context.");
    assert_eq!(ask["version"], 2);
}

#[tokio::test]
async fn home_names_each_section_by_an_id_that_outlives_edits_but_not_a_rewrite() {
    let (_dir, ws, _project) = lab();
    let shown = |ws: &Workspace, key: &str| {
        let view = home::build(&ws.store).unwrap();
        view["projects"][0]["brief"]["sections"].as_array().unwrap().iter().find(|s| s["key"] == key).cloned().unwrap_or(Value::Null)
    };
    accept(&ws, "a", input("a1", 0, vec![put("plan", "report"), put("notes", "report")])).await;
    let first = shown(&ws, "plan")["id"].clone();
    assert!(first.is_i64(), "{first}");
    assert_ne!(first, shown(&ws, "notes")["id"], "one id per section");
    // A new version, whole or by block, is the same section.
    accept(&ws, "a", input("a2", 1, vec![put("plan", "report")])).await;
    accept(&ws, "a", input("a3", 2, vec![json!({"op":"edit","key":"plan","elements":{"note":{"type":"Markdown","props":{"text":"Edited."}}}})])).await;
    assert_eq!((shown(&ws, "plan")["id"].clone(), shown(&ws, "plan")["version"].clone()), (first.clone(), json!(3)));
    // Removed and written again under the same key: another section.
    accept(&ws, "a", input("a4", 3, vec![op("remove", "plan")])).await;
    accept(&ws, "a", input("a5", 4, vec![put("plan", "report")])).await;
    let again = shown(&ws, "plan");
    assert!(again["id"].is_i64() && again["id"] != first, "{again}");
    // Agents read their Brief without it.
    assert!(section(&brief(&ws, "a"), "plan").get("id").is_none());
}

#[tokio::test]
async fn a_report_marked_seen_is_the_same_section_when_its_owner_writes_it_again() {
    let (_dir, ws, project) = lab();
    let panel = |ws: &Workspace| home::build(&ws.store).unwrap()["projects"][0]["brief"].clone();
    let live = |ws: &Workspace, key: &str| {
        panel(ws)["sections"].as_array().unwrap().iter().find(|s| s["key"] == key).cloned().unwrap_or(Value::Null)
    };
    let history = |ws: &Workspace, key: &str| {
        panel(ws)["history"].as_array().unwrap().iter().filter(|s| s["key"] == key).cloned().collect::<Vec<_>>()
    };
    accept(&ws, "a", input("a1", 0, vec![put("notes", "report")])).await;
    let id = live(&ws, "notes")["id"].clone();
    // Seen at its current version, the report moves to history under its id.
    sections::mark_seen(&ws.store, &project, &[("notes".into(), 1)]).unwrap();
    assert!(live(&ws, "notes").is_null());
    let seen = history(&ws, "notes");
    assert_eq!((seen[0]["id"].clone(), seen[0]["historyReason"].clone(), seen[0]["currentSource"].clone()), (id.clone(), json!("seen"), json!(true)));
    // Its owner writes it again: the same section, live again.
    accept(&ws, "a", input("a2", 1, vec![put("notes", "report")])).await;
    assert_eq!((live(&ws, "notes")["id"].clone(), live(&ws, "notes")["version"].clone()), (id.clone(), json!(2)));
    // And again after the next Seen.
    sections::mark_seen(&ws.store, &project, &[("notes".into(), 2)]).unwrap();
    accept(&ws, "a", input("a3", 2, vec![put("notes", "report")])).await;
    assert_eq!(live(&ws, "notes")["id"], id);
    // Removed, then written again: another section.
    accept(&ws, "a", input("a4", 3, vec![op("remove", "notes")])).await;
    assert_eq!(history(&ws, "notes")[0]["historyReason"], "removed");
    accept(&ws, "a", input("a5", 4, vec![put("notes", "report")])).await;
    let rewritten = live(&ws, "notes")["id"].clone();
    assert!(rewritten.is_i64() && rewritten != id, "{rewritten}");
    // Another Agent writing a key after its owner's report was seen: another section.
    sections::mark_seen(&ws.store, &project, &[("notes".into(), 5)]).unwrap();
    accept(&ws, "b", input("b1", 5, vec![put("notes", "report")])).await;
    let other = live(&ws, "notes")["id"].clone();
    assert!(other != rewritten && other != id, "{other}");
    // A seen report whose owner may no longer edit Home is not a current source.
    accept(&ws, "c", input("c1", 6, vec![put("log", "report")])).await;
    sections::mark_seen(&ws.store, &project, &[("log".into(), 1)]).unwrap();
    assert_eq!(history(&ws, "log")[0]["currentSource"], true);
    set_leads(&ws, &project, &["a", "b"]);
    assert_eq!(history(&ws, "log")[0]["currentSource"], false);
}

#[tokio::test]
async fn after_history_expires_a_seen_report_continues_and_versions_keep_rising() {
    let (_dir, ws, project) = lab();
    let brief = |ws: &Workspace| home::build(&ws.store).unwrap()["projects"][0].clone();
    let live = |ws: &Workspace, key: &str| {
        brief(ws)["brief"]["sections"].as_array().unwrap().iter().find(|s| s["key"] == key).cloned().unwrap_or(Value::Null)
    };
    // History older than 30 days goes, body and attachments with it; each
    // key's ending (owner, identity, version, reason) stays.
    let expire = |ws: &Workspace| {
        let old = (chrono::Utc::now() - chrono::Duration::days(40)).to_rfc3339();
        let mut writer = ws.store.db.write().unwrap();
        let tx = writer.transaction().unwrap();
        tx.execute("UPDATE project_brief_sections SET history_at=?1 WHERE live=0", [&old]).unwrap();
        sections::expire_history(&tx).unwrap();
        tx.commit().unwrap();
    };
    accept(&ws, "a", input("a1", 0, vec![put("notes", "report")])).await;
    let id = live(&ws, "notes")["id"].clone();
    sections::mark_seen(&ws.store, &project, &[("notes".into(), 1)]).unwrap();
    expire(&ws);
    assert_eq!(rows(&ws, "SELECT COUNT(*) FROM project_brief_sections WHERE key='notes'"), 0, "the seen report itself is gone");
    // Its owner writes it again: the same section, a newer version, and new to the user.
    accept(&ws, "a", input("a2", 1, vec![put("notes", "report")])).await;
    let again = live(&ws, "notes");
    assert_eq!((again["id"].clone(), again["version"].clone(), again["seen"]["version"].clone()), (id.clone(), json!(2), json!(1)));
    assert_eq!(brief(&ws)["unseen"], 1, "the new version is not taken for the one seen");
    // Removed and expired, then written again: another section, versions still rising.
    accept(&ws, "a", input("a3", 2, vec![op("remove", "notes")])).await;
    expire(&ws);
    accept(&ws, "a", input("a4", 3, vec![put("notes", "report")])).await;
    let rewritten = live(&ws, "notes");
    assert!(rewritten["id"] != id, "{rewritten}");
    assert_eq!(rewritten["version"], 3);
    // Seen and expired, then another Agent writes the key: another section.
    sections::mark_seen(&ws.store, &project, &[("notes".into(), 3)]).unwrap();
    expire(&ws);
    accept(&ws, "b", input("b1", 4, vec![put("notes", "report")])).await;
    let other = live(&ws, "notes");
    assert!(other["id"] != id && other["id"] != rewritten["id"], "{other}");
    assert_eq!(other["version"], 4);
    // The first owner's earlier seen section never comes back under this key.
    accept(&ws, "b", input("b2", 5, vec![op("remove", "notes")])).await;
    accept(&ws, "a", input("a5", 6, vec![put("notes", "report")])).await;
    let last = live(&ws, "notes");
    assert!([&id, &rewritten["id"], &other["id"]].iter().all(|earlier| last["id"] != **earlier), "{last}");
    assert_eq!(last["version"], 5);
}

#[tokio::test]
async fn a_key_whose_history_went_before_the_upgrade_continues_above_its_seen_version() {
    let (_dir, ws, project) = lab();
    let live = |ws: &Workspace, key: &str| {
        home::build(&ws.store).unwrap()["projects"][0]["brief"]["sections"].as_array().unwrap().iter()
            .find(|s| s["key"] == key).cloned().unwrap_or(Value::Null)
    };
    for (n, request) in ["a1", "a2", "a3"].into_iter().enumerate() {
        accept(&ws, "a", input(request, n as i64, vec![put("notes", "report")])).await;
    }
    sections::mark_seen(&ws.store, &project, &[("notes".into(), 3)]).unwrap();
    // As an older Core leaves it: history expired, the seen version kept,
    // no endings yet. Then this Core's migration runs.
    {
        let writer = ws.store.db.write().unwrap();
        writer.execute_batch("DELETE FROM project_brief_sections WHERE key='notes'; DROP TABLE project_brief_endings;").unwrap();
        migrate(&writer).unwrap();
    }
    assert_eq!(rows(&ws, "SELECT COUNT(*) FROM project_brief_endings"), 0, "nothing to fill in from");
    assert_eq!(rows(&ws, "SELECT version FROM project_brief_seen WHERE key='notes'"), 3);
    accept(&ws, "a", input("a4", 3, vec![put("notes", "report")])).await;
    let again = live(&ws, "notes");
    assert_eq!((again["version"].clone(), again["seen"]["version"].clone()), (json!(4), json!(3)), "{again}");
    assert_eq!(home::build(&ws.store).unwrap()["projects"][0]["unseen"], 1, "new content is not taken for the version seen");
}

/// T-154: keys reads an index of every section without its body, and the
/// named sections in full beside it; without keys, every section as before.
#[tokio::test]
async fn keys_read_an_index_without_bodies_or_only_the_named_sections() {
    let (_dir, ws, _project) = lab();
    accept(&ws, "a", input("a1", 0, vec![put("plan", "report"), put("state", "status"), put("decide", "ask")])).await;
    let read = |input: Value| get(&ws.store, Some("b"), &input);
    let index = read(json!({"keys":[]})).unwrap();
    assert_eq!((index["sections"].clone(), index["missingKeys"].clone(), index["version"].clone()), (json!([]), json!([]), json!(1)));
    let entries = index["index"].as_array().unwrap();
    assert_eq!(entries.iter().map(|e| e["key"].clone()).collect::<Vec<_>>(), [json!("plan"), json!("state"), json!("decide")]);
    assert!(entries.iter().all(|e| e.get("body").is_none() && e.get("attachments").is_none() && e.get("refs").is_none()));
    assert_eq!((entries[0]["title"].clone(), entries[0]["owner"]["agentId"].clone()), (json!("About plan"), json!("a")));
    assert_eq!(entries[1]["status"]["stale"], false);
    assert_eq!(entries[2]["ask"]["state"], "open");
    assert_eq!(index["you"]["capabilities"]["editContent"], true);
    let named = read(json!({"keys":["plan","nope"]})).unwrap();
    assert_eq!(named["sections"].as_array().unwrap().len(), 1);
    assert_eq!(named["sections"][0]["body"], body("Hello"));
    assert_eq!((named["missingKeys"].clone(), named["index"].as_array().unwrap().len()), (json!(["nope"]), 3));
    let all = read(json!({})).unwrap();
    assert_eq!(all["sections"].as_array().unwrap().len(), 3);
    assert!(all.get("index").is_none() && all.get("missingKeys").is_none());
    let too_many: Vec<String> = (0..61).map(|n| format!("k{n}")).collect();
    for bad in [json!({"keys":"plan"}), json!({"keys":[1]}), json!({"keys":[""]}), json!({"keys":too_many}), json!({"fields":["plan"]})] {
        assert!(read(bad.clone()).unwrap_err().to_string().starts_with("invalid_input"), "{bad}");
    }
}

/// T-154: an editor owes no update and is told where outcomes go. Nothing is
/// resolved or refreshed for it: an authorized action may still be running,
/// and a stale status waits for new facts. Ask-only members get no advice.
#[tokio::test]
async fn editors_get_advice_never_a_duty_and_nothing_is_resolved_or_refreshed_for_them() {
    let (_dir, ws, project) = lab();
    let mut old = put("state", "status");
    old["status"] = json!({"asOf":"2026-01-01T00:00:00Z","validFor":60});
    accept(&ws, "a", input("a1", 0, vec![old, put("decide", "ask")])).await;
    assert!(sections::mark_replied_live(&ws.store, &project, "decide", "Left: go").unwrap());
    let before = version(&ws, &project);
    assert_eq!(agent_must_update_brief(&ws.store, "a").unwrap(), None);
    let you = brief(&ws, "a")["you"].clone();
    assert_eq!(you["capabilities"]["requiresTurnUpdate"], false);
    assert_eq!((you["homeHint"].clone(), you["staleStatus"].clone()), (json!(outcome_hint()), json!(["state"])));
    assert_eq!(you["repliedAsks"][0]["key"], "decide");
    let read = brief(&ws, "a");
    assert_eq!(section(&read, "decide")["ask"]["state"], "replied");
    assert_eq!(section(&read, "state")["status"], json!({"asOf":"2026-01-01T00:00:00Z","validFor":60,"stale":true}));
    assert_eq!(version(&ws, &project), before, "reading changed nothing");
    set_leads(&ws, &project, &["a"]);
    let ask_only = brief(&ws, "b")["you"].clone();
    assert_eq!(ask_only["capabilities"]["editContent"], false);
    assert!(ask_only.get("homeHint").is_none());
}

/// T-154: a task result tells its author where an outcome goes on Home, only
/// while it may edit that task's Project Brief. The mail it sends no longer
/// repeats the hint (YN-260): its reader has it in the MCP server's
/// instructions and brief_get's homeHint.
#[tokio::test]
async fn a_task_result_carries_home_advice_only_for_editors_of_its_project() {
    let (_dir, ws, project) = lab();
    let call = |actor: &str, op: &str, input: Value| ws.store.collaboration_call(Some(actor), op, input).unwrap();
    let deliver = |request: &str, project: Value| {
        let task = call("a", "task_create", json!({"requestId":format!("{request}-c"),"title":"Measure","projectId":project}))["task"].clone();
        let sent = call("a", "task_dispatch", json!({"requestId":format!("{request}-d"),"taskId":task["id"],
            "expectedVersion":task["version"],"toAgentId":"b"}));
        call("b", "task_submit_result", json!({"requestId":format!("{request}-s"),"taskId":task["id"],
            "expectedVersion":sent["task"]["version"],"dispatchId":sent["message"]["dispatchId"],"summary":"Found it."}))
    };
    let mail = |submitted: &Value| submitted["message"]["body"].as_str().unwrap().to_owned();
    let both = deliver("both", json!(project));
    assert_eq!(both["homeHint"], outcome_hint());
    assert!(!mail(&both).contains(outcome_hint()), "{}", mail(&both));
    // A task outside any Project: no Brief to keep, no advice.
    let none = deliver("none", Value::Null);
    assert!(none.get("homeHint").is_none() && !mail(&none).contains(outcome_hint()));
    // The user made b Ask-only: its result has no advice.
    set_leads(&ws, &project, &["a"]);
    let ask_only = deliver("ask-only", json!(project));
    assert!(ask_only.get("homeHint").is_none() && !mail(&ask_only).contains(outcome_hint()));
}

/// Review a490d813: the Home hint is advice. When its lookup fails, a task
/// result is still submitted and mailed, without the hint; the result's own
/// version and assignment checks still refuse what they refused before.
#[tokio::test]
async fn a_failed_home_hint_lookup_never_fails_a_task_result() {
    let (_dir, ws, project) = lab();
    let call = |actor: &str, op: &str, input: Value| ws.store.collaboration_call(Some(actor), op, input);
    let task = call("a", "task_create", json!({"requestId":"c","title":"Measure","projectId":project})).unwrap()["task"].clone();
    let sent = call("a", "task_dispatch", json!({"requestId":"d","taskId":task["id"],"expectedVersion":task["version"],"toAgentId":"b"})).unwrap();
    // A Home preference Core cannot read: every editor's hint lookup fails.
    ws.store.db.write().unwrap().execute(
        "INSERT OR REPLACE INTO workspace_meta(key,value) VALUES('home.presentation',X'00')", []).unwrap();
    let id = task["id"].as_str().unwrap();
    // home_hint takes the task's own key, as task_submit_result passes it.
    let key: String = ws.store.db.read().unwrap()
        .query_row("SELECT task_id FROM project_tasks WHERE project_id=?1", [&project], |r| r.get(0)).unwrap();
    assert!(home_hint(&ws.store, &ws.store.db.read().unwrap(), &key, "b").is_err());
    let submit = |actor: &str, request: &str, version: &Value| call(actor, "task_submit_result", json!({"requestId":request,
        "taskId":id,"expectedVersion":version,"dispatchId":sent["message"]["dispatchId"],"summary":"Found it."}));
    let version = sent["task"]["version"].clone();
    assert!(submit("b", "stale", &json!(1)).unwrap_err().to_string().starts_with("version_conflict"));
    assert!(submit("c", "not-the-executor", &version).is_err());
    let submitted = submit("b", "s", &version).unwrap();
    assert!(submitted.get("homeHint").is_none());
    assert_eq!(submitted["task"]["status"], "review");
    let mail = submitted["message"]["body"].as_str().unwrap();
    assert!(mail.contains("submitted a result") && !mail.contains(outcome_hint()), "{mail}");
    let inbox = call("a", "peer_read", json!({})).unwrap();
    assert!(inbox["messages"].as_array().unwrap().iter().any(|m| m["metadata"]["kind"] == "task_result"));
}

/// T-175: the user's Home presentation preference is kept in the Workspace's
/// database (another connection to the file reads it), and each editor
/// gets it, labelled as the user's: brief_get, its own task result and the
/// mail that result sends, which no longer repeats the hint (YN-260). Ask-only members get
/// neither. The default removes it, and with it every homePreference.
#[tokio::test]
async fn the_users_presentation_preference_reaches_editors_until_the_default_removes_it() {
    use presentation::{Presentation, Style};
    use tower::ServiceExt;
    let (dir, ws, project) = lab();
    let app = router().with_state(ws.clone());
    let send = |method: &str, body: Option<Value>| {
        let request = axum::http::Request::builder().method(method).uri("/api/home/presentation")
            .header("content-type", "application/json")
            .body(body.map_or_else(axum::body::Body::empty, |b| axum::body::Body::from(b.to_string()))).unwrap();
        let app = app.clone();
        async move {
            let response = app.oneshot(request).await.unwrap();
            let status = response.status();
            let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.unwrap();
            (status, serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null))
        }
    };
    // Nothing set: the old answers, nothing new.
    let (status, unset) = send("GET", None).await;
    assert_eq!((status.as_u16(), unset["style"].clone(), unset["agentText"].clone(), unset["scope"].clone()),
        (200, json!("default"), Value::Null, json!("workspace")));
    assert!(brief(&ws, "a")["you"].get("homePreference").is_none());

    let (status, saved) = send("PUT", Some(json!({"style":"visual","note":"  Charts   before\n prose. "}))).await;
    assert_eq!((status.as_u16(), saved["note"].clone()), (200, json!("Charts before prose.")));
    let text = saved["agentText"].as_str().unwrap().to_owned();
    assert!(text.starts_with("The user's Home presentation preference for this Workspace: lead with a visual summary"), "{text}");
    assert!(text.contains("In the user's words: \"Charts before prose.\"") && text.contains("exact figures, stated limits and risks, accessibility and the user's current instructions come first") && text.ends_with("changes no permission or Ask."), "{text}");
    assert!(saved["updatedAt"].is_string());
    for bad in [json!({"style":"bold"}), json!({"style":"visual","tone":"x"}), json!({"note":"x".repeat(301)})] {
        assert!(!send("PUT", Some(bad.clone())).await.0.is_success(), "{bad}");
    }
    assert_eq!(send("GET", None).await.1, saved, "a refused change leaves the saved one");

    let you = brief(&ws, "a")["you"].clone();
    assert_eq!((you["homeHint"].clone(), you["homePreference"].clone()), (json!(outcome_hint()), json!(text)));
    let call = |actor: &str, op: &str, input: Value| ws.store.collaboration_call(Some(actor), op, input).unwrap();
    let task = call("a", "task_create", json!({"requestId":"c","title":"Measure","projectId":project}))["task"].clone();
    let sent = call("a", "task_dispatch", json!({"requestId":"d","taskId":task["id"],"expectedVersion":task["version"],"toAgentId":"b"}));
    let submitted = call("b", "task_submit_result", json!({"requestId":"s","taskId":task["id"],
        "expectedVersion":sent["task"]["version"],"dispatchId":sent["message"]["dispatchId"],"summary":"Found it."}));
    assert_eq!(submitted["homePreference"], json!(text));
    let mail = submitted["message"]["body"].as_str().unwrap();
    assert!(mail.ends_with(&format!("\n{text}")) && !mail.contains(outcome_hint()), "{mail}");

    // Kept in the Workspace's database, which Core reads each time: another
    // connection to the file, as after a restart, reads the same.
    let file = rusqlite::Connection::open(dir.path().join("data").join("workspace.sqlite")).unwrap();
    assert_eq!(presentation::view(&file).unwrap(), saved);
    drop(file);

    set_leads(&ws, &project, &["a"]);
    assert!(brief(&ws, "b")["you"].get("homePreference").is_none(), "Ask-only: no advice");
    assert_eq!(brief(&ws, "a")["you"]["homePreference"], json!(text));

    // The user's words alone, without the visual sentence.
    let note_only = presentation::save(&ws.store, Presentation { style: Style::Default, note: "Short answers.".into(), brief_chat: None }).unwrap();
    let words = note_only["agentText"].as_str().unwrap();
    assert!(!words.contains("visual summary") && words.contains("\"Short answers.\""), "{words}");

    let (status, cleared) = send("PUT", Some(json!({"style":"default","note":""}))).await;
    assert_eq!((status.as_u16(), cleared["agentText"].clone(), cleared["updatedAt"].clone()), (200, Value::Null, Value::Null));
    assert!(brief(&ws, "a")["you"].get("homePreference").is_none());
    let count: i64 = ws.store.db.read().unwrap()
        .query_row("SELECT COUNT(*) FROM workspace_meta WHERE key='home.presentation'", [], |r| r.get(0)).unwrap();
    assert_eq!(count, 0, "the default is no row at all");
}

/// R-134: brief chat replies for requests, the user's switch in Settings →
/// Home. Off unless they turn it on, also for a preference saved before it;
/// a page that sends no `briefChat` (an older one) keeps what was saved;
/// apart from the presentation preference, whose text and homePreference it
/// never changes; kept in the Workspace's database. While on, an Agent
/// reads its reminder once a Turn (once every call where Core knows no Turn).
#[tokio::test]
async fn brief_chat_replies_are_the_user_s_switch_apart_from_the_preference() {
    use tower::ServiceExt;
    let (dir, ws, _project) = lab();
    let app = router().with_state(ws.clone());
    let send = |method: &str, body: Option<Value>| {
        let request = axum::http::Request::builder().method(method).uri("/api/home/presentation")
            .header("content-type", "application/json")
            .body(body.map_or_else(axum::body::Body::empty, |b| axum::body::Body::from(b.to_string()))).unwrap();
        let app = app.clone();
        async move {
            let response = app.oneshot(request).await.unwrap();
            let status = response.status();
            let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.unwrap();
            (status, serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null))
        }
    };
    let hint = |turn: Option<&str>| presentation::chat_hint(&ws.store, &ws.store.db.read().unwrap(), "a", turn);
    let (_, unset) = send("GET", None).await;
    assert_eq!((unset["briefChat"].clone(), unset["briefChatText"].clone()), (json!(false), Value::Null));
    assert_eq!(hint(Some("t1")), None, "off unless the user turns it on");

    // Saved before R-134: off, the preference as it was.
    ws.store.db.write().unwrap().execute("INSERT INTO workspace_meta(key,value) VALUES('home.presentation',?1)",
        [json!({"style":"visual","note":"Charts first.","updatedAt":"2026-12-01T08:00:00Z"}).to_string()]).unwrap();
    let (_, old) = send("GET", None).await;
    assert_eq!((old["style"].clone(), old["note"].clone(), old["briefChat"].clone()), (json!("visual"), json!("Charts first."), json!(false)));
    let preference = old["agentText"].clone();

    let (status, on) = send("PUT", Some(json!({"style":"visual","note":"Charts first.","briefChat":true}))).await;
    assert_eq!((status.as_u16(), on["briefChat"].clone(), on["briefChatText"].clone()), (200, json!(true), json!(presentation::BRIEF_CHAT)));
    assert_eq!(on["agentText"], preference, "the preference's text is the same");
    assert_eq!(brief(&ws, "a")["you"]["homePreference"], preference, "and so is homePreference");
    let text = presentation::BRIEF_CHAT;
    assert!(text.contains("short receipt") && text.contains("Not for direct chat") && text.contains("cuts nothing")
        && text.chars().count() < 520, "{text}");

    // An older page sends no briefChat: what was saved stays, also with the default style and no note.
    let (_, kept) = send("PUT", Some(json!({"style":"default","note":""}))).await;
    assert_eq!((kept["style"].clone(), kept["agentText"].clone(), kept["briefChat"].clone()), (json!("default"), Value::Null, json!(true)));
    assert!(brief(&ws, "a")["you"].get("homePreference").is_none(), "no preference, though brief chat replies are on");
    assert!(!send("PUT", Some(json!({"briefChat":"yes"}))).await.0.is_success(), "a switch, nothing else");
    let file = rusqlite::Connection::open(dir.path().join("data").join("workspace.sqlite")).unwrap();
    assert_eq!(presentation::view(&file).unwrap(), kept, "kept in the database, as after a restart");
    drop(file);

    assert_eq!(hint(Some("t1")), Some(text));
    assert_eq!(hint(Some("t1")), None, "once in a Turn");
    assert_eq!(presentation::chat_hint(&ws.store, &ws.store.db.read().unwrap(), "b", Some("t1")), Some(text), "each Agent its own");
    assert_eq!(hint(Some("t2")), Some(text), "again in its next Turn");
    assert_eq!((hint(None), hint(None)), (Some(text), Some(text)), "no Turn known: every time");

    let (_, off) = send("PUT", Some(json!({"style":"default","note":"","briefChat":false}))).await;
    assert_eq!((off["briefChat"].clone(), off["updatedAt"].clone()), (json!(false), Value::Null));
    assert_eq!(hint(Some("t3")), None);
    let count: i64 = ws.store.db.read().unwrap()
        .query_row("SELECT COUNT(*) FROM workspace_meta WHERE key='home.presentation'", [], |r| r.get(0)).unwrap();
    assert_eq!(count, 0, "all off is no row at all");
}

/// A desk whose definition is a Task method record (T-17): no attachment,
/// read by the same resolver as the task's own view.
fn task_desk(cited: i64) -> Value {
    json!({"op":"put","key":"study","kind":"report","title":"Layout study (synthetic)",
        "body":{"root":"body","elements":{
            "body":{"type":"BriefBody","props":{},"children":["desk"]},
            "desk":{"type":"ResearchDesk","props":{"schema":"research/1",
                "claims":[{"id":"c1","title":"B is faster","statement":"About 4% on the small inputs.",
                    "status":"conditional","dependsOn":[{"id":"timing","version":1}]}],
                "plots":[],
                "sources":[{"id":"method","label":"Timing protocol","kind":"notes","task":{"taskId":"T-1","activitySeq":cited}}],
                "definitions":[{"id":"timing","title":"Timing","versions":[{"version":1,"text":"Ten fresh processes.","cite":{"source":"method"}}]}]}}}}})
}

#[tokio::test]
async fn a_research_desk_may_hold_its_method_as_a_task_record() {
    let (_dir, ws, project) = lab();
    let checker = Checker::Node(Arc::new(crate::results::Validator::from_env()));
    ws.store.collaboration_call(None, "task_create", json!({"requestId":"t","title":"Layout study (synthetic)"})).unwrap();
    let record = |key: &str, research: Value| ws.store.collaboration_call(Some("b"), "task_comment",
        json!({"requestId":key,"taskId":"T-1","body":"Synthetic","research":research})).unwrap()["activity"]["seq"].as_i64().unwrap();
    let m1 = record("m1", json!({"type":"method","id":"timing","title":"Timing protocol","text":"Ten fresh processes."}));
    let c1 = record("c1", json!({"type":"claim","id":"faster","title":"B is faster","text":"About 4% on small inputs.",
        "status":"conditional","method":{"activitySeq":m1}}));

    // The definition cites the record: accepted with no attachment at all.
    let accepted = update::update(&ws, &checker, "a", input("d1", 0, vec![task_desk(m1)])).await.unwrap();
    assert!(accepted.is_ok(), "{accepted:?}");
    let cache = attachments::dir(&ws.data_dir);
    let desk = research::desk(&ws.store, &cache, &project, "study", "desk", None).unwrap().ok().unwrap();
    let source = &desk["sources"]["method"];
    assert_eq!((source["available"].clone(), source["taskId"].clone(), source["activitySeq"].clone()), (json!(true), json!("T-1"), json!(m1)));
    assert_eq!((source["record"]["type"].clone(), source["producer"]["id"].clone(), source["version"].clone()), (json!("method"), json!("b"), json!(1)));
    assert!(source.get("path").is_none() && source.get("attachment").is_none(), "nothing of the Brief's files");

    // Only a method record holds a definition; another record keeps the version.
    let claim = update::update(&ws, &checker, "a", input("d2", 1, vec![task_desk(c1)])).await.unwrap().unwrap_err();
    assert_eq!(claim["problems"][0]["code"], "unsaved_definition", "{claim}");
    let m2 = record("m2", json!({"type":"method","id":"timing","title":"Timing protocol","text":"Twenty fresh processes.",
        "revises":{"activitySeq":m1,"reason":"Ten was too few for the noise seen."}}));
    let moved = update::update(&ws, &checker, "a", input("d3", 1, vec![task_desk(m2)])).await.unwrap().unwrap_err();
    assert_eq!(moved["problems"][0]["code"], "definition_changed", "a version keeps the record it cited: {moved}");

    // Removing the section removes nothing from the task.
    assert!(update::update(&ws, &checker, "a", input("d4", 1, vec![op("remove", "study")])).await.unwrap().is_ok());
    let kept = ws.store.collaboration_call(Some("a"), "task_research_get", json!({"taskId":"T-1","activitySeq":m1})).unwrap();
    assert_eq!((kept["research"]["text"].clone(), kept["latestActivitySeq"].clone()), (json!("Ten fresh processes."), json!(m2)));
}

/// A small synthetic ResearchDesk section (T-9) reading `results.json` and
/// citing `defs.md`, both files in `dir`; `definition` is version 1's text.
fn research_section(dir: &std::path::Path, definition: &str, stated: &str) -> Value {
    json!({"op":"put","key":"study","kind":"report","title":"Study (synthetic)",
        "attachments":[{"name":"results.json","path":dir.join("results.json")},{"name":"defs.md","path":dir.join("defs.md")}],
        "body":{"root":"body","elements":{
            "body":{"type":"BriefBody","props":{},"children":["desk"]},
            "desk":{"type":"ResearchDesk","props":{"schema":"research/1",
                "claims":[{"id":"c1","title":"Arm beats control","statement":"The arm is ahead by about one point.",
                    "status":"conditional","primary":"r1","plots":["p1"],"dependsOn":[{"id":"d","version":1}]}],
                "plots":[{"id":"p1","title":"Arm − control","digits":2,"rows":[{"id":"r1","label":"Arm",
                    "estimate":{"value":{"from":"results.json","pointer":"/m"},"low":{"from":"results.json","pointer":"/lo"},
                        "high":{"from":"results.json","pointer":"/hi"},"definition":{"id":"d","version":1},"cite":{"source":"res"}},
                    "parts":[{"id":"r1a","label":"Arm alone","estimate":{"value":{"from":"results.json","pointer":"/missing"}}},
                        {"id":"r1b","label":"Label","estimate":{"value":{"from":"results.json","pointer":"/label"}}}]}]}],
                "sources":[{"id":"res","label":"Results","kind":"data","snapshot":"results.json","sha256":stated},
                    {"id":"defs","label":"Definitions","kind":"notes","snapshot":"defs.md","sha256":"0".repeat(64)}],
                "definitions":[{"id":"d","title":"Outcome","versions":[{"version":1,"text":definition,"cite":{"source":"defs","lines":"1"}}]}],
                "plans":[{"id":"pl","title":"Re-read","question":"Does it hold for the older group?","state":"candidate",
                    "compute":"cpu","links":[{"kind":"task","id":"T-404"}]}]}}}}})
}

#[tokio::test]
async fn a_research_desk_reads_only_its_snapshots_and_keeps_each_definition_version() {
    use sha2::{Digest, Sha256};
    let (dir, ws, project) = lab();
    let checker = Checker::Node(Arc::new(crate::results::Validator::from_env()));
    let results = br#"{"m":1.25,"lo":0.5,"hi":2.0,"label":"x"}"#;
    std::fs::write(dir.path().join("results.json"), results).unwrap();
    std::fs::write(dir.path().join("defs.md"), "Outcome: symptom-free for 72 hours.\n").unwrap();
    let sha = format!("{:x}", Sha256::digest(results));
    let put = research_section(dir.path(), "Symptom-free for 72 hours.", &sha);
    let accepted = update::update(&ws, &checker, "a", input("r1", 0, vec![put.clone()])).await.unwrap();
    assert!(accepted.is_ok(), "{accepted:?}");

    // Each number as read from the snapshot, and what Core knows of each source.
    let cache = attachments::dir(&ws.data_dir);
    let read = |element: &str, version: Option<i64>| research::desk(&ws.store, &cache, &project, "study", element, version).unwrap();
    let desk = read("desk", None).ok().unwrap();
    assert_eq!(desk["values"]["r1.value"], json!({"status":"read","value":1.25,"from":"results.json"}));
    assert_eq!(desk["values"]["r1.high"]["value"], json!(2.0));
    assert_eq!(desk["values"]["r1a.value"]["status"], "missing");
    assert_eq!(desk["values"]["r1b.value"]["status"], "not_number");
    let source = &desk["sources"]["res"];
    assert_eq!((source["sha256"].as_str(), source["available"].clone(), source["stated"].clone()), (Some(sha.as_str()), json!(true), json!("same")));
    assert!(source["takenAt"].is_string(), "the snapshot's registration time");
    assert!(source.get("path").is_none(), "no host path is served");
    assert_eq!(desk["sources"]["defs"]["stated"], "different", "file identity only");
    // A plan's links are read live, like LiveRefs.
    assert_eq!(section(&brief(&ws, "a"), "study")["refs"]["task:T-404"]["found"], json!(false));

    // The file changes on disk: the desk still shows its snapshot.
    std::fs::write(dir.path().join("results.json"), br#"{"m":9.9}"#).unwrap();
    assert_eq!(read("desk", None).ok().unwrap()["values"]["r1.value"]["value"], json!(1.25));

    // A definition version keeps its content: a put or an edit changing it
    // is refused by Core, whatever the validator said.
    std::fs::write(dir.path().join("results.json"), results).unwrap();
    let changed = research_section(dir.path(), "Symptom-free for 48 hours.", &sha);
    let rejected = update::update(&ws, &checker, "a", input("r2", 1, vec![changed])).await.unwrap().unwrap_err();
    assert_eq!(rejected["problems"][0]["code"], "definition_changed", "{rejected}");
    assert_eq!(rejected["problems"][0]["path"], "changes[0].body.elements.desk.props.definitions.0.versions.0");
    assert_eq!(rejected["problems"][0]["guide"], "brief_guide research");
    let mut edited_desk = put["body"]["elements"]["desk"].clone();
    edited_desk["props"]["definitions"][0]["versions"][0]["text"] = json!("Symptom-free for 48 hours.");
    let rejected = update::update(&ws, &checker, "a", input("r3", 1, vec![edit("study", json!({"desk":edited_desk}))])).await.unwrap().unwrap_err();
    assert_eq!(rejected["problems"][0]["code"], "definition_changed", "{rejected}");
    assert_eq!(rejected["problems"][0]["path"], "changes[0].elements.desk.props.definitions.0.versions.0");
    // A new version is the way to change it; version 1 stays as it was.
    let mut added = put.clone();
    added["body"]["elements"]["desk"]["props"]["definitions"][0]["versions"].as_array_mut().unwrap()
        .push(json!({"version":2,"text":"Symptom-free for 96 hours.","cite":{"source":"defs","lines":"1"},"change":"Longer window."}));
    let accepted = update::update(&ws, &checker, "a", input("r4", 1, vec![added])).await.unwrap();
    assert!(accepted.is_ok(), "{accepted:?}");

    // A definition must cite a file Core keeps: one missing on disk is only a
    // reference, and only Core sees that.
    std::fs::remove_file(dir.path().join("defs.md")).unwrap();
    let rejected = update::update(&ws, &checker, "a", input("r5", 2, vec![put.clone()])).await.unwrap().unwrap_err();
    assert_eq!(rejected["problems"][0]["code"], "unsaved_definition", "{rejected}");
    assert_eq!(rejected["problems"][0]["path"], "changes[0].body.elements.desk.props.definitions.0.versions.0.cite");

    // Reads stay inside the section version, the element and the Project:
    // a version since replaced is not read, and never falls back to the live one.
    assert_eq!(read("desk", Some(2)).ok().unwrap()["version"], 2);
    assert_eq!(read("desk", Some(1)).err().unwrap().code, "section_not_found");
    assert_eq!(read("body", None).err().unwrap().code, "element_not_found");
    let other = research::desk(&ws.store, &cache, "other-project", "study", "desk", None).unwrap().err().unwrap();
    assert_eq!(other.code, "section_not_found");
}

/// YN-7 item 3: a desk reads a CSV cell by the text its row's key columns
/// hold, as written; no row, two rows or a column the file lacks is never a guess.
#[tokio::test]
async fn a_research_desk_reads_a_csv_cell_by_its_rows_text_and_never_guesses() {
    let (dir, ws, project) = lab();
    let checker = Checker::Node(Arc::new(crate::results::Validator::from_env()));
    std::fs::write(dir.path().join("results.csv"),
        "sport, d ,auc\nalpha,2,0.92\nalpha,2.0,0.50\nbeta,1,0.81\nbeta,1,0.83\ngamma,3,n/a\n\"  delta \",4, 0.7 \n").unwrap();
    let cell = |sport: &str, d: &str, column: &str| json!({"from":"results.csv","row":{"sport":sport,"d":d},"column":column});
    let part = |id: &str, value: Value| json!({"id":id,"label":id,"estimate":{"value":value}});
    let put = json!({"op":"put","key":"study","kind":"report","title":"Study (synthetic)",
        "attachments":[{"name":"results.csv","path":dir.path().join("results.csv")}],
        "body":{"root":"body","elements":{
            "body":{"type":"BriefBody","props":{},"children":["desk"]},
            "desk":{"type":"ResearchDesk","props":{"schema":"research/1",
                "claims":[{"id":"c1","title":"Alpha ranks well","statement":"About 0.9 at d 2.","status":"conditional","primary":"r1"}],
                "plots":[{"id":"p1","title":"AUC","digits":2,"rows":[
                    {"id":"r1","label":"alpha d2","estimate":{"value":cell("alpha","2","auc"),"low":cell("beta","1","auc"),"high":cell("gamma","3","auc")},
                     "parts":[part("a",cell("alpha","2","f1")),part("b",cell("omega","2","auc")),part("c",cell("delta","4","auc")),
                        part("e",json!({"from":"results.csv","row":{"league":"x"},"column":"auc"}))]}]}],
                "sources":[{"id":"res","label":"Results","kind":"data","snapshot":"results.csv"}]}}}}});
    let accepted = update::update(&ws, &checker, "a", input("c1", 0, vec![put])).await.unwrap();
    assert!(accepted.is_ok(), "{accepted:?}");

    let cache = attachments::dir(&ws.data_dir);
    let values = research::desk(&ws.store, &cache, &project, "study", "desk", None).unwrap().ok().unwrap()["values"].clone();
    let status = |at: &str| values[at]["status"].clone();
    // "2" matches the row holding "2", not the one holding "2.0".
    assert_eq!(values["r1.value"], json!({"status":"read","value":0.92,"from":"results.csv"}));
    assert_eq!((status("r1.low"), status("r1.high")), (json!("ambiguous"), json!("not_number")), "two rows match; n/a is no number");
    assert_eq!((status("a.value"), status("b.value"), status("e.value")), (json!("missing"), json!("missing"), json!("missing")),
        "a column, a row or a key column the file lacks");
    // The spaces around a cell or a header name are not its text.
    assert_eq!(values["c.value"]["value"], json!(0.7));
}
