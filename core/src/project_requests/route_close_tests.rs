//! R-124: a request closes on its own when what came needs nothing of the
//! user's: an answer to a question, or the one template preference the user
//! asked for in that request, which Core recorded and reads back. It is done,
//! never confirmed in the user's name; Needs you, a push read, the page,
//! Confirm done and a task write's receipt all say so; a follow-up reopens it.
//! Everything else waits for the user as before, a setting that isn't one
//! included, its result kept. Every name, text and template here is
//! synthetic: no real setting is read or changed.
use super::*;

impl Lab {
    /// `agent`'s next Turn, started by its message `client` (a request's, a follow-up's or a hand-off's), as Core binds a
    /// receipt to the Turn that took it; the Turn before it ended.
    fn begin_turn(&self, agent: &str, client: &str, turn: &str) {
        self.ws.store.update(agent, "test/turn", &json!({}), |d| {
            for old in d.turns.iter_mut().filter(|t| t["status"] == "inProgress") {
                old["status"] = json!("completed");
            }
            d.turns.push(json!({"id":turn,"status":"inProgress","items":[]}));
        }).unwrap();
        let bound = self.ws.store.db.write().unwrap()
            .execute("UPDATE agent_receipts SET turn_id=?3 WHERE agent_id=?1 AND client_id=?2", params![agent, client, turn]).unwrap();
        assert_eq!(bound, 1, "{agent} has a receipt for {client}");
    }

    /// The request numbers in Home's Needs you, checked against a push read (web_push).
    async fn requests_in_needs(&self) -> Vec<i64> {
        let app = crate::project_brief::router().with_state(self.ws.clone());
        let answer = app.oneshot(HttpRequest::builder().uri("/api/home/needs").body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(answer.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap();
        let needs: Value = serde_json::from_slice(&bytes).unwrap();
        let listed: Vec<i64> = needs["needsYou"].as_array().unwrap().iter().filter(|item| item["kind"] == "request")
            .map(|item| item["n"].as_i64().unwrap()).collect();
        let pushed: Vec<i64> = crate::web_push::requests_read(&self.ws.store).into_iter().map(|(_, n)| n).collect();
        assert_eq!(pushed, listed, "a push read finds what Needs you lists");
        listed
    }

    /// The front desk answers follow-ups `to` of R-n.
    async fn answer_follow_ups(&self, n: i64, note: &str, to: Value, answer_only: bool) -> Value {
        let mut input = json!({"request":format!("R-{n}"),"note":note,"replyTo":to});
        if answer_only {
            input["answerOnly"] = json!(true);
        }
        self.ws.collaboration_call(Some("desk"), TOOL, input).await.unwrap()
    }

    /// The user's follow-up to R-n, under client ID `client`.
    async fn follow_with(&self, n: i64, text: &str, client: &str) {
        follow_up(&self.ws, &self.project, n, self.words(text, client)).await.unwrap();
    }

    /// `agent` saves the executor templates as a lead, putting `templates`: the list version it made.
    async fn put_templates(&self, agent: &str, request: &str, templates: Vec<Value>) -> Result<i64> {
        let version = self.ws.store.executor_templates()?.version;
        let changes: Vec<Value> = templates.into_iter().map(|template| json!({"op":"put","template":template})).collect();
        let answer = self.ws.collaboration_call(Some(agent), "executor_templates_change", json!({"requestId":request,
            "expectedVersion":version,"changes":changes,"reason":"用户在请求里要的默认"})).await?;
        Ok(answer["version"].as_i64().unwrap_or_else(|| panic!("no version in {answer}")))
    }

    /// Template `id` as saved now, as executor_templates_list with full gives it back.
    fn template(&self, id: &str) -> Value {
        let saved = self.ws.store.executor_templates().unwrap();
        serde_json::to_value(saved.templates.iter().find(|t| t.id == id).unwrap_or_else(|| panic!("no template {id}"))).unwrap()
    }

    /// Template `id` with `fields` set (null leaves one unset).
    fn with_fields(&self, id: &str, fields: Value) -> Value {
        let mut template = self.template(id);
        for (field, value) in fields.as_object().unwrap() {
            if value.is_null() {
                template.as_object_mut().unwrap().remove(field);
            } else {
                template[field] = value.clone();
            }
        }
        template
    }

    /// `agent` changes `fields` of template `id`, sent whole as a lead does: the list version it made.
    async fn change_template(&self, agent: &str, request: &str, id: &str, fields: Value) -> i64 {
        self.put_templates(agent, request, vec![self.with_fields(id, fields)]).await.unwrap()
    }

    /// `agent` writes the Project's handover as a lead: the version it made.
    async fn put_handover(&self, agent: &str, request: &str, markdown: &str) -> i64 {
        let version = crate::handover_tools::current_version(&self.ws.store.db.read().unwrap(), &self.project).unwrap();
        let answer = self.ws.collaboration_call(Some(agent), "handover_update", json!({"requestId":request,"expectedVersion":version,
            "markdown":markdown})).await.unwrap();
        answer["version"].as_i64().unwrap()
    }

    /// The user asks `text` under client ID `client`, and the front desk takes it on a card of its own in the Turn those
    /// words started (`desk-{client}`): its number and the card's task.
    async fn card_for(&self, text: &str, client: &str) -> (i64, String) {
        let n = self.say(text, client).await;
        self.words_reached();
        self.begin_turn("desk", client, &format!("desk-{client}"));
        let routed = self.route("desk", n, "一项默认", "我来设置。", vec![to_agent("一项默认", "desk", "一步设置")]).await.unwrap();
        (n, routed["routes"][0]["task"].as_str().unwrap().to_owned())
    }

    /// `agent`'s result on `key` with `extra`, as sent (its dispatch's ID, if one is active).
    fn result_input(&self, key: &str, id: &str, extra: Value) -> Value {
        let task = self.task(key);
        let mut input = json!({"requestId":id,"taskId":key,"expectedVersion":task["version"],"summary":"已设置"});
        if let Some(dispatch) = task["dispatch"]["id"].as_str().filter(|_| task["dispatch"]["active"] == true) {
            input["dispatchId"] = json!(dispatch);
        }
        for (field, value) in extra.as_object().unwrap() {
            input[field] = value.clone();
        }
        input
    }

    /// `agent`'s result on `key` with `extra`: Core's whole answer, or why it refused.
    fn deliver_with(&self, agent: &str, key: &str, id: &str, extra: Value) -> Result<Value> {
        self.ws.store.collaboration_call(Some(agent), "task_submit_result", self.result_input(key, id, extra))
    }

    /// `agent`'s result on `key` naming templates `version` as its setting, done with one answer: Core's answer.
    fn deliver_setting(&self, agent: &str, key: &str, id: &str, version: i64) -> Value {
        self.deliver_with(agent, key, id, json!({"status":"done","deliverables":setting_answer(),"setting":setting(version)})).unwrap()
    }

    /// `actor` (None: the user, from the task's page) sets `key` to `status`.
    fn status_by(&self, actor: Option<&str>, key: &str, status: &str) {
        let version = self.task(key)["version"].clone();
        self.ws.store.collaboration_call(actor, "task_update", json!({"requestId":format!("{status} {key} {version}"),"taskId":key,
            "expectedVersion":version,"patch":{"status":status}})).unwrap();
    }

    /// The user's page confirms R-n with `body`: Core's status and answer.
    async fn confirm_as_page(&self, n: i64, body: Value) -> (StatusCode, Value) {
        let app = crate::project_requests::router().with_state(self.ws.clone());
        let request = HttpRequest::builder().method("POST").uri(format!("/api/projects/{}/requests/{n}/confirm", self.project))
            .header("content-type", "application/json").body(Body::from(body.to_string())).unwrap();
        let answer = app.oneshot(request).await.unwrap();
        let status = answer.status();
        let bytes = axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    /// What `answer` (a task write's) says of R-n.
    fn entry_of(answer: &Value, n: i64) -> Value {
        answer["requests"].as_array().unwrap().iter().find(|r| r["n"] == n).cloned().unwrap_or_else(|| panic!("no R-{n} in {answer}"))
    }

    /// When this Core first closed requests on its own, set to `at`.
    fn auto_close_from(&self, at: &str) {
        self.ws.store.db.write().unwrap().execute("UPDATE workspace_meta SET value=?1 WHERE key=?2", params![at, crate::project_requests::closing::AUTO_FROM])
            .unwrap();
    }
}

/// The one answer a setting's result gives the user, its scope said.
fn setting_answer() -> Value {
    json!([{"kind":"answer","text":"已设置。design 模板以后新派发的执行者用 fast 档模型，已有执行者不变。"}])
}

fn setting(version: i64) -> Value {
    json!({"kind":"executorTemplate","version":version})
}

/// Why a result's setting was not taken, as its receipt says; panics if it was.
fn not_taken(answer: &Value) -> String {
    assert_eq!(answer["setting"]["taken"], json!(false), "{answer}");
    answer["setting"]["reason"].as_str().unwrap().to_owned()
}

impl Lab {
    /// An example of R-n as it stands now, with the requests Needs you lists.
    async fn round_example(&self, what: &str, n: i64) {
        example(what, &json!({"request":view_of(&self.request(n)),"needsYou":self.requests_in_needs().await}));
    }
}

/// What the web reads of a request (R-113), as an example says it.
fn view_of(shown: &Value) -> Value {
    json!({"n":shown["n"],"state":shown["state"],"confirmedAt":shown["confirmedAt"],"deliveredAt":shown["deliveredAt"],
        "reopenedBy":shown["reopenedBy"],"autoClosed":shown["autoClosed"]})
}

/// One line of the examples the web's batch tests against (synthetic data alone).
fn example(what: &str, value: &Value) {
    eprintln!("R-124 example | {what} | {value}");
}

fn error_text(result: Result<Value>) -> String {
    result.err().map_or_else(|| "accepted".to_owned(), |e| format!("{e:#}"))
}

// A question answered with no card closes on its own: done, autoClosed says
// how, confirmedAt stays null, and nothing is asked of the user. A follow-up
// reopens it for the front desk; answered as a question alone it closes
// again. A reply not so declared is the user's to accept, and a later
// question's answer does not close it over that; once the user confirms,
// the next question's answer closes it again.
#[tokio::test]
async fn a_question_answered_closes_on_its_own_and_a_reply_that_is_not_one_waits_for_the_user() {
    let lab = lab();
    let n = lab.say("导出在哪里？", "m1").await;
    lab.words_reached();
    let routed = lab.route("desk", n, "导出位置", "在设置 → 导出。", vec![answer("一句话能答")]).await.unwrap();
    assert_eq!((routed["acceptance"]["closed"].clone(), routed["acceptance"]["autoClosed"]["kind"].clone()), (json!(true), json!("answer")),
        "the front desk is told: {routed}");
    assert!(routed["acceptance"]["text"].as_str().unwrap().contains("closed on its own"), "{routed}");
    let shown = lab.request(n);
    example("an answer closes its request: project_route's acceptance", &routed["acceptance"]);
    example("an answer closes its request: the request", &view_of(&shown));
    assert_eq!((shown["state"].clone(), shown["confirmedAt"].clone(), shown["autoClosed"]["kind"].clone()),
        (json!("done"), Value::Null, json!("answer")), "{shown}");
    assert_eq!(shown["autoClosed"]["at"], shown["deliveredAt"]);
    assert_eq!(lab.requests_in_needs().await, Vec::<i64>::new(), "nothing for the user");
    let (status, confirmed) = lab.confirm_as_page(n, json!({"workspaceId":lab.workspace})).await;
    assert_eq!((status, confirmed["request"]["state"].clone(), confirmed["request"]["confirmedAt"].clone()),
        (StatusCode::OK, json!("done"), Value::Null), "a stale Confirm done writes nothing: {confirmed}");

    // A question as a follow-up: reopened for the front desk, then closed again by its answer as a question alone.
    lab.follow_with(n, "CSV 还是 Excel？", "f1").await;
    lab.round_example("no card, a question followed up", n).await;
    assert_ne!(lab.request(n)["state"], json!("done"));
    assert_eq!(lab.requests_in_needs().await, Vec::<i64>::new(), "it waits for the front desk, not the user");
    lab.answer_follow_ups(n, "两种都有。", json!([1]), true).await;
    lab.round_example("no card, the follow-up answered as a question alone", n).await;
    assert_eq!((lab.request(n)["state"].clone(), lab.request(n)["autoClosed"]["kind"].clone()), (json!("done"), json!("answer")));

    // A follow-up asking for a change, replied to without answerOnly: the user's to accept.
    lab.follow_with(n, "把默认改成 Excel", "f2").await;
    lab.answer_follow_ups(n, "已改。", json!([2]), false).await;
    lab.round_example("no card, a follow-up replied to without answerOnly", n).await;
    let shown = lab.request(n);
    assert_eq!((shown["state"].clone(), shown["autoClosed"].clone()), (json!("answered"), Value::Null), "{shown}");
    assert_eq!(lab.requests_in_needs().await, vec![n]);

    // A question after it, answered as one, does not close over that reply.
    lab.follow_with(n, "改在哪一页？", "f3").await;
    lab.answer_follow_ups(n, "导出页。", json!([3]), true).await;
    lab.round_example("no card, a later question answered as one over that reply", n).await;
    assert_eq!((lab.request(n)["state"].clone(), lab.requests_in_needs().await), (json!("answered"), vec![n]),
        "a round the user has to accept is not erased by answerOnly");

    // Confirmed by the user, then a question answered as one: closed on its own again, the confirmation kept as theirs.
    let (status, confirmed) = lab.confirm_as_page(n, json!({"workspaceId":lab.workspace})).await;
    assert_eq!(status, StatusCode::OK, "{confirmed}");
    let confirmed_at = lab.request(n)["confirmedAt"].clone();
    lab.round_example("no card, confirmed by the user", n).await;
    assert!(confirmed_at.is_string());
    lab.follow_with(n, "文件名是什么？", "f4").await;
    lab.answer_follow_ups(n, "按日期命名。", json!([4]), true).await;
    lab.round_example("no card, after the confirmation a question answered as one", n).await;
    let shown = lab.request(n);
    assert_eq!((shown["state"].clone(), shown["autoClosed"]["kind"].clone(), shown["confirmedAt"].clone()),
        (json!("done"), json!("answer"), confirmed_at));
    assert_eq!(lab.requests_in_needs().await, Vec::<i64>::new());
}

// Requests answered before this Core closed any on their own wait for the
// user as they did: nothing is closed after the fact, not even by a later
// question answered as one.
#[tokio::test]
async fn an_answer_from_before_this_core_still_waits_for_the_user() {
    let lab = lab();
    let n = lab.say("构建要多久？", "m1").await;
    lab.words_reached();
    lab.route("desk", n, "构建时长", "大约十分钟。", vec![answer("已知")]).await.unwrap();
    lab.auto_close_from("9999-12-31T00:00:00Z");
    let shown = lab.request(n);
    assert_eq!((shown["state"].clone(), shown["autoClosed"].clone()), (json!("answered"), Value::Null));
    assert_eq!(lab.requests_in_needs().await, vec![n]);
    lab.follow_with(n, "包括测试吗？", "f1").await;
    lab.answer_follow_ups(n, "包括。", json!([1]), true).await;
    assert_eq!((lab.request(n)["state"].clone(), lab.requests_in_needs().await), (json!("answered"), vec![n]));
}

// The front desk did work Core records in the request's Turn (saved a
// template or the handover, wrote a task) and answered with an answer route:
// an answer never closes a request that asked for more. Asking a card's Agent
// with a comment is no such work.
#[tokio::test]
async fn an_answer_does_not_close_a_request_whose_turn_did_work() {
    let lab = lab();
    let n = lab.say("以后 design 模板用 fast 档", "m1").await;
    lab.words_reached();
    lab.begin_turn("desk", "m1", "desk-m1");
    lab.change_template("desk", "t1", "design", json!({"tier":"fast"})).await;
    lab.route("desk", n, "fast 档", "已设置。", vec![answer("设置好了")]).await.unwrap();
    let shown = lab.request(n);
    assert_eq!((shown["state"].clone(), shown["autoClosed"].clone()), (json!("answered"), Value::Null), "{shown}");

    let m = lab.say("以后结果都用中文写", "m2").await;
    lab.words_reached();
    lab.begin_turn("desk", "m2", "desk-m2");
    lab.put_handover("desk", "h1", "# 示例\n结果用中文写。").await;
    lab.route("desk", m, "中文结果", "已写进交接。", vec![answer("写好了")]).await.unwrap();
    assert_eq!(lab.request(m)["state"], json!("answered"));

    let existing = lab.ws.store.collaboration_call(None, "task_create", json!({"requestId":"u1","title":"已有任务"})).unwrap()["task"]["id"]
        .as_str().unwrap().to_owned();
    let r = lab.say("帮我建个跟进任务", "m3").await;
    lab.words_reached();
    lab.begin_turn("desk", "m3", "desk-m3");
    lab.ws.store.collaboration_call(Some("desk"), "task_create", json!({"requestId":"c3","title":"跟进"})).unwrap();
    lab.route("desk", r, "跟进任务", "建好了。", vec![answer("建好了")]).await.unwrap();
    assert_eq!(lab.request(r)["state"], json!("answered"), "a task written in its Turn");

    let q = lab.say("已有任务怎样了？", "m4").await;
    lab.words_reached();
    lab.begin_turn("desk", "m4", "desk-m4");
    lab.ws.store.collaboration_call(Some("desk"), "task_comment", json!({"requestId":"c4","taskId":existing,"body":"进展如何？"})).unwrap();
    lab.route("desk", q, "任务进展", "还在做，明天有结果。", vec![answer("问过了")]).await.unwrap();
    assert_eq!(lab.request(q)["state"], json!("done"), "a comment asking is no work");
    assert_eq!(lab.requests_in_needs().await, vec![n, m, r]);
}

// The end-to-end case (R-124 ④): the user asks for one default of a
// template; the front desk takes it on its own card, saves that one field in
// the Turn the request started, reads it back, and delivers one short answer
// naming the save. Core checks it and the request is done on its own, its
// receipt saying so, nothing in Needs you, no confirmation written. The
// user's follow-up reopens it; the first round's save is no setting of the
// second (its result kept for the user to confirm), and only the follow-up
// Turn's save closes it again. A retry answers the same.
#[tokio::test]
async fn a_setting_saved_for_the_request_and_read_back_closes_it_until_a_follow_up() {
    let lab = lab();
    let (n, key) = lab.card_for("以后 design 模板的新执行者用 fast 档模型", "m1").await;
    let version = lab.change_template("desk", "t1", "design", json!({"tier":"fast"})).await;
    assert_eq!(lab.template("design")["tier"], json!("fast"), "read back as the lead would, executor_templates_list");
    let input = lab.result_input(&key, "s1", json!({"status":"done","deliverables":setting_answer(),"setting":setting(version)}));
    let answer = lab.ws.store.collaboration_call(Some("desk"), "task_submit_result", input.clone()).unwrap();
    assert_eq!(answer["setting"], json!({"taken":true}), "{answer}");
    let entry = Lab::entry_of(&answer, n);
    example("a setting closes its request: task_submit_result's setting", &answer["setting"]);
    example("a setting closes its request: the receipt's entry", &entry);
    assert_eq!((entry["closed"].clone(), entry["confirmed"].clone(), entry["acceptable"].clone(), entry["next"].clone()),
        (json!(true), json!(false), json!(false), Value::Null), "{entry}");
    assert_eq!(entry["autoClosed"], json!({"at":entry["deliveredAt"],"kind":"setting","task":key,
        "setting":{"kind":"executorTemplate","version":version,"template":"design"}}));
    let kept = &lab.task(&key)["result"]["setting"];
    assert_eq!((kept["request"].clone(), kept["turnId"].clone(), kept["fields"].clone()), (json!(n), json!("desk-m1"), json!(["tier"])),
        "what Core checked, kept on the result");
    assert_eq!(lab.ws.store.collaboration_call(Some("desk"), "task_submit_result", input).unwrap()["requests"], answer["requests"],
        "a retry answers the same");

    let shown = lab.request(n);
    example("a setting closes its request: the request", &view_of(&shown));
    assert_eq!((shown["state"].clone(), shown["confirmedAt"].clone(), shown["autoClosed"]["kind"].clone()),
        (json!("done"), Value::Null, json!("setting")), "{shown}");
    assert_eq!(lab.requests_in_needs().await, Vec::<i64>::new());
    assert_eq!(lab.count("SELECT COUNT(*) FROM project_requests WHERE confirmed_at IS NOT NULL"), 0, "no confirmation in the user's name");
    let (status, confirmed) = lab.confirm_as_page(n, json!({"workspaceId":lab.workspace})).await;
    assert_eq!((status, confirmed["completed"].clone(), confirmed["request"]["confirmedAt"].clone()), (StatusCode::OK, json!([]), Value::Null));
    // A later save of another template changes nothing of what was checked.
    lab.put_templates("lead", "l1", vec![json!({"id":"elsewhere","label":"Elsewhere","harness":"codex","routing":"fixed"})]).await.unwrap();
    assert_eq!(lab.request(n)["state"], json!("done"));

    // The user follows it up: reopened for the front desk, not the user's.
    lab.follow_with(n, "改回 strong 吧", "f1").await;
    example("a follow-up reopens it for the front desk: the request", &view_of(&lab.request(n)));
    assert_eq!((lab.request(n)["state"].clone(), lab.requests_in_needs().await), (json!("ended"), Vec::<i64>::new()));
    lab.begin_turn("desk", "f1", "desk-f1");
    lab.status_by(Some("desk"), &key, "doing");
    // Naming the first round's save again is no setting of this round: kept as a result for the user to confirm.
    let stale = lab.deliver_setting("desk", &key, "s2", version);
    example("the first round's save named again: task_submit_result's setting", &stale["setting"]);
    example("the first round's save named again: the receipt's entry", &Lab::entry_of(&stale, n));
    example("the first round's save named again: the request", &view_of(&lab.request(n)));
    assert!(not_taken(&stale).contains("follow-up #1"), "{stale}");
    assert!(lab.task(&key)["result"]["setting"].is_null(), "only a setting Core took is kept");
    assert_eq!((lab.request(n)["state"].clone(), lab.requests_in_needs().await), (json!("ended"), vec![n]));
    lab.status_by(Some("desk"), &key, "doing");
    let back = lab.change_template("desk", "t2", "design", json!({"tier":"strong"})).await;
    let input = lab.result_input(&key, "s3", json!({"status":"done","deliverables":setting_answer(),"setting":setting(back)}));
    let answer = lab.ws.store.collaboration_call(Some("desk"), "task_submit_result", input.clone()).unwrap();
    example("the follow-up's own save closes it again: the receipt's entry", &Lab::entry_of(&answer, n));
    example("the follow-up's own save closes it again: the request", &view_of(&lab.request(n)));
    assert_eq!(Lab::entry_of(&answer, n)["closed"], json!(true), "{answer}");
    assert_eq!((lab.request(n)["state"].clone(), lab.requests_in_needs().await), (json!("done"), Vec::<i64>::new()));
    let again = lab.ws.store.collaboration_call(Some("desk"), "task_submit_result", input).unwrap();
    assert_eq!((again["setting"].clone(), again["requests"].clone()), (answer["setting"].clone(), answer["requests"].clone()),
        "a retry answers the same");
    // A later result that leaves the setting out: what it delivers is the user's to confirm.
    lab.deliver_with("desk", &key, "s4", json!({"status":"done","deliverables":setting_answer()})).unwrap();
    assert_eq!((lab.request(n)["state"].clone(), lab.requests_in_needs().await), (json!("ended"), vec![n]));
}

// A lower permission level is a setting; a wider one, or one set where none
// was (the harness's default), is the user's to confirm.
#[tokio::test]
async fn a_lower_permission_level_closes_and_a_wider_one_waits_for_the_user() {
    let lab = lab();
    lab.put_templates("lead", "l0", vec![json!({"id":"open","label":"Open","harness":"codex","routing":"fixed","permissionLevel":"full"})])
        .await.unwrap();
    let (n, key) = lab.card_for("以后 open 模板的执行者改用自动审批", "m1").await;
    let lower = lab.change_template("desk", "t1", "open", json!({"permissionLevel":"auto"})).await;
    assert_eq!(lab.deliver_setting("desk", &key, "s1", lower)["setting"], json!({"taken":true}));
    assert_eq!(lab.request(n)["state"], json!("done"));

    let (m, key) = lab.card_for("以后 open 模板放开全部权限", "m2").await;
    let wider = lab.change_template("desk", "t2", "open", json!({"permissionLevel":"full"})).await;
    assert!(not_taken(&lab.deliver_setting("desk", &key, "s2", wider)).contains("did not lower the permission level"));
    // LA's case: Auto set on a template that had the harness's default.
    let (k, key) = lab.card_for("以后 design 模板的新执行者默认用 Auto", "m3").await;
    let auto = lab.change_template("desk", "t3", "design", json!({"permissionLevel":"auto"})).await;
    let why = not_taken(&lab.deliver_setting("desk", &key, "s3", auto));
    assert!(why.contains("did not lower the permission level"), "{why}");
    assert_eq!(lab.requests_in_needs().await, vec![m, k], "both the user's to confirm, their short answers kept");
    assert_eq!((lab.task(&key)["status"].clone(), lab.task(&key)["result"]["deliverables"][0]["kind"].clone()), (json!("done"), json!("answer")));
}

// A setting that isn't one leaves its result as it would be without it,
// saying why, for the user to confirm: a status but done, other or more
// deliverables, remaining work, a save that isn't there, isn't yours, has no
// Turn or one no request's words started, or another request's; a save that
// changed more than one field, a field that is no preference, several
// templates, added one, or shared its Turn with another save or the
// handover; one no longer as saved; a card with two requests or a request
// with two cards. Only a malformed setting refuses the result.
#[tokio::test]
async fn a_setting_that_is_not_one_keeps_the_result_for_the_user_to_confirm() {
    let lab = lab();
    lab.put_templates("lead", "l0", vec![json!({"id":"spare","label":"Spare","harness":"codex","routing":"fixed"})]).await.unwrap();
    let (n, key) = lab.card_for("以后 design 模板用 fast 档", "m1").await;
    let version = lab.change_template("desk", "t1", "design", json!({"tier":"fast"})).await;
    let why = |extra: Value| not_taken(&lab.deliver_with("desk", &key, &uuid::Uuid::new_v4().to_string(), extra).unwrap());
    let named = setting(version);

    let review = why(json!({"status":"review","deliverables":setting_answer(),"setting":named}));
    assert!(review.contains("status done"), "{review}");
    assert_eq!((lab.task(&key)["status"].clone(), lab.task(&key)["result"]["setting"].clone()), (json!("review"), Value::Null),
        "the result is kept as sent, without the setting");
    let release = why(json!({"status":"done","setting":named,"deliverables":[{"kind":"release","url":"https://github.com/o/r/releases/tag/v1"}]}));
    assert!(release.contains("one answer deliverable"), "{release}");
    let two = why(json!({"status":"done","setting":named,"deliverables":[{"kind":"answer","text":"一"},{"kind":"answer","text":"二"}]}));
    assert!(two.contains("one answer deliverable"), "{two}");
    let wip = why(json!({"status":"doing","deliverables":setting_answer(),"setting":named}));
    assert!(wip.contains("status done"), "{wip}");
    let left = why(json!({"status":"done","deliverables":setting_answer(),"setting":named,"outcome":{"criteria":[],"remaining":"还要重启"}}));
    assert!(left.contains("remaining"), "{left}");
    let next = why(json!({"status":"done","deliverables":setting_answer(),"setting":named,"outcome":{"criteria":[],"nextStep":"重启后再看"}}));
    assert!(next.contains("more is to do"), "{next}");
    let unmet = why(json!({"status":"done","deliverables":setting_answer(),"setting":named,"outcome":{"criteria":[{"id":"read-back",
        "label":"读回一致","report":"还没读回","reportedStatus":"not_met","artifacts":[]}]}}));
    assert!(unmet.contains("not met or unknown"), "{unmet}");
    let unknown = why(json!({"status":"done","deliverables":setting_answer(),"setting":setting(99)}));
    assert!(unknown.contains("no lead's save of the templates as version 99"), "{unknown}");
    assert_eq!((lab.task(&key)["status"].clone(), lab.request(n)["state"].clone()), (json!("done"), json!("ended")));
    assert_eq!(lab.requests_in_needs().await, vec![n], "the user's to confirm, as without a setting");

    // Malformed: refused, as any bad input is, nothing written.
    let before = lab.task(&key)["version"].clone();
    for bad in [json!({"kind":"handover","version":1}), json!([{"kind":"executorTemplate","version":version}]),
        json!({"kind":"executorTemplate","version":0}), json!({"kind":"executorTemplate","version":version,"fields":["tier"]})] {
        let refused = error_text(lab.deliver_with("desk", &key, &uuid::Uuid::new_v4().to_string(),
            json!({"status":"done","deliverables":setting_answer(),"setting":bad})));
        assert!(refused.contains("settings_invalid"), "{bad}: {refused}");
    }
    assert_eq!(lab.task(&key)["version"], before);

    // Not yours, no Turn, a Turn no request's words started.
    let db = || lab.ws.store.db.write().unwrap();
    db().execute("UPDATE executor_template_changes SET author_id='lead' WHERE version=?1", [version]).unwrap();
    assert!(why(json!({"status":"done","deliverables":setting_answer(),"setting":named})).contains("not your save"));
    db().execute("UPDATE executor_template_changes SET author_id='desk', turn_id=NULL WHERE version=?1", [version]).unwrap();
    assert!(why(json!({"status":"done","deliverables":setting_answer(),"setting":named})).contains("did not record the Turn"));
    db().execute("UPDATE executor_template_changes SET turn_id='desk-mail' WHERE version=?1", [version]).unwrap();
    assert!(why(json!({"status":"done","deliverables":setting_answer(),"setting":named})).contains("not started by the user's words"));
    db().execute("UPDATE executor_template_changes SET turn_id='desk-m1' WHERE version=?1", [version]).unwrap();

    // Saved in a Turn another request's words started.
    lab.card_for("另一件事", "m2").await;
    let theirs = lab.change_template("desk", "t2", "spare", json!({"tier":"fast"})).await;
    let elsewhere = why(json!({"status":"done","deliverables":setting_answer(),"setting":setting(theirs)}));
    assert!(elsewhere.contains("another request's words than R-"), "{elsewhere}");

    // Each of the rest on a request of its own, saved in the Turn its words started.
    let (_, key) = lab.card_for("design 改名并换档", "m3").await;
    let both = lab.change_template("desk", "t3", "design", json!({"tier":"strong","label":"Design Two"})).await;
    let said = not_taken(&lab.deliver_setting("desk", &key, "s3", both));
    assert!(said.contains("no single preference") && said.contains("label, tier"), "{said}");

    let (_, key) = lab.card_for("design 先写测试", "m4").await;
    let told = lab.change_template("desk", "t4", "design", json!({"instructions":"先写测试再改代码。"})).await;
    assert!(not_taken(&lab.deliver_setting("desk", &key, "s4", told)).contains("changed instructions"));

    let (_, key) = lab.card_for("两个模板都改", "m5").await;
    let two = lab.put_templates("desk", "t5", vec![lab.with_fields("design", json!({"whenToChoose":"设计稿"})),
        lab.with_fields("spare", json!({"whenToChoose":"备用"}))]).await.unwrap();
    assert!(not_taken(&lab.deliver_setting("desk", &key, "s5", two)).contains("changed 2 templates"));

    let (_, key) = lab.card_for("加一个模板", "m6").await;
    let added = lab.put_templates("desk", "t6", vec![json!({"id":"added","label":"Added","harness":"codex","routing":"fixed"})])
        .await.unwrap();
    assert!(not_taken(&lab.deliver_setting("desk", &key, "s6", added)).contains("added or removed"));

    let (_, key) = lab.card_for("design 和 spare 都改名", "m7").await;
    lab.change_template("desk", "t7a", "design", json!({"label":"Design Seven"})).await;
    let second = lab.change_template("desk", "t7b", "spare", json!({"label":"Spare Seven"})).await;
    assert!(not_taken(&lab.deliver_setting("desk", &key, "s7", second)).contains("also saved other templates or the handover"));

    let (_, key) = lab.card_for("改名并写进交接", "m8").await;
    lab.put_handover("desk", "h8", "# 示例\ndesign 改名了。").await;
    let renamed = lab.change_template("desk", "t8", "design", json!({"label":"Design Eight"})).await;
    assert!(not_taken(&lab.deliver_setting("desk", &key, "s8", renamed)).contains("also saved other templates or the handover"));

    let (_, key) = lab.card_for("spare 用于备用", "m9").await;
    let mine = lab.change_template("desk", "t9", "spare", json!({"whenToChoose":"备用的活"})).await;
    lab.change_template("lead", "l9", "spare", json!({"label":"Spare Nine"})).await;
    assert!(not_taken(&lab.deliver_setting("desk", &key, "s9", mine)).contains("no longer as templates version"));

    // A card two requests went to.
    let (_, key) = lab.card_for("design 改名为十", "m10").await;
    let joined = lab.say("顺便看看这个", "m11").await;
    lab.words_reached();
    lab.route("desk", joined, "同一张卡", "并入。", vec![join(&key.to_lowercase(), "同一件事")]).await.unwrap();
    let ten = lab.change_template("desk", "t10", "design", json!({"label":"Design Ten"})).await;
    assert!(not_taken(&lab.deliver_setting("desk", &key, "s10", ten)).contains("went to 2 requests"));

    // A Turn that took another request's words too.
    let (_, key) = lab.card_for("design 改名为十三", "m13").await;
    lab.say("另一个请求的话", "m14").await;
    lab.words_reached();
    lab.ws.store.db.write().unwrap().execute("UPDATE agent_receipts SET turn_id='desk-m13' WHERE agent_id='desk' AND client_id='m14'", [])
        .unwrap();
    let thirteen = lab.change_template("desk", "t13", "design", json!({"label":"Design Thirteen"})).await;
    assert!(not_taken(&lab.deliver_setting("desk", &key, "s13", thirteen)).contains("also took another request's words"));

    // A request on two cards.
    let twice = lab.say("design 改名并加个按钮", "m12").await;
    lab.words_reached();
    lab.begin_turn("desk", "m12", "desk-m12");
    let routed = lab.route("desk", twice, "改名与按钮", "两张卡。", vec![to_agent("改名", "desk", "设置"), to_agent("按钮", "lead", "开发")])
        .await.unwrap();
    let key = routed["routes"][0]["task"].as_str().unwrap().to_owned();
    let twelve = lab.change_template("desk", "t12", "design", json!({"label":"Design Twelve"})).await;
    assert!(not_taken(&lab.deliver_setting("desk", &key, "s12", twelve)).contains("went to 2 cards"));
    assert_eq!(lab.request(twice)["state"], json!("doing"), "the other card goes on");
}

// What reopens a closed setting's request for the user, or never lets it
// close: a pull request linked to its task; its task set back and done
// again; an open Ask of its card, until resolved. A request joining the card
// afterwards was not the setting's, so it waits for the user, the first one
// staying done.
#[tokio::test]
async fn a_setting_never_closes_over_a_pull_request_a_later_status_or_an_open_ask() {
    let lab = lab();
    let (n, key) = lab.card_for("以后 design 模板用 fast 档", "m1").await;
    let version = lab.change_template("desk", "t1", "design", json!({"tier":"fast"})).await;
    lab.deliver_setting("desk", &key, "s1", version);
    assert_eq!(lab.request(n)["state"], json!("done"));
    {
        let db = lab.ws.store.db.write().unwrap();
        db.execute("INSERT INTO github_objects(id,repo_id,kind,number,data) VALUES('pull-7',123,'pull',7,?1)",
            [json!({"snapshot":{"title":"[YN-1] 示例","state":"open","observedAt":"2026-12-24T00:00:00Z"},"syncedAt":"2026-12-24T00:00:00Z",
                "error":null}).to_string()]).unwrap();
        let (task, _) = crate::collaboration_store::task_key(&db, &key).unwrap();
        db.execute("INSERT INTO github_task_links(task_id,object_id) VALUES(?1,'pull-7')", params![task]).unwrap();
    }
    assert_eq!((lab.request(n)["state"].clone(), lab.requests_in_needs().await), (json!("ended"), vec![n]), "a PR is the user's to look at");
    lab.ws.store.db.write().unwrap().execute("DELETE FROM github_task_links", []).unwrap();
    assert_eq!(lab.request(n)["state"], json!("done"));
    lab.status_by(None, &key, "doing");
    lab.status_by(None, &key, "done");
    assert_eq!((lab.request(n)["state"].clone(), lab.requests_in_needs().await), (json!("ended"), vec![n]),
        "set back and done again: nothing says the setting still holds");

    // An open Ask of the setting's card stands in Needs you; the request closes only once it is resolved.
    let (k, card) = lab.card_for("以后 design 模板用 strong 档", "m2").await;
    let pick = format!("{}/pick", card.to_lowercase());
    lab.brief("desk", json!({"op":"put","key":pick,"kind":"ask","title":"选一个","body":{"root":"body","elements":{"body":{"type":"BriefBody",
        "props":{},"children":["t"]},"t":{"type":"Markdown","props":{"text":"两个档位"}}}},
        "ask":{"question":"用哪个？","reply":{"options":[{"id":"a","label":"A"},{"id":"b","label":"B"}]}},"task":card})).await;
    let version = lab.change_template("desk", "t2", "design", json!({"tier":"strong"})).await;
    let answer = lab.deliver_setting("desk", &card, "s2", version);
    assert_eq!((answer["setting"].clone(), Lab::entry_of(&answer, k)["closed"].clone()), (json!({"taken":true}), json!(false)), "{answer}");
    assert_ne!(lab.request(k)["state"], json!("done"));
    lab.brief("desk", json!({"op":"resolve","key":pick})).await;
    assert_eq!(lab.request(k)["state"], json!("done"));

    // A request joining the setting's card afterwards: the setting was for R-k alone.
    let j = lab.say("顺便也看看这个", "m3").await;
    lab.words_reached();
    lab.route("desk", j, "同一张卡", "并入。", vec![join(&card.to_lowercase(), "同一件事")]).await.unwrap();
    assert_eq!(lab.request(k)["state"], json!("done"));
    assert_ne!(lab.request(j)["state"], json!("done"));
}

// A setting's request followed up with a question alone: answered with
// answerOnly, the setting's delivery stands, so it is closed on its own
// again, never confirmed in the user's name. A follow-up asking for a
// change, replied to without answerOnly, keeps it reopened for its card
// (not the user's), until the card delivers again.
#[tokio::test]
async fn a_settings_request_followed_up_with_a_question_alone_closes_again() {
    let lab = lab();
    let (n, key) = lab.card_for("以后 design 模板用 fast 档", "m1").await;
    let version = lab.change_template("desk", "t1", "design", json!({"tier":"fast"})).await;
    lab.deliver_setting("desk", &key, "s1", version);
    lab.round_example("a setting closed its request", n).await;

    lab.follow_with(n, "已有的执行者会变吗？", "f1").await;
    lab.round_example("a setting's request, a question followed up", n).await;
    let shown = lab.request(n);
    assert_eq!((shown["state"].clone(), shown["reopenedBy"].clone(), shown["autoClosed"].clone()), (json!("ended"), json!(1), Value::Null));
    assert_eq!(lab.requests_in_needs().await, Vec::<i64>::new(), "the front desk's to answer, not the user's");
    let answered = lab.answer_follow_ups(n, "不会，只影响新派发的执行者。", json!([1]), true).await;
    example("a setting's request, the question answered as one: project_route's acceptance", &answered["acceptance"]);
    lab.round_example("a setting's request, the question answered as one", n).await;
    let shown = lab.request(n);
    assert_eq!((shown["state"].clone(), shown["reopenedBy"].clone(), shown["confirmedAt"].clone(), shown["autoClosed"]["kind"].clone()),
        (json!("done"), Value::Null, Value::Null, json!("setting")), "{shown}");
    assert_eq!(lab.requests_in_needs().await, Vec::<i64>::new());

    lab.follow_with(n, "那就改回 strong", "f2").await;
    lab.answer_follow_ups(n, "好，我来改。", json!([2]), false).await;
    lab.round_example("a setting's request, a change asked and replied to without answerOnly", n).await;
    let shown = lab.request(n);
    assert_eq!((shown["state"].clone(), shown["reopenedBy"].clone(), shown["autoClosed"].clone()), (json!("ended"), json!(2), Value::Null));
    assert_eq!(lab.requests_in_needs().await, Vec::<i64>::new(), "its card's to deliver again, not the user's yet");
    assert_eq!(lab.count("SELECT COUNT(*) FROM project_requests WHERE confirmed_at IS NOT NULL"), 0);
}

#[path = "route_detail_close_tests.rs"]
mod route_detail_close_tests;
