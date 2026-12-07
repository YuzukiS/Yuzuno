//! The session store's own checks (T-140): what memory keeps, what a change
//! writes, and that no read or change needs more than the Turns it names.
use super::*;

pub(super) fn lab() -> (tempfile::TempDir, Store) {
    // On disk, next to the build: /tmp is memory here. The folder may not
    // exist when CARGO_TARGET_DIR points elsewhere.
    let parent = concat!(env!("CARGO_MANIFEST_DIR"), "/../target");
    std::fs::create_dir_all(parent).unwrap();
    let dir = tempfile::tempdir_in(parent).unwrap();
    let store = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    (dir, store)
}

pub(super) fn detail(id: &str) -> AgentDetail {
    serde_json::from_value(json!({"agent":{"id":id,"name":id,"cwd":"/tmp","model":"m","color":"sage",
        "threadId":"thread","status":"working","createdAt":"","updatedAt":"","unreadCount":0,"pendingCount":0,
        "lastSeq":0,"reviewedSeq":0},"turns":[{"id":"t","status":"inProgress","items":[]}],"pending":[],"artifacts":[]})).unwrap()
}

pub(super) fn stream(store: &Store, id: &str, kind: &str, data: &Value) -> Streamed {
    store.record_stream(id, route(kind, data), kind, data).unwrap()
}

/// An Agent with `turns` ended Turns, each with a command whose output is
/// `output` bytes, and an open Turn "t" with `open_items` short replies.
fn long(id: &str, turns: usize, output: usize, open_items: usize) -> AgentDetail {
    let mut d = detail(id);
    d.turns = (0..turns).map(|n| json!({"id":format!("old-{n}"),"status":"completed","items":[
        {"id":format!("u-{n}"),"type":"userMessage","content":[{"type":"text","text":"go"}]},
        {"id":format!("cmd-{n}"),"type":"commandExecution","status":"completed","command":"make",
            "aggregatedOutput":"o".repeat(output)}]})).collect();
    let items: Vec<Value> = (0..open_items).map(|n| json!({"id":format!("r-{n}"),"type":"agentMessage","text":"x"})).collect();
    d.turns.push(json!({"id":"t","status":"inProgress","items":items}));
    d
}

fn turns_read() -> u64 {
    record_rows::TURNS_READ.with(|n| n.get())
}

/// What remote recovery reads every 2 s (YN-198): the same Agents as
/// `agents`, each as listed, without what `agents` adds to it.
#[test]
fn listed_agents_are_the_agents_without_their_lifecycle() {
    let (_dir, store) = lab();
    for id in ["a", "b"] {
        store.insert(&detail(id)).unwrap();
    }
    // b an executor, whose lifecycle only `agents` reads.
    store.db.write().unwrap().execute("INSERT INTO agent_roles(agent_id,kind,created_at,updated_at) VALUES('b','executor','now','now')", []).unwrap();
    let (all, listed) = (store.agents().unwrap(), store.listed_agents().unwrap());
    assert!(all[1].executor.is_some() && all[1].kind.as_deref() == Some("executor"));
    let undecorated: Vec<Value> = all.into_iter().map(|mut a| {
        (a.project_id, a.kind, a.released_at, a.released_by, a.executor) = (None, None, None, None, None);
        serde_json::to_value(a).unwrap()
    }).collect();
    assert_eq!(undecorated, listed.iter().map(|a| serde_json::to_value(a).unwrap()).collect::<Vec<_>>());
}

fn planned_items() -> u64 {
    record_rows::PLANNED_ITEMS.with(|n| n.get())
}

fn held_bytes(store: &Store, id: &str) -> usize {
    store.peek(id, |d| serde_json::to_vec(d).unwrap().len()).expect("held")
}

/// Read the saved rows directly: a normal client read can flush pending output itself.
fn saved_reply(store: &Store, id: &str) -> Value {
    record_rows::load_turn(&store.db.read().unwrap(), id, "t", true).unwrap().unwrap()["items"][0]["text"].clone()
}

#[test]
fn periodic_tick_writes_other_records_and_retries_busy_output() {
    let (_dir, store) = lab();
    for id in ["busy", "free"] {
        store.insert(&detail(id)).unwrap();
        stream(&store, id, "item/agentMessage/delta", &json!({"turnId":"t","itemId":"reply","delta":"hello"}));
    }
    let lock = store.record_lock("busy");
    let tick = std::thread::scope(|scope| {
        let guard = lock.lock();
        let (send, done) = std::sync::mpsc::channel();
        let store = &store;
        scope.spawn(move || { let _ = send.send(store.stream_tick(Duration::ZERO)); });
        let result = done.recv_timeout(Duration::from_secs(5));
        drop(guard);
        result.expect("a periodic tick should finish while one record is busy")
    });
    assert!(tick.failed.is_empty());
    assert!(tick.announce.iter().any(|id| id == "free"));
    assert_eq!(saved_reply(&store, "free"), "hello");
    assert_eq!(saved_reply(&store, "busy"), Value::Null);

    assert!(store.stream_tick(Duration::ZERO).failed.is_empty());
    assert_eq!(saved_reply(&store, "busy"), "hello");
}

#[test]
fn explicit_flush_waits_for_busy_output() {
    let (_dir, store) = lab();
    store.insert(&detail("busy")).unwrap();
    stream(&store, "busy", "item/agentMessage/delta", &json!({"turnId":"t","itemId":"reply","delta":"final"}));
    let lock = store.record_lock("busy");
    std::thread::scope(|scope| {
        let guard = lock.lock();
        let (started, starting) = std::sync::mpsc::channel();
        let (send, done) = std::sync::mpsc::channel();
        let store = &store;
        scope.spawn(move || {
            started.send(()).unwrap();
            let _ = send.send(store.flush());
        });
        starting.recv().unwrap();
        let before_release = done.recv_timeout(Duration::from_millis(100));
        drop(guard);
        assert!(matches!(before_release, Err(std::sync::mpsc::RecvTimeoutError::Timeout)), "a full flush must wait");
        assert!(done.recv_timeout(Duration::from_secs(5)).unwrap().failed.is_empty());
    });
    assert_eq!(saved_reply(&store, "busy"), "final");
}

#[test]
fn events_read_and_hold_only_the_turns_they_name_whatever_the_history() {
    let (_dir, store) = lab();
    // 300 Turns of 256 KiB output each: some 75 MiB of history.
    store.insert(&long("a", 300, 256 << 10, 0)).unwrap();
    let before = (turns_read(), store.detail_reads("a"));
    for n in 0..50 {
        stream(&store, "a", "item/agentMessage/delta", &json!({"turnId":"t","itemId":"reply","delta":format!("{n} ")}));
    }
    stream(&store, "a", "item/completed", &json!({"turnId":"t","item":{"id":"reply","type":"agentMessage","text":"done"}}));
    assert!(store.stream_tick(Duration::ZERO).failed.is_empty());
    // The first event read the open Turn (also the newest); nothing since.
    assert_eq!(turns_read() - before.0, 1);
    assert!(held_bytes(&store, "a") < 4 << 10, "{}", held_bytes(&store, "a"));
    // An event about an older Turn reads it, and memory keeps its output
    // as a preview, until the next write drops the Turn.
    let old = json!({"turnId":"old-7","item":{"id":"cmd-7","type":"commandExecution","status":"completed","command":"make",
        "aggregatedOutput":"p".repeat(256 << 10)}});
    stream(&store, "a", "item/completed", &old);
    assert_eq!(turns_read() - before.0, 2);
    assert!(held_bytes(&store, "a") < 16 << 10, "{}", held_bytes(&store, "a"));
    store.record_event("a", "turn/completed", &json!({"turn":{"id":"t","status":"completed"}}), Sel::Open,
        |d| d.apply("turn/completed", &json!({"turn":{"id":"t","status":"completed","items":[]}}))).unwrap();
    assert_eq!(store.peek("a", |d| d.turns.iter().map(|t| t["id"].clone()).collect::<Vec<_>>()).unwrap(), [json!("t")]);
    // Sending and the reads clients make do the same.
    let send = store.send_view("a").unwrap();
    assert_eq!(send.turns.len(), 1);
    store.review("a", i64::MAX).unwrap();
    assert_eq!(turns_read() - before.0, 3);
    assert_eq!(store.detail_reads("a"), before.1);
    let mut row = store.payload_view("a", Some("old-7"), Some("cmd-7"), |d| d.turns.clone()).unwrap().unwrap();
    assert_eq!(row.remove(0)["items"][0]["aggregatedOutput"].as_str().unwrap().len(), 256 << 10);
}

#[test]
fn a_write_plans_only_the_items_it_changed() {
    let (_dir, store) = lab();
    store.insert(&long("a", 2, 16, 40)).unwrap();
    stream(&store, "a", "item/agentMessage/delta", &json!({"turnId":"t","itemId":"r-3","delta":"y"}));
    let before = planned_items();
    assert!(store.stream_tick(Duration::ZERO).failed.is_empty());
    assert_eq!(planned_items() - before, 1);
    let before = planned_items();
    stream(&store, "a", "item/completed", &json!({"turnId":"t","item":{"id":"r-9","type":"agentMessage","text":"z"}}));
    assert_eq!(planned_items() - before, 1);
    let before = planned_items();
    store.update_meta("a", "agent/renamed", &json!({}), |m| m.agent.name = "b".into()).unwrap();
    assert_eq!(planned_items() - before, 0);
    let rows: i64 = store.db.read().unwrap().query_row("SELECT COUNT(*) FROM agent_items WHERE agent_id='a'", [], |r| r.get(0)).unwrap();
    assert_eq!(rows, 2 * 2 + 40);
}

#[test]
fn a_long_open_turn_is_held_within_its_budget_and_an_event_still_reaches_any_item() {
    let (_dir, store) = lab();
    let mut d = detail("a");
    // 4000 ended Items of 2 KiB in the open Turn: some 8 MiB.
    let items: Vec<Value> = (0..4000).map(|n| json!({"id":format!("c{n}"),"type":"commandExecution","status":"completed",
        "command":"make","aggregatedOutput":"o".repeat(2048)})).collect();
    d.turns = vec![json!({"id":"t","status":"inProgress","items":items})];
    store.insert(&d).unwrap();
    let bound = HOT_ITEMS + (64 << 10);
    stream(&store, "a", "item/agentMessage/delta", &json!({"turnId":"t","itemId":"reply","delta":"x"}));
    assert!(held_bytes(&store, "a") < bound, "{}", held_bytes(&store, "a"));
    // An event about an Item left to its rows reads it back, in its place.
    stream(&store, "a", "item/completed", &json!({"turnId":"t","item":{"id":"c5","type":"commandExecution",
        "status":"completed","command":"make","aggregatedOutput":"edited"}}));
    assert!(held_bytes(&store, "a") < bound, "{}", held_bytes(&store, "a"));
    let row = store.detail("a").unwrap();
    let items = row.turns[0]["items"].as_array().unwrap();
    assert_eq!(items.len(), 4001);
    assert_eq!(items[5]["aggregatedOutput"], "edited");
    assert_eq!(items.iter().filter(|i| i["id"] == "c5").count(), 1);
    assert_eq!(items[4000]["id"], "reply");
    // A change gets the Turn whole, and memory keeps it within the budget.
    store.record_event("a", "turn/completed", &json!({"turn":{"id":"t","status":"completed"}}), Sel::Open,
        |d| d.turns[0]["status"] = "completed".into()).unwrap();
    assert!(held_bytes(&store, "a") < bound, "{}", held_bytes(&store, "a"));
    assert_eq!(store.detail("a").unwrap().turns[0]["items"].as_array().unwrap().len(), 4001);
}

#[test]
fn a_streamed_field_keeps_its_end_in_memory_and_its_start_in_rows_never_dropped() {
    let (_dir, store) = lab();
    store.insert(&detail("a")).unwrap();
    let started = json!({"turnId":"t","item":{"id":"run","type":"commandExecution","command":"make","status":"inProgress","aggregatedOutput":""}});
    stream(&store, "a", "item/started", &started);
    let mut whole = String::new();
    for n in 0..20_000 {
        let line = format!("line {n:06} {}\n", "z".repeat(50));
        whole.push_str(&line);
        stream(&store, "a", "item/commandExecution/outputDelta", &json!({"turnId":"t","itemId":"run","delta":line}));
    }
    let held = store.peek("a", |d| d.turns[0]["items"][0]["aggregatedOutput"].as_str().unwrap().len()).unwrap();
    assert!(held <= STREAM_HOLD, "{held}");
    let chunks = || -> i64 {
        store.db.read().unwrap().query_row("SELECT COUNT(*) FROM agent_stream_chunks WHERE agent_id='a'", [], |r| r.get(0)).unwrap()
    };
    assert!(chunks() > 0);
    let full = || store.payload_view("a", Some("t"), Some("run"), |d| d.turns[0]["items"][0]["aggregatedOutput"].clone()).unwrap().unwrap();
    assert_eq!(full(), whole);
    // Clients get its end, noted with the size of all of it.
    let shown = store.client_detail("a").unwrap();
    let item = shown.turns[0]["items"].as_array().unwrap().iter().find(|i| i["id"] == "run").unwrap().clone();
    assert_eq!(item["_yuzunoTruncated"]["aggregatedOutput"]["bytes"], whole.len());
    assert!(whole.ends_with(item["aggregatedOutput"].as_str().unwrap()));
    // The completed Item with the output that streamed keeps its start in
    // the chunks: it is not written again.
    let completed = json!({"turnId":"t","item":{"id":"run","type":"commandExecution","command":"make","status":"completed",
        "aggregatedOutput":whole}});
    let spilled = chunks();
    stream(&store, "a", "item/completed", &completed);
    assert_eq!(chunks(), spilled);
    assert_eq!(full(), whole);
    let shown = store.client_detail("a").unwrap();
    let item = shown.turns[0]["items"].as_array().unwrap().iter().find(|i| i["id"] == "run").unwrap().clone();
    assert_eq!(item["status"], "completed");
    assert_eq!(item["_yuzunoTruncated"]["aggregatedOutput"]["bytes"], whole.len());
    // One completed with other output than streamed is replaced, its chunks
    // dropped, though only its first byte differs.
    stream(&store, "a", "item/started", &json!({"turnId":"t","item":{"id":"other","type":"commandExecution","command":"make",
        "status":"inProgress","aggregatedOutput":""}}));
    let part = "y".repeat(600 << 10);
    for _ in 0..3 {
        stream(&store, "a", "item/commandExecution/outputDelta", &json!({"turnId":"t","itemId":"other","delta":part}));
    }
    assert!(chunks() > spilled);
    let mut changed = part.repeat(3);
    changed.replace_range(0..1, "z");
    stream(&store, "a", "item/completed", &json!({"turnId":"t","item":{"id":"other","type":"commandExecution","command":"make",
        "status":"completed","aggregatedOutput":changed}}));
    assert_eq!(chunks(), spilled);
    let other = store.payload_view("a", Some("t"), Some("other"), |d| d.turns[0]["items"].as_array().unwrap().iter()
        .find(|i| i["id"] == "other").unwrap()["aggregatedOutput"].clone()).unwrap().unwrap();
    assert_eq!(other, changed);
    assert_eq!(full(), whole);
}

/// A backfill of Claude's saved history (`claude::HISTORY_KIND`) confirms a
/// message whose start streamed out to chunk rows: the message is read back
/// whole first, so the saved text is stored once.
#[test]
fn a_backfill_confirms_a_message_whose_start_was_written_out() {
    let (_dir, store) = lab();
    let mut c = detail("c");
    c.agent.harness = "claude".into();
    store.insert(&c).unwrap();
    let event = |e: Value| json!({"type":"event","turnId":"t","event":{"type":"stream_event","event":e}});
    stream(&store, "c", "claude/stream_event", &event(json!({"type":"message_start","message":{"id":"m"}})));
    let whole: String = (0..(STREAM_HOLD + (256 << 10)) / 10).map(|n| format!("[{n:08}]")).collect();
    for delta in whole.as_bytes().chunks(64 << 10) {
        let delta = std::str::from_utf8(delta).unwrap();
        stream(&store, "c", "claude/stream_event", &event(json!({"type":"content_block_delta","index":0,
            "delta":{"type":"text_delta","text":delta}})));
    }
    assert!(store.peek("c", |d| d.turns[0]["items"][0][record_rows::SPILLED].is_object()).unwrap());
    let saved = json!({"type":"assistant","uuid":"saved-1","message":{"id":"m","content":[{"type":"text","text":whole}]}});
    whole::update(&store, "c", crate::claude::HISTORY_KIND, &json!({}),
        |d| crate::claude::project_event_at(d, Some("t"), &saved, Utc::now())).unwrap();
    let read = store.detail("c").unwrap();
    let m = read.turns[0]["items"].as_array().unwrap().iter().find(|i| i["id"] == "m").unwrap().clone();
    assert_eq!(m["text"], whole);
}

/// A change is answered as it was saved. A change of the metadata alone on
/// an Agent not in memory reads its open Turns after its commit, to hold
/// them; when that read fails (here its rows no longer fit together), the
/// Agent stays out of memory and the change still succeeds, once.
#[test]
fn a_saved_change_is_never_answered_as_failed() {
    let (dir, store) = lab();
    store.insert(&long("a", 1, 16, 2)).unwrap();
    assert!(store.peek("a", |_| ()).is_none(), "not in memory");
    rusqlite::Connection::open(dir.path().join("workspace.sqlite")).unwrap()
        .execute("UPDATE agent_items SET data='{' WHERE agent_id='a' AND turn_id='t'", []).unwrap();
    let rev = store.rev("a");
    store.update_meta("a", "agent/renamed", &json!({}), |m| m.agent.name = "renamed".into()).unwrap();
    {
        let db = store.db.read().unwrap();
        let journaled: i64 = db.query_row("SELECT COUNT(*) FROM journal WHERE agent_id='a' AND kind='agent/renamed'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(journaled, 1);
        assert_eq!(record_rows::load_meta(&db, "a").unwrap().unwrap().agent.name, "renamed");
    }
    assert!(store.rev("a") > rev);
    assert!(store.peek("a", |_| ()).is_none(), "left out of memory");
    // No listing from before the change is kept, and the damage is not
    // hidden: read again, the Agent is listed in error from its saved
    // metadata, and nothing more is written to it.
    assert!(store.listed_agent("a").is_none(), "no listing kept from before");
    let listed = store.agent("a").unwrap();
    assert_eq!((listed.name.as_str(), listed.status.as_str()), ("renamed", "error"));
    assert!(store.update_meta("a", "agent/renamed", &json!({}), |m| m.agent.name = "again".into()).is_err());
}

/// Two long Claude messages: one cut off (never confirmed), then a reply that
/// is confirmed and that the result names. Confirming the reply reads back
/// its text only, not the other's; the reply, its end spilled again since
/// Claude may still stream into it, is marked as the final answer.
#[test]
fn a_long_claude_reply_is_the_final_answer_and_only_it_is_read_back_to_confirm() {
    let (_dir, store) = lab();
    let mut c = detail("c");
    c.agent.harness = "claude".into();
    store.insert(&c).unwrap();
    let event = |e: Value| json!({"type":"event","turnId":"t","event":e});
    let text = |tag: char| -> String { (0..(STREAM_HOLD + (256 << 10)) / 10).map(|n| format!("[{tag}{n:07}]")).collect() };
    let (cut, reply) = (text('a'), text('b'));
    for (mid, whole) in [("m0", &cut), ("m1", &reply)] {
        stream(&store, "c", "claude/stream_event", &event(json!({"type":"stream_event","event":{"type":"message_start","message":{"id":mid}}})));
        for delta in whole.as_bytes().chunks(64 << 10) {
            let delta = std::str::from_utf8(delta).unwrap();
            stream(&store, "c", "claude/stream_event", &event(json!({"type":"stream_event","event":{"type":"content_block_delta",
                "index":0,"delta":{"type":"text_delta","text":delta}}})));
        }
    }
    let chunks_of = |item: &str| -> i64 {
        store.db.read().unwrap().query_row("SELECT COUNT(*) FROM agent_stream_chunks WHERE agent_id='c' AND item_id=?1",
            [item], |r| r.get(0)).unwrap()
    };
    let m0_chunks = chunks_of("m0");
    assert!(m0_chunks > 0 && chunks_of("m1") > 0);
    stream(&store, "c", "claude/assistant", &event(json!({"type":"assistant","uuid":"a1",
        "message":{"id":"m1","content":[{"type":"text","text":reply}]}})));
    assert_eq!(chunks_of("m0"), m0_chunks, "the message cut off is not read back");
    assert!(store.peek("c", |d| d.turns[0]["items"].as_array().unwrap().iter()
        .any(|i| i["id"] == "m1" && i[record_rows::SPILLED].is_object())).unwrap(), "the reply's end is spilled again");
    let result = json!({"type":"result","subtype":"success","is_error":false,"result":reply});
    store.update_picking_result("c", "claude/result", &event(result.clone()),
        |d| crate::claude::project_event(d, Some("t"), &result), |_| ()).unwrap();
    let read = store.detail("c").unwrap();
    let item = |id: &str| read.turns[0]["items"].as_array().unwrap().iter().find(|i| i["id"] == id).unwrap().clone();
    assert_eq!((item("m0")["text"].as_str(), item("m0")["phase"].as_str()), (Some(cut.as_str()), None));
    assert_eq!((item("m1")["text"].as_str(), item("m1")["phase"].as_str()), (Some(reply.as_str()), Some("final_answer")));
}

/// Output a running command printed: over TRIM_ABOVE (stored apart, read
/// back without payloads as a preview), under STREAM_HOLD (never spilled).
fn printed() -> String {
    (0..2000).map(|n| format!("line {n:05}\n")).collect()
}

fn running(output: &str) -> Value {
    json!({"id":"run","type":"commandExecution","command":"make","status":"inProgress","aggregatedOutput":output})
}

fn delta_to_run(store: &Store, id: &str, text: &str) {
    stream(store, id, "item/commandExecution/outputDelta", &json!({"turnId":"t","itemId":"run","delta":text}));
}

fn run_output(store: &Store, id: &str) -> Value {
    store.payload_view(id, Some("t"), Some("run"), |d| d.turns[0]["items"].as_array().unwrap().iter()
        .find(|i| i["id"] == "run").unwrap()["aggregatedOutput"].clone()).unwrap().unwrap()
}

fn status_change(store: &Store, id: &str, sel: Sel) {
    store.record_event(id, "test/status", &json!({}), sel, |d| d.agent.status = "working".into()).unwrap();
}

/// A change reads from rows the Turns memory lacks, and memory then keeps
/// them (`change_locked`). An Item still in progress comes back whole, so
/// output that streams on extends what it printed, not the preview of it.
/// Here: an Agent not in memory, by `Sel::Open` and by `Sel::Named`.
fn change_on_an_agent_not_in_memory(sel: Sel) {
    let (_dir, store) = lab();
    let mut d = detail("a");
    d.turns = vec![json!({"id":"t","status":"inProgress","items":[running(&printed())]})];
    store.insert(&d).unwrap();
    assert!(store.peek("a", |_| ()).is_none(), "not in memory");
    status_change(&store, "a", sel);
    delta_to_run(&store, "a", "tail\n");
    assert_eq!(run_output(&store, "a"), format!("{}tail\n", printed()));
}

#[test]
fn a_change_on_an_agent_not_in_memory_keeps_running_output_whole() {
    change_on_an_agent_not_in_memory(Sel::Open);
}

#[test]
fn a_named_change_on_an_agent_not_in_memory_keeps_running_output_whole() {
    change_on_an_agent_not_in_memory(Sel::Named(vec!["t".into()]));
}

/// The same for a Turn memory holds with gaps, which a change reads whole
/// from its rows: 4000 ended Items of 2 KiB before the running one.
#[test]
fn a_change_beside_gaps_keeps_running_output_whole() {
    let (_dir, store) = lab();
    let mut d = detail("a");
    let mut items: Vec<Value> = (0..4000).map(|n| json!({"id":format!("c{n}"),"type":"commandExecution","status":"completed",
        "command":"make","aggregatedOutput":"o".repeat(2048)})).collect();
    items.push(running(&printed()));
    d.turns = vec![json!({"id":"t","status":"inProgress","items":items})];
    store.insert(&d).unwrap();
    delta_to_run(&store, "a", "more\n");
    assert!(store.peek("a", |d| d.turns[0]["items"].as_array().unwrap().iter().any(|i| record_rows::gap_of(i).is_some())).unwrap());
    status_change(&store, "a", Sel::Open);
    delta_to_run(&store, "a", "tail\n");
    assert_eq!(run_output(&store, "a"), format!("{}more\ntail\n", printed()));
}

/// The same for output whose start streamed out to chunk rows, read by a
/// Core reopened on the rows: the start stays noted, in its chunks.
#[test]
fn a_change_after_a_reopen_keeps_spilled_running_output_whole() {
    let (dir, store) = lab();
    let mut d = detail("a");
    d.turns = vec![json!({"id":"t","status":"inProgress","items":[running("")]})];
    store.insert(&d).unwrap();
    let part = "s".repeat(256 << 10);
    for _ in 0..5 {
        delta_to_run(&store, "a", &part);
    }
    assert!(store.peek("a", |d| d.turns[0]["items"][0][record_rows::SPILLED].is_object()).unwrap());
    assert!(store.flush().failed.is_empty());
    drop(store);
    let store = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    status_change(&store, "a", Sel::Open);
    delta_to_run(&store, "a", "tail\n");
    assert_eq!(run_output(&store, "a"), format!("{}tail\n", part.repeat(5)));
}

#[test]
fn receipts_are_read_when_an_event_needs_them_and_never_held() {
    let (_dir, store) = lab();
    let mut d = detail("a");
    d.message_receipts = (0..50).map(|n| serde_json::from_value(json!({"input":{"clientMessageId":format!("c{n}"),
        "text":"x".repeat(10_000)},"status":if n == 49 { "sending" } else { "accepted" },"turnId":"t"})).unwrap()).collect();
    store.insert(&d).unwrap();
    stream(&store, "a", "item/agentMessage/delta", &json!({"turnId":"t","itemId":"reply","delta":"x"}));
    assert!(store.peek("a", |d| d.message_receipts.is_empty()).unwrap());
    assert!(store.update_readiness("a").unwrap().1.sending);
    // The native user message with its client ID accepts its receipt.
    stream(&store, "a", "item/started", &json!({"turnId":"t","item":{"id":"u","type":"userMessage","clientId":"c49",
        "content":[{"type":"text","text":"x"}]}}));
    assert_eq!(store.receipt("a", "c49").unwrap().unwrap().status, "accepted");
    assert!(store.peek("a", |d| d.message_receipts.is_empty()).unwrap());
    assert!(!store.update_readiness("a").unwrap().1.sending);
}

/// A snapshot merge's selection (`Sel::Named`) reads the Turns it names
/// whole and a long newest Turn it does not name as the Agent holds it; a
/// change through it keeps that Turn's Items that stayed in their rows.
#[test]
fn a_named_selection_reads_whole_only_the_turns_it_names() {
    let (_dir, store) = lab();
    let mut d = detail("a");
    // 4000 ended Items of 2 KiB in the newest Turn: some 8 MiB.
    let items: Vec<Value> = (0..4000).map(|n| json!({"id":format!("c{n}"),"type":"commandExecution","status":"completed",
        "command":"make","aggregatedOutput":"o".repeat(2048)})).collect();
    d.turns = vec![json!({"id":"old","status":"completed","items":[{"id":"u","type":"userMessage","content":[]}]}),
        json!({"id":"t","status":"completed","items":items})];
    store.insert(&d).unwrap();
    let size = |d: &AgentDetail| serde_json::to_vec(&d.turns).unwrap().len();
    let held = store.view("a", Sel::Named(vec![])).unwrap();
    assert_eq!(held.turns.len(), 1);
    assert!(size(&held) < HOT_ITEMS + (64 << 10), "{}", size(&held));
    let named = store.view("a", Sel::Named(vec!["t".into()])).unwrap();
    assert_eq!(named.turns[0]["items"].as_array().unwrap().len(), 4000);
    store.record_event("a", "test/merged", &json!({}), Sel::Named(vec!["old".into()]), |d| {
        assert_eq!(d.turns.len(), 2);
        assert!(serde_json::to_vec(&d.turns[1]).unwrap().len() < HOT_ITEMS + (64 << 10));
        d.agent.connection_state = "connected".into();
    }).unwrap();
    let after = store.detail("a").unwrap();
    assert_eq!(after.agent.connection_state, "connected");
    let items = after.turns[1]["items"].as_array().unwrap();
    assert_eq!(items.len(), 4000);
    assert_eq!(items[1234]["aggregatedOutput"], "o".repeat(2048));
}

/// A Turn started and completed next to a long one (`record_applied` of
/// events that name their Turn) leaves every Item of the long Turn as it was.
#[test]
fn a_turn_beside_a_long_one_leaves_its_items_as_they_were() {
    let (_dir, store) = lab();
    let mut d = detail("a");
    let items: Vec<Value> = (0..4000).map(|n| json!({"id":format!("c{n}"),"type":"commandExecution","status":"completed",
        "command":"make","aggregatedOutput":"o".repeat(2048)})).collect();
    d.agent.status = "idle".into();
    d.turns = vec![json!({"id":"long","status":"completed","items":items})];
    store.insert(&d).unwrap();
    store.record_applied("a", "turn/accepted", "turn/started", &json!({"turn":{"id":"next","status":"inProgress","items":[]}})).unwrap();
    store.record_applied("a", "turn/completed", "turn/completed", &json!({"turn":{"id":"next","status":"completed",
        "items":[{"id":"m","type":"agentMessage","text":"done"}]}})).unwrap();
    let after = store.detail("a").unwrap();
    assert_eq!(after.turns.len(), 2);
    assert_eq!(after.turns[0]["items"], d.turns[0]["items"]);
    assert_eq!(after.turns[1]["status"], "completed");
    assert_eq!(after.turns[1]["items"][0]["text"], "done");
    assert_eq!(after.agent.status, "idle");
}

/// A Workspace an earlier Core wrote is refused before anything is written
/// to it: its file, schema version and journal mode stay as they were
/// (docs/adr/0002-session-store-new-data-directory.md).
#[test]
fn an_earlier_cores_workspace_is_refused_as_it_was() {
    let parent = concat!(env!("CARGO_MANIFEST_DIR"), "/../target");
    std::fs::create_dir_all(parent).unwrap();
    let dir = tempfile::tempdir_in(parent).unwrap();
    // An earlier schema: a rollback journal, version 1, Agents as whole rows.
    let older = dir.path().join("older.sqlite");
    Connection::open(&older).unwrap().execute_batch("CREATE TABLE agents(id TEXT PRIMARY KEY, data TEXT NOT NULL);
        PRAGMA user_version=1; INSERT INTO agents VALUES('a','{}');").unwrap();
    // The Core before this store's: WAL, version 2, its tables, no store mark.
    let earlier = dir.path().join("earlier.sqlite");
    Connection::open(&earlier).unwrap().execute_batch("PRAGMA journal_mode=WAL;
        CREATE TABLE agents(id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE workspace_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL); PRAGMA user_version=2;
        INSERT INTO agents VALUES('a','{}'); PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
    for (path, version, mode) in [(&older, 1, "delete"), (&earlier, 2, "wal")] {
        let before = std::fs::read(path).unwrap();
        let error = Store::open(path).err().expect("an earlier Core's Workspace is refused");
        assert!(format!("{error:#}").contains("旧版会话存储"), "{error:#}");
        assert_eq!(std::fs::read(path).unwrap(), before, "{} unchanged", path.display());
        let wal = std::path::PathBuf::from(format!("{}-wal", path.display()));
        assert!(std::fs::metadata(&wal).map_or(true, |m| m.len() == 0), "nothing written to {}", wal.display());
        let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        assert_eq!(db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0)).unwrap(), version);
        assert_eq!(db.query_row("PRAGMA journal_mode", [], |r| r.get::<_, String>(0)).unwrap(), mode);
    }
}

/// A rewind's archive of Turns of which the first is not stored is still
/// one JSON document, with the Turns that are.
#[test]
fn an_archive_whose_first_turn_is_not_stored_is_valid_json() {
    let (_dir, store) = lab();
    let mut d = detail("a");
    d.turns = vec![json!({"id":"t1","status":"completed","items":[{"id":"m","type":"agentMessage","text":"kept"}]})];
    store.insert(&d).unwrap();
    let archive = store.archive("a", &["gone".into(), "t1".into()], 1 << 20).unwrap().unwrap();
    let parsed: Value = serde_json::from_str(&archive).unwrap();
    assert_eq!(parsed["turns"].as_array().unwrap().len(), 1);
    assert_eq!(parsed["turns"][0]["items"][0]["text"], "kept");
}

/// A change through `Sel::Named` that removes an Item before a gap of a Turn
/// it holds leaves the gap where the write moved its rows (memory keeps the
/// slice `trim_hot` rebuilt, each gap at its place in the array): an event
/// that then reaches an Item in the gap finds that Item, and every Item stays
/// in its place.
#[test]
fn a_change_beside_a_gap_leaves_the_gap_where_its_rows_are() {
    let (_dir, store) = lab();
    let mut d = detail("a");
    let mut items = vec![json!({"id":"u","type":"userMessage","content":[{"type":"text","text":"go"}]})];
    items.extend((0..4000).map(|n| json!({"id":format!("c{n}"),"type":"commandExecution","status":"completed",
        "command":"make","aggregatedOutput":"o".repeat(2048)})));
    d.turns = vec![json!({"id":"t","status":"inProgress","items":items})];
    store.insert(&d).unwrap();
    // Active, the long open Turn held with gaps.
    stream(&store, "a", "item/agentMessage/delta", &json!({"turnId":"t","itemId":"reply","delta":"x"}));
    assert!(store.peek("a", |d| d.turns[0]["items"].as_array().unwrap().iter().any(|i| record_rows::gap_of(i).is_some())).unwrap());
    store.record_event("a", "test/removed", &json!({}), Sel::Named(vec![]), |d| {
        let items = d.turns[0]["items"].as_array_mut().unwrap();
        assert_eq!(items[0]["id"], "u");
        items.remove(0);
    }).unwrap();
    stream(&store, "a", "item/completed", &json!({"turnId":"t","item":{"id":"c5","type":"commandExecution",
        "status":"completed","command":"make","aggregatedOutput":"edited"}}));
    let row = store.detail("a").unwrap();
    let items = row.turns[0]["items"].as_array().unwrap();
    assert_eq!(items.len(), 4001, "the 4000 commands and the reply");
    for (n, item) in items.iter().take(4000).enumerate() {
        assert_eq!(item["id"], format!("c{n}"));
    }
    assert_eq!(items[5]["aggregatedOutput"], "edited");
    assert_eq!(items[4000]["id"], "reply");
}

/// SQLite's plan for `sql` as Core runs it (never ANALYZEd), step by step.
fn plan(store: &Store, sql: &str, params: impl rusqlite::Params) -> Vec<String> {
    store.db.read().unwrap().prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap()
        .query_map(params, |r| r.get::<_, String>(3)).unwrap().map(Result::unwrap).collect()
}

/// Every event recounts its Agent's unread rows while holding the writer:
/// through their own index, never every journal row since the review (YN-198).
#[test]
fn unread_rows_are_counted_through_their_own_index() {
    let (_dir, store) = lab();
    let plan = plan(&store, UNREAD, params!["a", 0]);
    assert!(plan.iter().any(|step| step.contains("INDEX journal_unread")), "{plan:?}");
}

/// A Workspace an earlier Core wrote has neither index of YN-198: the first
/// open builds both, and the next finds them.
#[test]
fn a_workspace_from_before_its_indexes_gets_them_when_opened() {
    let (dir, store) = lab();
    drop(store);
    let path = dir.path().join("workspace.sqlite");
    Connection::open(&path).unwrap().execute_batch("DROP INDEX journal_unread; DROP INDEX local_jobs_reserved").unwrap();
    let indexes = |store: &Store| -> i64 {
        store.db.read().unwrap().query_row("SELECT COUNT(*) FROM sqlite_schema WHERE type='index'
            AND name IN ('journal_unread','local_jobs_reserved')", [], |r| r.get(0)).unwrap()
    };
    let store = Store::open(&path).unwrap();
    assert_eq!(indexes(&store), 2);
    drop(store);
    assert_eq!(indexes(&Store::open(&path).unwrap()), 2);
}
