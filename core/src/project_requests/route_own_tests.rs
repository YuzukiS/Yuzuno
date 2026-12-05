//! YN-248 ④: the one who answers for a task reads the requests routed to
//! its card (task_get's current view) and the cards it writes (brief_get's
//! you.cards), each [] when there is none. What it may write is unchanged
//! (project_brief card_tests).
use super::*;

fn current(lab: &Lab, agent: &str, key: &str) -> Value {
    lab.ws.store.collaboration_call(Some(agent), "task_get", json!({"taskId":key,"view":"current"})).unwrap()["current"].clone()
}

async fn cards(lab: &Lab, agent: &str) -> Value {
    lab.ws.collaboration_call(Some(agent), "brief_get", json!({"keys":[]})).await.unwrap()["you"]["cards"].clone()
}

// A card route dispatches an executor: it reads the request and the card to
// put; once a second request joins, both, each once by number, its card
// written. A task no route reached reads no request; a member that answers
// for no task, no card.
#[tokio::test]
async fn an_executor_reads_the_requests_routed_to_it_and_its_card() {
    let lab = lab();
    let first = lab.say("把设置页重新排版", "m1").await;
    let made = lab.route("desk", first, "设置页排版", "好，交给设计。", vec![design("设置页排版", "先出两版布局")]).await.unwrap();
    let key = made["routes"][0]["task"].as_str().unwrap().to_owned();
    let executor = made["routes"][0]["to"]["agentId"].as_str().unwrap().to_owned();
    let card = key.to_lowercase();
    assert_eq!(current(&lab, &executor, &key)["requests"], json!([{"n":first,"title":"设置页排版"}]));
    assert_eq!(cards(&lab, &executor).await, json!([{"key":card,"task":key,"written":false}]));

    // Its first Turn begun, it writes its card.
    running(&lab.ws, &executor);
    lab.write_card(&executor, &key).await;
    let second = lab.say("文案也改口语", "m2").await;
    lab.route("desk", second, "文案口语", "并进排版。", vec![join(&card, "同一页")]).await.unwrap();
    let again = lab.say("再确认一次排版", "m3").await;
    lab.route("desk", again, "排版确认", "同一件事。", vec![join(&card, "同一页")]).await.unwrap();
    assert_eq!(current(&lab, &executor, &key)["requests"],
        json!([{"n":first,"title":"设置页排版"},{"n":second,"title":"文案口语"},{"n":again,"title":"排版确认"}]));
    assert_eq!(cards(&lab, &executor).await, json!([{"key":card,"task":key,"written":true}]));

    let own = lab.ws.store.collaboration_call(Some("lead"), "task_create",
        json!({"requestId":"own","title":"整理文档","projectId":lab.project,"status":"doing"})).unwrap();
    assert_eq!(current(&lab, "lead", own["task"]["id"].as_str().unwrap())["requests"], json!([]));
    assert_eq!(cards(&lab, "member").await, json!([]));
}
