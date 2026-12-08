//! R-87 (YN-273): who wrote a request card's progress and who reported its
//! result, when each deliverable was first named, and what its tasks said and
//! delivered on the way, for its conversation (updates.rs). Every name,
//! report and answer here is synthetic.
use super::*;

impl Lab {
    /// `agent` (None: the user) changes task `key` with `patch`.
    fn patch(&self, agent: Option<&str>, key: &str, id: &str, patch: Value) -> Value {
        let version = self.task(key)["version"].clone();
        self.ws.store.collaboration_call(agent, "task_update", json!({"requestId":id,"taskId":key,"expectedVersion":version,"patch":patch}))
            .unwrap()
    }

    /// `agent` submits a result on `key` with `extra` (deliverables, status), with its dispatch as given.
    fn deliver(&self, agent: &str, key: &str, id: &str, extra: Value) -> Value {
        let task = self.task(key);
        let mut input = json!({"requestId":id,"taskId":key,"expectedVersion":task["version"],"summary":"交付","status":"review"});
        if let Some(dispatch) = task["dispatch"]["id"].as_str() {
            input["dispatchId"] = json!(dispatch);
        }
        for (field, value) in extra.as_object().unwrap() {
            input[field] = value.clone();
        }
        self.ws.store.collaboration_call(Some(agent), "task_submit_result", input).unwrap()
    }

    /// R-n's conversation updates, as its page reads them.
    fn updates(&self, n: i64) -> Value {
        crate::project_requests::updates::updates(&self.ws.store.db.read().unwrap(), &self.project, n).unwrap()
    }
}

/// R-n routed to one card of the lead's: its task's key.
async fn routed(lab: &Lab, n: i64) -> String {
    let made = lab.route("desk", n, "请求卡的进展", "好。", vec![to_agent("请求卡进展", "lead", "实施")]).await.unwrap();
    made["routes"][0]["task"].as_str().unwrap().to_owned()
}

/// (agentId, name) of who a record names, or None for no one.
fn who(by: &Value) -> Option<(String, String)> {
    by["agentId"].as_str().map(|id| (id.to_owned(), by["name"].as_str().unwrap_or_default().to_owned()))
}

#[tokio::test]
async fn a_card_names_who_wrote_its_progress_and_who_reported_its_result_and_when_each_deliverable_was_first_named() {
    let lab = lab();
    let n = lab.say("回复和交付要分开显示", "m1").await;
    let key = routed(&lab, n).await;
    let fresh = lab.card_of(n);
    assert_eq!((fresh["task"]["progressBy"].clone(), fresh["result"].clone()), (Value::Null, Value::Null));

    lab.patch(Some("lead"), &key, "p1", json!({"progress":"先查数据来源。"}));
    let card = lab.card_of(n);
    assert_eq!(who(&card["task"]["progressBy"]), Some(("lead".into(), "Lead".into())), "{card}");
    // The user writes it next: the user, never the one who answers for the task.
    lab.patch(None, &key, "p2", json!({"progress":"我先改一句。"}));
    assert_eq!(lab.card_of(n)["task"]["progressBy"]["kind"], "user");

    lab.brief("lead", json!({"op":"put","key":"r87-report","kind":"report","title":"回复与交付","markdown":"分开显示。"})).await;
    let first = lab.deliver("lead", &key, "r1", json!({"deliverables":[{"kind":"report","key":"r87-report"},{"kind":"answer","text":"可以开始。"}]}));
    let first_at = first["task"]["result"]["reportedAt"].clone();
    let card = lab.card_of(n);
    assert_eq!(who(&card["result"]["reportedBy"]), Some(("lead".into(), "Lead".into())));
    assert_eq!(who(&card["deliverables"]["reportedBy"]), Some(("lead".into(), "Lead".into())));
    let since = |card: &Value| card["deliverables"]["items"].as_array().unwrap().iter().map(|item| item["since"].clone()).collect::<Vec<_>>();
    assert_eq!(since(&card), vec![first_at.clone(), first_at.clone()]);
    // A later result naming the same report version again and a new answer: the report since the first, the answer now.
    let second = lab.deliver("lead", &key, "r2",
        json!({"deliverables":[{"kind":"report","key":"r87-report"},{"kind":"answer","text":"暂不建议开始。"}]}));
    let second_at = second["task"]["result"]["reportedAt"].clone();
    assert_ne!(first_at, second_at);
    assert_eq!(since(&lab.card_of(n)), vec![first_at, second_at.clone()]);
    // A result that names none keeps the earlier list, said as that result's.
    let third = lab.deliver("lead", &key, "r3", json!({}));
    let card = lab.card_of(n);
    assert_eq!(card["result"]["id"], third["task"]["result"]["id"]);
    assert_eq!(card["deliverables"]["resultId"], second["task"]["result"]["id"]);
    assert_eq!(card["deliverables"]["reportedAt"], second_at);
    assert_eq!(who(&card["deliverables"]["reportedBy"]), Some(("lead".into(), "Lead".into())));
}

#[tokio::test]
async fn the_conversation_reads_each_progress_status_result_and_end_with_who_and_one_record_once() {
    let lab = lab();
    let n = lab.say("进展也要进对话", "m1").await;
    let key = routed(&lab, n).await;
    assert_eq!(lab.updates(n), json!({"items":[],"more":[]}), "a task just routed has said nothing");

    lab.patch(Some("lead"), &key, "p1", json!({"progress":"先查数据来源。"}));
    lab.patch(Some("lead"), &key, "p2", json!({"progress":""}));
    lab.write_card("lead", &key).await;
    lab.brief("lead", json!({"op":"put","key":key.to_lowercase(),"kind":"status","title":"进展","markdown":"**来源已查清**，开始写。",
        "status":{"asOf":crate::model::now(),"validFor":3600},"task":key})).await;
    lab.brief("lead", json!({"op":"put","key":"r87-report","kind":"report","title":"回复与交付","markdown":"分开显示。"})).await;
    lab.deliver("lead", &key, "r1", json!({"status":"done","deliverables":[{"kind":"report","key":"r87-report"}]}));
    lab.patch(None, &key, "reopen", json!({"status":"doing","progress":"复核第 1 版。"}));
    lab.deliver("lead", &key, "r2", json!({}));
    lab.patch(None, &key, "close", json!({"status":"cancelled","progress":"不做了。"}));

    let read = lab.updates(n);
    let items = read["items"].as_array().unwrap();
    let shape: Vec<Value> = items.iter().map(|item| match item["kind"].as_str().unwrap() {
        "progress" => json!(["progress", item["text"], item["status"]]),
        "status" => json!(["status", item["lead"], item["version"]]),
        "result" => json!(["result", item["status"], item["deliverables"].as_array().map(|d| d.len())]),
        _ => json!(["state", item["from"], item["to"]]),
    }).collect();
    assert_eq!(shape, vec![
        json!(["progress", "先查数据来源。", null]),
        json!(["status", "进行中。", 1]),
        json!(["status", "**来源已查清**，开始写。", 2]),
        json!(["result", "done", 1]),
        json!(["state", "doing", "done"]),
        json!(["progress", "复核第 1 版。", "doing"]),
        json!(["state", "done", "doing"]),
        json!(["result", "review", null]),
        json!(["progress", "不做了。", "cancelled"]),
        json!(["state", "review", "cancelled"]),
    ], "{read}");
    assert_eq!(read["more"], json!([]));
    // One record wrote both: the page knows them as one by its seq.
    assert_eq!(items[3]["seq"], items[4]["seq"]);
    assert_eq!(items[5]["seq"], items[6]["seq"]);
    assert_eq!(items[8]["seq"], items[9]["seq"]);
    assert!(items[1]["seq"].is_null(), "a status is no activity record");
    // Who: each as recorded.
    assert_eq!(who(&items[0]["by"]), Some(("lead".into(), "Lead".into())));
    assert_eq!(who(&items[2]["by"]), Some(("lead".into(), "Lead".into())));
    assert_eq!(who(&items[3]["by"]), Some(("lead".into(), "Lead".into())));
    assert_eq!(items[5]["by"]["kind"], "user");
    assert_eq!(items[3]["deliverables"][0]["key"], "r87-report");
    assert!(items[3]["deliverables"][0].get("repositoryId").is_none());
    assert_eq!(items.iter().filter(|item| item["task"] != json!(key)).count(), 0);

    // A status version an older Core wrote in place names no author of its own: no one, never its owner.
    lab.ws.store.db.write().unwrap().execute(
        "UPDATE project_brief_sections SET author_version=author_version-1 WHERE project_id=?1 AND key=?2 AND version=2",
        params![lab.project, key.to_lowercase()]).unwrap();
    let read = lab.updates(n);
    let live = read["items"].as_array().unwrap().iter().find(|item| item["kind"] == "status" && item["version"] == 2).unwrap();
    assert_eq!(live["by"], Value::Null, "{live}");

    // Through the page's route: the same, and a request the Project lacks is refused.
    let app = crate::project_requests::router().with_state(lab.ws.clone());
    let get = |n: i64| HttpRequest::builder().method("GET").uri(format!("/api/projects/{}/requests/{n}/updates", lab.project))
        .body(Body::empty()).unwrap();
    let answer = app.clone().oneshot(get(n)).await.unwrap();
    assert_eq!(answer.status(), StatusCode::OK);
    let body: Value = serde_json::from_slice(&axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap()).unwrap();
    assert_eq!(body["items"].as_array().unwrap().len(), 10);
    let missing = app.oneshot(get(99)).await.unwrap();
    assert_ne!(missing.status(), StatusCode::OK);
}

#[tokio::test]
async fn a_shared_task_is_read_under_its_first_request_and_each_kind_shows_its_newest_twenty() {
    let lab = lab();
    let n = lab.say("第一条", "m1").await;
    let key = routed(&lab, n).await;
    let card = lab.write_card("lead", &key).await;
    let other = lab.say("第二条，同一件事", "m2").await;
    lab.route("desk", other, "并入", "并入第一条。", vec![join(&key.to_lowercase(), "同一件事")]).await.unwrap();
    assert!(card > 0);
    for i in 1..=22 {
        lab.patch(Some("lead"), &key, &format!("p{i}"), json!({"progress":format!("第 {i} 步。")}));
    }
    let read = lab.updates(n);
    let progress: Vec<Value> = read["items"].as_array().unwrap().iter().filter(|item| item["kind"] == "progress").map(|item| item["text"].clone())
        .collect();
    assert_eq!(progress.len(), SHOWN_PER_KIND);
    assert_eq!((progress[0].clone(), progress[19].clone()), (json!("第 3 步。"), json!("第 22 步。")), "the newest twenty, oldest first");
    assert_eq!(read["more"], json!([{"task":key,"kind":"progress"}]));
    assert_eq!(lab.updates(other), json!({"items":[],"more":[]}), "said once, under the first request routed to it");
}

const SHOWN_PER_KIND: usize = crate::project_requests::updates::SHOWN;

impl Lab {
    /// R-n's only card, as its page reads it.
    fn card_of(&self, n: i64) -> Value {
        self.request(n)["cards"][0].clone()
    }
}
