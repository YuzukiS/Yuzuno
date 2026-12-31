//! R-134: brief chat replies for requests, which the user turns on in
//! Settings → Home. While they are on, the Agent handling a request reads a
//! short reminder (`chatHint`) in the answer of the call that replies to it
//! or delivers for it: the front desk's project_route (a direct answer
//! included), and a request's task's result or the update that ends it. It
//! reads it once in each of its Turns. Off, as it stays unless the user
//! turns it on, no answer changes. Every name and text here is synthetic.
use super::*;

/// What Settings → Home saved: brief chat replies `on`, beside a
/// presentation preference the user had already chosen.
fn brief_chat(lab: &Lab, on: bool) {
    lab.ws.store.db.write().unwrap().execute(
        "INSERT INTO workspace_meta(key,value) VALUES('home.presentation',?1)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [json!({"style":"visual","note":"图表在前。","briefChat":on,"updatedAt":"2026-12-30T08:00:00Z"}).to_string()],
    ).unwrap();
}

/// `agent` ends its Turn and starts `turn`, as the next words to it do.
fn next_turn(lab: &Lab, agent: &str, turn: &str) {
    lab.ws.store.update(agent, "test/next-turn", &json!({}), |d| {
        for open in d.turns.iter_mut() {
            open["status"] = json!("completed");
        }
        d.turns.push(json!({"id":turn,"status":"inProgress","items":[]}));
    }).unwrap();
}

impl Lab {
    /// `agent`'s call of task tool `operation` on `key` with `fields`, the
    /// task's version and its active dispatch added: the answer as the MCP
    /// tool gives it.
    fn on_task(&self, agent: &str, operation: &str, key: &str, id: &str, fields: Value) -> Value {
        let task = self.task(key);
        let mut input = json!({"requestId":id,"taskId":key,"expectedVersion":task["version"]});
        if let Some(dispatch) = task["dispatch"]["id"].as_str().filter(|_| operation == "task_submit_result" && task["dispatch"]["active"] == true) {
            input["dispatchId"] = json!(dispatch);
        }
        for (field, value) in fields.as_object().unwrap() {
            input[field] = value.clone();
        }
        let answer = self.ws.store.collaboration_call(Some(agent), operation, input).unwrap();
        crate::mcp_views::answer(operation, answer, None)
    }
}

/// The reminder an answer carries, if any.
fn hint(answer: &Value) -> Option<&str> {
    answer.get("chatHint").and_then(Value::as_str)
}

// Off, as a Workspace is until the user turns it on (also one saved before
// R-134, without the field): routing, answering and delivering read exactly
// what they read before.
#[tokio::test]
async fn off_no_answer_carries_the_reminder() {
    let lab = lab();
    lab.ws.store.db.write().unwrap().execute(
        "INSERT INTO workspace_meta(key,value) VALUES('home.presentation',?1)",
        [json!({"style":"visual","note":"图表在前。","updatedAt":"2026-12-01T08:00:00Z"}).to_string()],
    ).unwrap();
    let n = lab.say("导出为什么慢？", "m1").await;
    lab.words_reached();
    let routed = lab.route("desk", n, "导出变慢", "交给 Member 查。", vec![to_agent("查导出", "member", "排查")]).await.unwrap();
    assert_eq!(hint(&routed), None, "{routed}");
    let key = routed["routes"][0]["task"].as_str().unwrap().to_owned();
    let result = lab.on_task("member", "task_submit_result", &key, "r1", json!({"summary":"模板重复读取。","status":"review"}));
    assert!(result.get("requests").is_some() && hint(&result).is_none(), "{result}");
    let m = lab.say("导出默认放在哪？", "m2").await;
    lab.words_reached();
    let answered = lab.route("desk", m, "导出位置", "在下载文件夹。", vec![answer("直接答")]).await.unwrap();
    assert_eq!(hint(&answered), None, "{answered}");
}

// On: the front desk reads it with its first project_route of a Turn,
// whether it routes or answers directly, and not again in that Turn; the
// request's task reads it with its result, or with the update that ends
// it, once in its own Turn. A write that delivers nothing (progress), a
// task no request went to, a user's write and the settings off again read
// nothing. The reminder never reaches the request: the user's words and
// the note are as written.
#[tokio::test]
async fn on_the_desk_and_a_request_s_task_read_it_once_a_turn() {
    let lab = lab();
    brief_chat(&lab, true);
    let reminder = crate::project_brief::BRIEF_CHAT;
    let n = lab.say("导出为什么慢？", "m1").await;
    lab.words_reached();
    let routed = lab.route("desk", n, "导出变慢", "交给 Member 查。", vec![to_agent("查导出", "member", "排查")]).await.unwrap();
    assert_eq!(hint(&routed), Some(reminder), "{routed}");
    let key = routed["routes"][0]["task"].as_str().unwrap().to_owned();
    let m = lab.say("导出默认放在哪？", "m2").await;
    lab.words_reached();
    let answered = lab.route("desk", m, "导出位置", "在下载文件夹。", vec![answer("直接答")]).await.unwrap();
    assert_eq!(hint(&answered), None, "once a Turn: {answered}");
    next_turn(&lab, "desk", "t2");
    let k = lab.say("导出能改成 CSV 吗？", "m3").await;
    lab.words_reached();
    let direct = lab.route("desk", k, "导出格式", "可以，在设置里选 CSV。", vec![answer("直接答")]).await.unwrap();
    assert_eq!(hint(&direct), Some(reminder), "a direct answer in a new Turn: {direct}");

    let progress = lab.on_task("member", "task_update", &key, "p1", json!({"patch":{"progress":"正在比对模板读取。"}}));
    assert!(progress.get("requests").is_some() && hint(&progress).is_none(), "progress delivers nothing: {progress}");
    let result = lab.on_task("member", "task_submit_result", &key, "r1", json!({"summary":"模板重复读取。","status":"review"}));
    assert_eq!(hint(&result), Some(reminder), "{result}");
    next_turn(&lab, "member", "t2");
    let done = lab.on_task("member", "task_update", &key, "d1", json!({"patch":{"status":"done"}}));
    assert_eq!(hint(&done), Some(reminder), "the update that ends it, in a new Turn: {done}");
    next_turn(&lab, "member", "t3");
    let again = lab.on_task("member", "task_update", &key, "d2", json!({"patch":{"status":"done"}}));
    assert_eq!(hint(&again), None, "done again ends nothing: {again}");

    let own = lab.ws.store.collaboration_call(Some("lead"), "task_create",
        json!({"requestId":"c1","title":"整理日志","projectId":lab.project})).unwrap()["task"]["id"].as_str().unwrap().to_owned();
    let unrouted = lab.on_task("lead", "task_submit_result", &own, "r2", json!({"summary":"整理完。","status":"review"}));
    assert!(unrouted.get("requests").is_none() && hint(&unrouted).is_none(), "no request went to it: {unrouted}");

    let shown = lab.request(n).to_string();
    assert!(!shown.contains("brief chat") && shown.contains("导出为什么慢？") && shown.contains("交给 Member 查。"), "{shown}");

    brief_chat(&lab, false);
    next_turn(&lab, "desk", "t3");
    let j = lab.say("导出能定时吗？", "m4").await;
    lab.words_reached();
    let off = lab.route("desk", j, "定时导出", "暂时不能。", vec![answer("直接答")]).await.unwrap();
    assert_eq!(hint(&off), None, "turned off again: {off}");
}
