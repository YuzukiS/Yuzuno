use super::*;
use crate::routing_launch::RuntimeProfile;

fn store() -> (tempfile::TempDir, Store) {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    (dir, store)
}

fn agent(id: &str, machine: Option<Value>) -> Agent {
    let mut value = json!({
        "id":id,"name":format!("Agent {id}"),"goal":"test","cwd":"/work","model":"opus","color":"sage",
        "harness":"claude","threadId":null,"status":"idle","createdAt":"now","updatedAt":"now",
        "unreadCount":0,"pendingCount":0,"lastMessage":null,"lastSeq":0,"reviewedSeq":0,"error":null,"connectionState":"connected"
    });
    if let Some(machine) = machine {
        value["remote"] = json!({"machine": machine, "runtime": null});
    }
    serde_json::from_value(value).unwrap()
}

fn mac(contained: bool) -> Value {
    json!({"id":"mac","name":"Mac mini","target":"lab-mac","codex":"codex","defaultCwd":"/work",
        "dataRoot":"~/.yuzuno-lab","contained":contained})
}

fn failed(id: &str) -> Value {
    json!({"id":id,"status":"failed","_yuzunoStartedAt":1_000,
        "error":{"message":"Failed to authenticate: OAuth session expired","kind":KIND,"machineId":"local"}})
}

fn completed(id: &str, started: i64) -> Value {
    json!({"id":id,"status":"completed","_yuzunoStartedAt":started,"error":null})
}

fn failure_of(store: &Store, machine: &str, scope: &str) -> Option<Failure> {
    store.claude_sign_in().unwrap().get(&(machine.to_owned(), scope.to_owned())).and_then(|facts| facts.failure.clone())
}

/// A sign-in failure is kept per machine and scope; only a Turn of that same
/// scope that started after it and completed clears it. Another scope's
/// success, an earlier Turn's late completion or a plain failure do not.
#[test]
fn a_failure_clears_only_with_a_later_turn_of_its_own_scope() {
    let (_dir, store) = store();
    let local = agent("a", None);
    assert!(observe_end(&store, &local, &failed("t1")));
    let kept = failure_of(&store, "local", "login").expect("kept");
    assert_eq!((kept.agent_id.as_str(), kept.agent_name.as_str(), kept.turn_id.as_str()), ("a", "Agent a", "t1"));
    let at = chrono::DateTime::parse_from_rfc3339(&kept.at).unwrap().timestamp_millis();

    // A Turn that started before the failure, ending now, says nothing of the login since.
    assert!(!observe_end(&store, &local, &completed("t0", at - 1)));
    // A plain failure neither records nor clears.
    assert!(!observe_end(&store, &local, &json!({"id":"t2","status":"failed","_yuzunoStartedAt":at + 5,"error":{"message":"rate limited"}})));
    // An executor on a claude-swap account is not the host's login.
    let routed = agent("r", None);
    store.db.write().unwrap().execute("INSERT INTO agents(id,data) VALUES('r','{}')", []).unwrap();
    store.set_runtime_profile("r", Some(&RuntimeProfile::ClaudeAccount { fingerprint: "3f2a".into() })).unwrap();
    assert_eq!(agent_scope(&store, &routed).unwrap(), ("local".into(), "cswap:3f2a".into()));
    assert!(!observe_end(&store, &routed, &completed("t3", at + 10)));
    assert!(failure_of(&store, "local", "login").is_some());
    // Another Agent of the same scope, started after it, completing: cleared.
    let other = agent("b", None);
    assert!(observe_end(&store, &other, &completed("t4", at + 20)));
    assert!(failure_of(&store, "local", "login").is_none());
    assert!(store.claude_sign_in().unwrap().is_empty(), "an empty scope leaves no row");
}

/// An SSH machine's contained folders are a scope of their own, by the
/// Agent's own copy of the machine; a newer failure is not replaced by an older.
#[test]
fn an_ssh_agents_scope_is_its_machines_login_or_its_contained_root() {
    let (_dir, store) = store();
    let plain = agent("p", Some(mac(false)));
    let boxed = agent("c", Some(mac(true)));
    assert_eq!(agent_scope(&store, &plain).unwrap(), ("mac".into(), "login".into()));
    assert_eq!(agent_scope(&store, &boxed).unwrap(), ("mac".into(), "contained:~/.yuzuno-lab".into()));
    observe_end(&store, &boxed, &failed("t1"));
    assert!(failure_of(&store, "mac", "contained:~/.yuzuno-lab").is_some());
    assert!(failure_of(&store, "mac", "login").is_none());
    let newer = Failure { at: "2099-01-01T00:00:00.000Z".into(), turn_id: "t9".into(), ..Default::default() };
    assert!(store.record_sign_in_failure("mac", "login", newer.clone()).unwrap());
    let older = Failure { at: "2001-01-01T00:00:00.000Z".into(), turn_id: "t8".into(), ..Default::default() };
    assert!(!store.record_sign_in_failure("mac", "login", older).unwrap());
    assert_eq!(failure_of(&store, "mac", "login"), Some(newer));
}

/// The plan an Agent's session reported is kept for its scope, with when and
/// whose; a report without one changes nothing. A failure's words are cut.
#[test]
fn a_reported_plan_is_kept_for_its_scope_and_a_failures_words_are_bounded() {
    let (_dir, store) = store();
    let local = agent("a", None);
    observe_start(&store, &local, &json!({"account":{"subscriptionType":"max","email":"someone@example.com"}}));
    observe_start(&store, &agent("k", Some(mac(false))), &json!({"account":{}}));
    let facts = store.claude_sign_in().unwrap();
    let plan = facts[&("local".to_owned(), "login".to_owned())].plan.clone().unwrap();
    assert_eq!((plan.value.as_str(), plan.agent_id.as_str()), ("max", "a"));
    assert!(!facts.contains_key(&("mac".to_owned(), "login".to_owned())));
    assert!(!serde_json::to_string(&facts[&("local".to_owned(), "login".to_owned())]).unwrap().contains("example.com"));
    let mut long = failed("t1");
    long["error"]["message"] = "x".repeat(2_000).into();
    observe_end(&store, &local, &long);
    assert_eq!(failure_of(&store, "local", "login").unwrap().message.chars().count(), 500);
}

/// The Machines page's view of a machine: its current scope's facts, and its
/// account's week as routing last read it, or none read.
#[test]
fn a_machines_view_is_its_current_scope_and_its_read_week() {
    let now = chrono::Utc::now();
    let fresh = (now - chrono::Duration::seconds(30)).to_rfc3339();
    let old = (now - chrono::Duration::hours(2)).to_rfc3339();
    let mut facts = HashMap::new();
    facts.insert(("local".to_owned(), "login".to_owned()), ScopeFacts {
        failure: Some(Failure { at: fresh.clone(), agent_name: "Agent a".into(), ..Default::default() }), plan: None });
    facts.insert(("mac".to_owned(), "login".to_owned()), ScopeFacts {
        plan: Some(Plan { value: "pro".into(), at: fresh.clone(), ..Default::default() }), failure: None });
    let kept = vec![
        ("cswap".to_owned(), json!({"accounts":[{"number":1,"fingerprint":"aa","active":false,"week":{"leftPct":10}},
            {"number":2,"fingerprint":"bb","active":true,"week":{"leftPct":64,"resetsAt":"2026-12-18T09:00:00Z"}}]}), fresh.clone()),
        ("machine:mac".to_owned(), json!({"claude":{"week":{"leftPct":21},"source":"cswap"}}), old.clone()),
    ];
    let local = machine_view("local", None, &facts, &kept, now);
    assert_eq!(local["scope"], "login");
    assert_eq!(local["failure"]["agentName"], "Agent a");
    assert_eq!(local["quota"]["account"], json!({"number":2,"fingerprint":"bb"}));
    assert_eq!((local["quota"]["week"]["leftPct"].clone(), local["quota"]["stale"].clone()), (json!(64), json!(false)));

    let machine: RemoteMachine = serde_json::from_value(mac(false)).unwrap();
    let ssh = machine_view("mac", Some(&machine), &facts, &kept, now);
    assert_eq!((ssh["plan"]["value"].clone(), ssh["failure"].clone()), (json!("pro"), Value::Null));
    assert_eq!((ssh["quota"]["week"]["leftPct"].clone(), ssh["quota"]["stale"].clone()), (json!(21), json!(true)));
    // Contained now: its own scope, whose facts are none yet.
    let boxed: RemoteMachine = serde_json::from_value(mac(true)).unwrap();
    let contained = machine_view("mac", Some(&boxed), &facts, &kept, now);
    assert_eq!((contained["scope"].clone(), contained["plan"].clone()), (json!("contained:~/.yuzuno-lab"), Value::Null));
    // The host's other scopes Core saw, each with its own facts; a
    // claude-swap account's own week, a routing key's none.
    assert_eq!(local["others"], json!([]));
    facts.insert(("local".to_owned(), "cswap:aa".to_owned()), ScopeFacts {
        failure: Some(Failure { at: fresh.clone(), turn_id: "t-9".into(), ..Default::default() }), plan: None });
    facts.insert(("local".to_owned(), "key:anthropic".to_owned()), ScopeFacts {
        plan: Some(Plan { value: "max".into(), at: fresh.clone(), ..Default::default() }), failure: None });
    facts.insert(("mac".to_owned(), "contained:~/.old-root".to_owned()), ScopeFacts {
        plan: Some(Plan { value: "pro".into(), at: old.clone(), ..Default::default() }), failure: None });
    let local = machine_view("local", None, &facts, &kept, now);
    let others = local["others"].as_array().unwrap();
    assert_eq!(others.iter().map(|o| o["scope"].as_str().unwrap()).collect::<Vec<_>>(), ["cswap:aa", "key:anthropic"]);
    assert_eq!((others[0]["failure"]["turnId"].clone(), others[0]["quota"]["week"]["leftPct"].clone()), (json!("t-9"), json!(10)));
    assert_eq!(others[1]["quota"], Value::Null);
    // Contained now, its earlier scope is one of the others.
    let earlier = machine_view("mac", Some(&boxed), &facts, &kept, now);
    assert_eq!((earlier["others"][0]["scope"].clone(), earlier["others"][1]["scope"].clone()), (json!("contained:~/.old-root"), json!("login")));
    assert_eq!(earlier["others"][1]["quota"], Value::Null);
    // Nothing read: no quota, not a made-up one.
    assert_eq!(machine_view("local", None, &facts, &[], now)["quota"], Value::Null);
    let none_active = vec![("cswap".to_owned(), json!({"accounts":[{"number":1,"fingerprint":"aa","active":false}]}), fresh)];
    assert_eq!(machine_view("local", None, &facts, &none_active, now)["quota"]["unknown"]["code"], "noActiveAccount");
}

/// A machine's new destination, or its removal, forgets what was seen of
/// the host it reached; another change of its settings keeps it.
#[test]
fn a_machines_new_destination_or_removal_forgets_its_sign_in() {
    let (_dir, store) = store();
    let machine: RemoteMachine = serde_json::from_value(mac(false)).unwrap();
    store.add_machine(&machine).unwrap();
    let seen = Failure { at: "2026-12-16T00:00:00.000Z".into(), ..Default::default() };
    store.record_sign_in_failure("mac", "login", seen.clone()).unwrap();
    store.update_machine(&RemoteMachine { name: "Mac mini 2".into(), ..machine.clone() }).unwrap();
    assert!(failure_of(&store, "mac", "login").is_some());
    store.update_machine(&RemoteMachine { target: "lab-mac-2".into(), ..machine.clone() }).unwrap();
    assert!(failure_of(&store, "mac", "login").is_none());
    store.record_sign_in_failure("mac", "login", seen).unwrap();
    store.remove_machine("mac").unwrap();
    assert!(store.claude_sign_in().unwrap().is_empty());
}
