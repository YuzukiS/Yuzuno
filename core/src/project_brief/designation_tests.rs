//! R-112 M9: a lead's proposal to designate one routing candidate for one dispatch
//! of a task, asked on Home. Only a lead proposes, for a task of its Project and a
//! candidate as the routing policy has it now, until a time at most 72 hours away,
//! its question naming the model and the mode. The user's approve through Home is
//! what the lead's dispatch reads; a decline, a version written after the reply, or
//! another lead's claim of the Ask approves nothing. Synthetic values only.
use super::*;

fn strong() -> Value {
    json!({"id": "c-strong", "enabled": true, "harness": "codex", "model": "gpt-synthetic", "credential": {"kind": "login"}, "conditions": []})
}

fn other() -> Value {
    json!({"id": "c-other", "enabled": true, "harness": "claude", "model": "opus", "credential": {"kind": "login"}, "conditions": []})
}

/// The routing policy with `candidates`, on or off: its version.
fn routing(ws: &Workspace, enabled: bool, candidates: Vec<Value>) -> i64 {
    let version = ws.store.routing_policy().unwrap().version;
    ws.store.save_routing_policy(version, json!({"enabled": enabled, "whenNone": "wait", "candidates": candidates})).unwrap().unwrap().version
}

fn hours(n: i64) -> String {
    (chrono::Utc::now() + chrono::Duration::hours(n)).to_rfc3339()
}

/// The put of the Ask `key` proposing c-strong (as `model` at `version`) as `mode` for `task` until `expires`.
fn proposal(key: &str, task: &str, model: &str, version: i64, mode: &str, expires: &str) -> Value {
    json!({"op": "put", "key": key, "kind": "ask", "title": "Designate a model?", "body": body("The parser's design needs a strong model."),
        "ask": {"question": format!("Give {task}'s executor {model}, {mode}? If it can't be given, nothing is dispatched."),
            "reply": {"options": [{"id": "approve", "label": "Approve this model"}, {"id": "decline", "label": "Keep automatic routing"}], "freeText": true},
            "designation": {"taskId": task, "candidateId": "c-strong", "harness": "codex", "model": model, "policyVersion": version,
                "mode": mode, "reason": "The parser's design needs a strong model.", "expiresAt": expires}}})
}

fn answer(ws: &Workspace, owner: &str, key: &str, choice: &str, id: &str) -> home::ReplyInput {
    home::ReplyInput { shown_version: None, about_version: None, key: Some(key.into()), agent_id: owner.into(), text: "ok".into(), client_message_id: id.into(),
        choice: Some(choice.into()), version: None, title: None, ask_version: Some(1), workspace_id: Some(ws.store.workspace_id().unwrap()), form: None,
        images: vec![], files: vec![], intent: home::ReplyIntent::Answer, note: None }
}

/// The lab's Agents run no harness: as one would, `agent` accepts the message under `id`, whose retry then finds it delivered.
fn accepted(ws: &Workspace, agent: &str, id: &str) {
    let wanted = id.to_owned();
    ws.store.update_receipt_picking(agent, "test/accepted", &json!({}), id, move |meta| {
        for receipt in meta.message_receipts.iter_mut().filter(|r| r.input.client_message_id == wanted) {
            receipt.status = "accepted".into();
            receipt.error = None;
        }
    }, |_| ()).unwrap();
}

/// The user's reply through Home to `owner`'s Ask, delivered.
async fn reply(ws: &Arc<Workspace>, project: &str, owner: &str, key: &str, choice: &str, id: &str) {
    let _ = home::reply(ws, project.to_owned(), answer(ws, owner, key, choice, id)).await.unwrap();
    accepted(ws, owner, id);
    home::reply(ws, project.to_owned(), answer(ws, owner, key, choice, id)).await.unwrap();
    assert_eq!(section(&brief(ws, "a"), key)["ask"]["state"], "replied");
}

/// The lead's dispatch of `task` with the designation its Ask `key` proposed: the refusal's code.
async fn dispatch(ws: &Arc<Workspace>, request: &str, task: &str, key: &str, mode: &str) -> String {
    let version = ws.collaboration_call(None, "task_get", json!({"taskId": task, "view": "current"})).await.unwrap()["current"]["version"].clone();
    let input = json!({"requestId": request, "taskId": task, "expectedVersion": version,
        "executor": {"templateId": "writer", "designation": {"candidateId": "c-strong", "mode": mode, "askKey": key}}});
    let refused = ws.collaboration_call(Some("a"), "task_dispatch", input).await.unwrap_err();
    format!("{refused:#}").split(':').next().unwrap_or_default().to_owned()
}

#[tokio::test]
async fn a_leads_designation_is_checked_as_it_is_asked_and_approved_only_by_the_users_approve() {
    let (_dir, ws, project) = lab();
    set_leads(&ws, &project, &["a"]);
    ws.store.db.write().unwrap().execute("INSERT INTO workspace_meta(key,value) VALUES('executors.templates',?1)",
        [json!({"version": 1, "templates": [{"id": "writer", "label": "Writer"}]}).to_string()]).unwrap();
    let task = ws.collaboration_call(None, "task_create", json!({"requestId": "t1", "title": "Write the parser", "projectId": project}))
        .await.unwrap()["task"]["id"].as_str().unwrap().to_owned();
    let off = routing(&ws, false, vec![strong(), other()]);

    // Only a lead proposes; what it proposes holds now: routing on, a task of the Project, the candidate as the policy has it.
    let not_lead = reject(&ws, "b", input("p1", version(&ws, &project), vec![proposal("yn-1/model", &task, "gpt-synthetic", off, "required", &hours(1))])).await;
    assert_eq!(codes(&not_lead), ["designation_not_lead"]);
    let refused = reject(&ws, "a", input("p2", version(&ws, &project), vec![proposal("yn-1/model", &task, "gpt-synthetic", off, "required", &hours(1))])).await;
    assert_eq!(codes(&refused), ["designation_routing_off"]);
    let on = routing(&ws, true, vec![strong(), other()]);
    let cases = [
        (proposal("yn-1/model", "YN-99", "gpt-synthetic", on, "required", &hours(1)), "designation_task_unknown", "changes[0].ask.designation.taskId"),
        (proposal("yn-1/model", &task, "gpt-synthetic", off, "required", &hours(1)), "designation_policy_changed", "changes[0].ask.designation.policyVersion"),
        (proposal("yn-1/model", &task, "gpt-other", on, "required", &hours(1)), "designation_candidate_changed", "changes[0].ask.designation.model"),
        (proposal("yn-1/model", &task, "gpt-synthetic", on, "required", &hours(-1)), "designation_expiry", "changes[0].ask.designation.expiresAt"),
        (proposal("yn-1/model", &task, "gpt-synthetic", on, "required", &hours(73)), "designation_expiry", "changes[0].ask.designation.expiresAt"),
    ];
    for (n, (change, code, path)) in cases.into_iter().enumerate() {
        let refused = reject(&ws, "a", input(&format!("c{n}"), version(&ws, &project), vec![change])).await;
        assert_eq!((codes(&refused), refused["problems"][0]["path"].clone()), (vec![code.to_owned()], json!(path)), "{refused}");
    }
    let mut unknown = proposal("yn-1/model", &task, "gpt-synthetic", on, "required", &hours(1));
    unknown["ask"]["designation"]["candidateId"] = json!("c-gone");
    assert_eq!(codes(&reject(&ws, "a", input("c5", version(&ws, &project), vec![unknown])).await), ["designation_candidate_unknown"]);
    // The user approves what the question says: the model and the mode.
    let mut unsaid = proposal("yn-1/model", &task, "gpt-synthetic", on, "required", &hours(1));
    unsaid["ask"]["question"] = json!(format!("Give {task}'s executor gpt-synthetic?"));
    let refused = reject(&ws, "a", input("c6", version(&ws, &project), vec![unsaid])).await;
    assert_eq!((codes(&refused), refused["problems"][0]["path"].clone()), (vec!["designation_question".to_owned()], json!("changes[0].ask.question")));

    // As asked, Home shows what it proposes.
    accept(&ws, "a", input("p3", version(&ws, &project), vec![proposal("yn-1/model", &task, "gpt-synthetic", on, "required", &hours(1))])).await;
    assert_eq!(section(&brief(&ws, "a"), "yn-1/model")["ask"]["designation"]["model"], "gpt-synthetic");
    let panel = &home::build(&ws.store).unwrap()["projects"][0];
    let on_home = panel["brief"]["sections"].as_array().unwrap().iter().find(|s| s["key"] == "yn-1/model").unwrap();
    assert_eq!((on_home["ask"]["designation"]["candidateId"].clone(), on_home["ask"]["designation"]["mode"].clone()),
        (json!("c-strong"), json!("required")), "{on_home}");
    assert_eq!(dispatch(&ws, "d1", &task, "yn-1/model", "required").await, "designation_not_approved", "not answered yet");

    // The user's approve through Home is what the dispatch reads: it gets past every check of the designation (and is
    // then refused for the lab's Project having no folder, which rolls it back, using nothing).
    reply(&ws, &project, "a", "yn-1/model", "approve", "r1").await;
    assert_eq!(dispatch(&ws, "d2", &task, "yn-1/model", "required").await, "no_folder");
    let uses: i64 = ws.store.db.read().unwrap().query_row("SELECT COUNT(*) FROM routing_designation_uses", [], |r| r.get(0)).unwrap();
    assert_eq!(uses, 0);
    // An edit after the reply keeps it, but that version was never approved.
    accept(&ws, "a", input("p4", version(&ws, &project), vec![json!({"op": "edit", "key": "yn-1/model",
        "elements": {"note": {"type": "Markdown", "props": {"text": "Now it is for a cheaper model."}}}})])).await;
    assert_eq!(section(&brief(&ws, "a"), "yn-1/model")["ask"]["state"], "replied");
    assert_eq!(dispatch(&ws, "d3", &task, "yn-1/model", "required").await, "designation_ask_changed");

    // A decline approves nothing.
    accept(&ws, "a", input("p5", version(&ws, &project), vec![proposal("yn-1/model-2", &task, "gpt-synthetic", on, "preferred", &hours(1))])).await;
    reply(&ws, &project, "a", "yn-1/model-2", "decline", "r2").await;
    assert_eq!(dispatch(&ws, "d4", &task, "yn-1/model-2", "preferred").await, "designation_declined");

    // Approved for lead c, then claimed by lead a once c is gone: it approves nothing of a's.
    set_leads(&ws, &project, &["a", "c"]);
    accept(&ws, "c", input("p6", version(&ws, &project), vec![proposal("yn-1/model-3", &task, "gpt-synthetic", on, "required", &hours(1))])).await;
    reply(&ws, &project, "c", "yn-1/model-3", "approve", "r3").await;
    close(&ws, "c", true);
    accept(&ws, "a", input("p7", version(&ws, &project), vec![op("claim", "yn-1/model-3")])).await;
    assert_eq!(section(&brief(&ws, "a"), "yn-1/model-3")["ask"]["state"], "replied");
    assert_eq!(dispatch(&ws, "d5", &task, "yn-1/model-3", "required").await, "designation_ask_changed");
}
