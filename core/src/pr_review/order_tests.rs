//! The review order (YN-291): how it is stored and checked, which scope a
//! task's reviews follow, that a Workspace without one behaves as before, and
//! its routes. Synthetic candidates in a temporary Workspace; no account,
//! credential or model.
use super::*;
use crate::pr_review::{route, settings::{self, Settings, Spec}, tests::review_lab::{self, lab, Lab}};
use axum::{body::{to_bytes, Body}, http::Request};
use tower::ServiceExt;

fn draft(enabled: bool, items: &[(&str, bool)]) -> Draft {
    Draft { enabled, auto_fallback: false, items: items.iter().map(|(id, on)| Item { id: (*id).into(), enabled: *on }).collect() }
}

#[test]
fn an_order_is_saved_whole_against_its_version() {
    let lab = lab();
    let mut db = lab.ws.store.db.write().unwrap();
    assert!(read_at(&db, KEY).unwrap().is_none());
    let first = save(&mut db, KEY, 0, draft(true, &[("c-claude", true)])).unwrap().unwrap();
    assert_eq!((first.version, first.enabled), (1, true));
    assert!(first.updated_at.is_some());
    // Saved against a version that is no longer the stored one: what is stored, nothing saved.
    let stale = save(&mut db, KEY, 0, draft(false, &[])).unwrap().unwrap_err().unwrap();
    assert_eq!(stale, first);
    let second = save(&mut db, KEY, 1, draft(false, &[("c-claude", false), ("c-codex", true)])).unwrap().unwrap();
    assert_eq!(second.version, 2);
    assert_eq!(read_at(&db, KEY).unwrap().unwrap(), second);
    // A project's is its own key.
    assert!(read_at(&db, &project_key("p1")).unwrap().is_none());
    clear(&db, KEY).unwrap();
    assert!(read_at(&db, KEY).unwrap().is_none());
    // A save names only what it knows.
    assert!(serde_json::from_value::<Draft>(json!({"enabled": true, "autoFallback": false, "items": [], "harness": "claude"})).is_err());
    assert!(serde_json::from_value::<Draft>(json!({"enabled": true, "items": []})).is_err(), "autoFallback is said, not assumed");
}

#[test]
fn a_draft_lists_each_reviewing_candidate_once_and_at_most_as_many_as_routing() {
    let policy = json!({"candidates": [review_lab::claude("c-claude", "Claude"), review_lab::codex("c-codex", "Codex"),
        {"id": "c-pool", "harness": "claude", "model": "opus", "credential": {"kind": "pool", "manager": "cswap", "accounts": "all"}},
        {"id": "c-later", "harness": "claude", "model": "opus", "credential": {"kind": "later"}}]});
    assert_eq!(check(&draft(true, &[("c-claude", true), ("c-codex", false)]), &policy), Ok(()));
    assert_eq!(check(&draft(false, &[]), &policy), Ok(()));
    let (path, error) = check(&draft(true, &[("c-claude", true), ("c-claude", false)]), &policy).unwrap_err();
    assert_eq!(path, "items[1].id");
    assert!(error.contains("twice"), "{error}");
    let (path, error) = check(&draft(true, &[("c-codex", true), ("c-gone", true)]), &policy).unwrap_err();
    assert_eq!(path, "items[1].id");
    assert!(error.contains("No routing candidate"), "{error}");
    let (path, error) = check(&draft(true, &[("c-pool", true)]), &policy).unwrap_err();
    assert_eq!(path, "items[0].id");
    assert!(error.contains("claude-swap"), "{error}");
    // One that can't review now, but may later, can be listed.
    assert_eq!(check(&draft(true, &[("c-later", true)]), &policy), Ok(()));
    let many: Vec<(String, bool)> = (0..=crate::routing_policy::MAX_CANDIDATES).map(|n| (format!("c-{n}"), true)).collect();
    let many: Vec<(&str, bool)> = many.iter().map(|(id, on)| (id.as_str(), *on)).collect();
    assert_eq!(check(&draft(true, &many), &policy).unwrap_err().0, "items");
}

fn spec(lab: &Lab) -> (String, &'static str) {
    let db = lab.ws.store.db.read().unwrap();
    let task = crate::collaboration_store::task_key(&db, &lab.task).unwrap().0;
    match settings::resolve_spec(&db, &task).unwrap() {
        Spec::Fixed(s, source) => (format!("fixed {} {}", s.harness, s.model), source),
        Spec::Order(o, source) => (format!("order v{}", o.version), source),
    }
}

/// The project's order while on, the project's fixed reviewer, the
/// Workspace's order while on, the Workspace's fixed reviewer, the built-in.
#[test]
fn a_tasks_reviews_follow_the_first_of_five_scopes_that_has_one() {
    let lab = lab();
    let fixed = |model: &str| Settings { harness: "claude".into(), model: model.into() };
    assert_eq!(spec(&lab), (format!("fixed codex {}", super::super::MODEL), "builtin"));
    lab.ws.store.save_review_settings(&fixed("workspace-choice")).unwrap();
    assert_eq!(spec(&lab), ("fixed claude workspace-choice".into(), "workspace"));
    lab.order(KEY, false, false, &[("c-codex", true)]);
    assert_eq!(spec(&lab), ("fixed claude workspace-choice".into(), "workspace"), "an order that is off is not used");
    lab.order(KEY, true, false, &[("c-codex", true)]);
    assert_eq!(spec(&lab), ("order v2".into(), "workspace"));
    // In a project: it inherits the Workspace's until it has its own.
    let project = lab.project("Reviewed");
    assert_eq!(spec(&lab), ("order v2".into(), "workspace"));
    lab.ws.store.save_project_review_settings(&project, &fixed("project-choice")).unwrap();
    assert_eq!(spec(&lab), ("fixed claude project-choice".into(), "project"), "a project's fixed reviewer over the Workspace's order");
    lab.order(&project_key(&project), false, false, &[("c-claude", true)]);
    assert_eq!(spec(&lab), ("fixed claude project-choice".into(), "project"));
    lab.order(&project_key(&project), true, false, &[("c-claude", true)]);
    assert_eq!(spec(&lab), ("order v2".into(), "project"));
    // Another project's order changes nothing here.
    let other = lab.ws.store.create_project("Other", Default::default()).unwrap().id;
    lab.order(&project_key(&other), true, false, &[]);
    assert_eq!(spec(&lab), ("order v2".into(), "project"));
    // Inherit again: both of the project's own removed.
    clear(&lab.ws.store.db.write().unwrap(), &project_key(&project)).unwrap();
    assert_eq!(spec(&lab), ("fixed claude project-choice".into(), "project"));
    lab.ws.store.clear_project_review_settings(&project).unwrap();
    assert_eq!(spec(&lab), ("order v2".into(), "workspace"));
    // A deleted project's order goes with it.
    lab.order(&project_key(&other), true, false, &[]);
    lab.ws.store.delete_project(&other).unwrap();
    assert!(read_at(&lab.ws.store.db.read().unwrap(), &project_key(&other)).unwrap().is_none());
}

/// Without a review order anywhere, everything reads as it did before: the
/// fixed keys, the review list, a delivery's settings and a new round.
#[test]
fn a_workspace_without_an_order_reviews_as_before() {
    let lab = lab();
    let db_task = crate::collaboration_store::task_key(&lab.ws.store.db.read().unwrap(), &lab.task).unwrap().0;
    for saved in [None, Some(Settings { harness: "claude".into(), model: "opus".into() })] {
        if let Some(saved) = &saved {
            lab.ws.store.save_review_settings(saved).unwrap();
        }
        let db = lab.ws.store.db.read().unwrap();
        let (old, source) = settings::resolve(&db, &db_task).unwrap();
        let Spec::Fixed(now, now_source) = settings::resolve_spec(&db, &db_task).unwrap() else { panic!("an order nobody saved") };
        assert_eq!((now.harness.as_str(), now.model.as_str(), now_source), (old.harness.as_str(), old.model.as_str(), source));
        assert_eq!(settings::resolve_spec(&db, &db_task).unwrap().delivery_value().unwrap(), serde_json::to_value(&old).unwrap());
        drop(db);
        let listed = lab.ws.store.list_pr_reviews(&lab.task, None).unwrap()["settings"].clone();
        assert_eq!(listed, settings::sourced(old.clone(), source).unwrap());
        let delivery = lab.ws.store.collaboration_call(None, "delivery_get", json!({"taskId": lab.task})).unwrap()["settings"].clone();
        assert_eq!(delivery, serde_json::to_value(&old).unwrap());
    }
    // A round of a fixed reviewer has no route and no attempts.
    let (run, _) = lab.ws.store.create_pr_review(None, &review_lab::start(&lab.task, "fixed"), "fixed").unwrap();
    assert!(run.get("reviewRoute").is_none() && run.get("attempts").is_none(), "{run}");
    assert_eq!((run["requestedHarness"].as_str(), run["requestedModel"].as_str()), (Some("claude"), Some("opus")));
    // Saving an order leaves the fixed reviewer's own key as it was, which an older Core reads.
    let before: String = lab.ws.store.db.read().unwrap().query_row("SELECT value FROM workspace_meta WHERE key=?1", [settings::KEY], |r| r.get(0)).unwrap();
    lab.order(KEY, true, true, &[("c-codex", true)]);
    let after: String = lab.ws.store.db.read().unwrap().query_row("SELECT value FROM workspace_meta WHERE key=?1", [settings::KEY], |r| r.get(0)).unwrap();
    assert_eq!(before, after);
    assert!(serde_json::from_str::<Settings>(&after).is_ok());
    // Turned off again: the fixed reviewer, as before.
    lab.order(KEY, false, true, &[("c-codex", true)]);
    assert_eq!(spec(&lab), ("fixed claude opus".into(), "workspace"));
}

async fn chosen(lab: &Lab) -> route::Choice {
    let order = read_at(&lab.ws.store.db.read().unwrap(), KEY).unwrap().unwrap();
    route::choose(&lab.ws, &order, "workspace", &[]).await.unwrap()
}

#[tokio::test]
async fn a_round_is_created_with_the_reviewer_its_order_chose_and_keeps_it() {
    let lab = lab();
    lab.policy(vec![review_lab::claude("c-claude", "Claude Opus"), review_lab::codex("c-codex", "Codex Sol")]);
    lab.order(KEY, true, true, &[("c-codex", true), ("c-claude", true)]);
    // A round of an order needs its choice, and a fixed reviewer's none.
    let error = lab.ws.store.create_pr_review(None, &review_lab::start(&lab.task, "no-choice"), "x").err().unwrap().to_string();
    assert!(error.contains("changed while the round was being set up") && error.contains("No review was started."), "{error}");
    let choice = chosen(&lab).await;
    let (run, created) = lab.ws.store.create_pr_review_with(None, &review_lab::start(&lab.task, "first"), "r1", Some(&choice)).unwrap();
    assert!(created);
    assert_eq!((run["requestedHarness"].as_str(), run["requestedModel"].as_str()), (Some("codex"), Some(super::super::MODEL)));
    assert_eq!(run["reviewRoute"]["orderVersion"], 1);
    assert_eq!(run["reviewRoute"]["autoFallback"], true);
    assert_eq!(run["attempts"].as_array().unwrap().len(), 1);
    assert_eq!(run["attempts"][0]["candidateId"], "c-codex");
    let page = lab.ws.store.collaboration_call(None, "task_get", json!({"taskId": lab.task, "view": "activity", "limit": 200})).unwrap();
    assert!(page["activities"].as_array().unwrap().iter().filter_map(|a| a["body"].as_str())
        .any(|b| b.contains("Reviewer: Codex Sol (codex, ") && b.contains("from the workspace review order")), "{page}");
    // The same request again: the same round, though the order changed since.
    lab.order(KEY, true, true, &[("c-claude", true)]);
    let again = chosen(&lab).await;
    let (same, created) = lab.ws.store.create_pr_review_with(None, &review_lab::start(&lab.task, "first"), "r2", Some(&again)).unwrap();
    assert!(!created);
    assert_eq!((same["id"].as_str(), same["requestedHarness"].as_str()), (Some("r1"), Some("codex")));
    // A choice made from an order version no longer stored is refused.
    let mut end = run.clone();
    end["status"] = json!("cancelled");
    lab.ws.store.save_pr_review(&end, None).unwrap();
    lab.order(KEY, true, true, &[("c-codex", true)]);
    let error = lab.ws.store.create_pr_review_with(None, &review_lab::start(&lab.task, "stale"), "r3", Some(&again)).err().unwrap().to_string();
    assert!(error.contains("changed while the round was being set up"), "{error}");
    // Under a fixed reviewer a choice is refused as well.
    lab.order(KEY, false, true, &[("c-codex", true)]);
    let choice = route::Choice { chosen: again.chosen.clone(), route: again.route.clone() };
    assert!(lab.ws.store.create_pr_review_with(None, &review_lab::start(&lab.task, "fixed"), "r4", Some(&choice)).is_err());
}

#[tokio::test]
async fn a_restart_ends_a_round_of_an_order_as_unknown_and_keeps_its_attempts() {
    let lab = lab();
    lab.policy(vec![review_lab::codex("c-codex", "Codex Sol")]);
    lab.order(KEY, true, true, &[("c-codex", true)]);
    let choice = chosen(&lab).await;
    let (mut run, _) = lab.ws.store.create_pr_review_with(None, &review_lab::start(&lab.task, "first"), "r1", Some(&choice)).unwrap();
    run["status"] = json!("running");
    run["attempts"][0]["promptSentAt"] = json!("2026-12-01T23:07:21Z");
    lab.ws.store.save_pr_review(&run, None).unwrap();
    // Core stops: the Workspace gone, which a task still finishing holds a
    // moment longer, then a new Core opens the same data.
    let Lab { dir: _dir, ws, task } = lab;
    let path = ws.data_dir.join("workspace.sqlite");
    let gone = std::sync::Arc::downgrade(&ws.store);
    drop(ws);
    for _ in 0..500 {
        if gone.strong_count() == 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let store = crate::store::Store::open(&path).unwrap();
    store.recover_pr_reviews().unwrap();
    let after = store.pr_review_report(&task, "r1").unwrap();
    assert_eq!((after["status"].as_str(), after["conclusion"].as_str()), (Some("unknown"), Some("unknown")));
    assert_eq!(after["attempts"].as_array().unwrap().len(), 1, "never tried again after a restart");
    let attempt = &after["attempts"][0];
    assert_eq!((attempt["candidateId"].as_str(), attempt["outcome"].as_str(), attempt["shutDown"].as_bool()), (Some("c-codex"), Some("unknown"), Some(false)));
    assert_eq!((attempt["failure"]["class"].as_str(), attempt["failure"]["code"].as_str()), (Some("unclassified"), Some("unknown")));
    assert_eq!(attempt["takeover"], json!({"allowed": false, "why": "restart"}));
}

#[test]
fn a_delivery_does_not_take_a_review_order() {
    let lab = lab();
    lab.order(KEY, true, false, &[("c-codex", true)]);
    let settings = lab.ws.store.collaboration_call(None, "delivery_get", json!({"taskId": lab.task})).unwrap()["settings"].clone();
    assert_eq!((settings["mode"].as_str(), settings["source"].as_str(), settings["version"].as_i64()), (Some("order"), Some("workspace"), Some(1)));
    let agent: crate::model::AgentDetail = serde_json::from_value(json!({"agent": {"id": "owner", "name": "Owner", "cwd": lab.dir.path(), "model": "test",
        "color": "sage", "threadId": "native", "status": "idle", "createdAt": "now", "updatedAt": "now", "unreadCount": 0, "pendingCount": 0,
        "lastSeq": 0, "reviewedSeq": 0}, "turns": [], "pending": [], "artifacts": []})).unwrap();
    lab.ws.store.insert(&agent).unwrap();
    let version = lab.ws.store.collaboration_call(None, "task_get", json!({"taskId": lab.task})).unwrap()["task"]["version"].clone();
    lab.ws.store.collaboration_call(None, "task_update", json!({"requestId": "assign", "taskId": lab.task, "expectedVersion": version,
        "patch": {"assigneeAgentId": "owner"}})).unwrap();
    let enable = json!({"requestId": "enable", "taskId": lab.task, "linkId": "7:pull:1", "baseSha": review_lab::base(), "headSha": review_lab::head(),
        "settings": settings, "maxRounds": 2});
    let error = lab.ws.store.collaboration_call(None, "delivery_enable", enable).err().unwrap().to_string();
    assert!(error.contains("A review order isn't used for delivery flows yet") && error.contains("Nothing was authorized."), "{error}");
}

async fn call(app: &axum::Router, method: &str, uri: &str, body: Option<Value>, agent: bool) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri).header("x-yuzuno-client", "desktop").header("host", "127.0.0.1:4317")
        .header("content-type", "application/json");
    if agent {
        builder = builder.header("authorization", "Bearer an-agents-token");
    }
    let response = app.clone().oneshot(builder.body(body.map_or_else(Body::empty, |b| Body::from(b.to_string()))).unwrap()).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

#[tokio::test]
async fn the_users_page_reads_saves_and_removes_an_order_and_an_agent_cannot() {
    // Saving a Claude candidate checks its model against Claude's catalog: a
    // scripted bridge lists it (tests/fixtures/claude_models_bridge.mjs), so
    // no Claude Code starts and no login is read.
    struct Restore(Option<std::ffi::OsString>);
    impl Drop for Restore {
        fn drop(&mut self) {
            match &self.0 {
                Some(value) => std::env::set_var("YUZUNO_CLAUDE_BRIDGE", value),
                None => std::env::remove_var("YUZUNO_CLAUDE_BRIDGE"),
            }
        }
    }
    const FIXTURE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/claude_models_bridge.mjs");
    assert!(std::path::Path::new(FIXTURE).is_file(), "the scripted Claude bridge is missing: no catalog may be read without it");
    let _env = crate::claude::BRIDGE_ENV.lock().await;
    let _restore = Restore(std::env::var_os("YUZUNO_CLAUDE_BRIDGE"));
    std::env::set_var("YUZUNO_CLAUDE_BRIDGE", FIXTURE);
    let lab = lab();
    std::fs::write(lab.dir.path().join("models.json"), json!([{"value": "opus", "displayName": "Opus"}]).to_string()).unwrap();
    // Catalog reads so far: one folder start of the fixture each (a save
    // with a Claude item reads it before its version is compared).
    let reads = || std::fs::read_to_string(lab.dir.path().join("starts")).unwrap_or_default().lines().filter(|l| l.starts_with("folder ")).count();
    // The pool is off for execution, so the router's quota reader has no
    // claude-swap to read (routing_readings/quota.rs `needs` takes enabled
    // candidates only) and no cswap starts; a review order still refuses it
    // for what it is.
    lab.policy(vec![review_lab::codex("c-codex", "Codex Sol"), review_lab::claude("c-claude", "Claude Opus"),
        json!({"id": "c-pool", "label": "Pool", "enabled": false, "harness": "claude", "model": "opus",
            "credential": {"kind": "pool", "manager": "cswap", "accounts": "all"}, "conditions": []})]);
    let app = crate::server::router(lab.ws.clone(), lab.dir.path().join("assets"));
    let uri = "/api/routing/review-order";
    let (status, view) = call(&app, "GET", uri, None, false).await;
    assert_eq!(status, StatusCode::OK, "{view}");
    assert!(view["order"].is_null());
    assert_eq!(view["effective"], json!({"mode": "fixed", "source": "builtin"}));
    assert_eq!((view["policyVersion"].as_i64(), view["limits"]["items"].as_u64()), (Some(1), Some(crate::routing_policy::MAX_CANDIDATES as u64)));
    let states: Vec<(&str, &str)> = view["candidates"].as_array().unwrap().iter().map(|c| (c["id"].as_str().unwrap(), c["review"]["state"].as_str().unwrap())).collect();
    assert_eq!(states, vec![("c-codex", "usable"), ("c-claude", "usable"), ("c-pool", "blocked")]);
    assert_eq!(view["candidates"][2]["review"]["code"], "pool", "{view}");
    let body = json!({"expectedVersion": 0, "order": {"enabled": true, "autoFallback": true, "items": [{"id": "c-claude", "enabled": true}, {"id": "c-codex", "enabled": false}]}});
    for method in ["PUT", "DELETE"] {
        let (status, _) = call(&app, method, uri, Some(body.clone()), true).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method}: an Agent's credential is refused");
    }
    assert_eq!(reads(), 0, "a refused credential reads no catalog");
    let (status, saved) = call(&app, "PUT", uri, Some(body.clone()), false).await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!((saved["order"]["version"].as_i64(), saved["effective"]["mode"].as_str()), (Some(1), Some("order")));
    assert_eq!(reads(), 1, "the save read the catalog from the scripted bridge");
    let (status, conflict) = call(&app, "PUT", uri, Some(body.clone()), false).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(reads(), 2, "the conflicting save read it from the scripted bridge too, before its version was compared");
    assert_eq!((conflict["code"].as_str(), conflict["current"]["order"]["version"].as_i64()), (Some("version_conflict"), Some(1)));
    // Refused before anything is saved: a blocked candidate, an unknown field, a bad version.
    let pool = json!({"expectedVersion": 1, "order": {"enabled": true, "autoFallback": false, "items": [{"id": "c-pool", "enabled": true}]}});
    let (status, refused) = call(&app, "PUT", uri, Some(pool), false).await;
    assert_eq!((status, refused["code"].as_str(), refused["path"].as_str()), (StatusCode::BAD_REQUEST, Some("invalid"), Some("items[0].id")));
    assert!(refused["error"].as_str().unwrap().starts_with("c-pool: This version can't confirm this account's identity"), "refused as a pool: {refused}");
    let extra = json!({"expectedVersion": 1, "order": {"enabled": true, "autoFallback": false, "items": []}, "settings": {}});
    assert_eq!(call(&app, "PUT", uri, Some(extra), false).await.0, StatusCode::BAD_REQUEST);
    let negative = json!({"expectedVersion": -1, "order": {"enabled": true, "autoFallback": false, "items": []}});
    assert_eq!(call(&app, "PUT", uri, Some(negative), false).await.1["path"], "expectedVersion");
    assert_eq!(read_at(&lab.ws.store.db.read().unwrap(), KEY).unwrap().unwrap().version, 1);
    // What a new review would get now, and from a draft: read only.
    let (status, now) = call(&app, "POST", "/api/routing/review-evaluate", Some(json!({})), false).await;
    assert_eq!(status, StatusCode::OK, "{now}");
    assert_eq!((now["mode"].as_str(), now["source"].as_str(), now["chosen"].as_str()), (Some("order"), Some("workspace"), Some("c-claude")));
    let rows: Vec<&str> = now["candidates"].as_array().unwrap().iter().map(|r| r["state"].as_str().unwrap()).collect();
    assert_eq!(rows, vec!["chosen", "off"]);
    let draft = json!({"order": {"enabled": true, "autoFallback": false, "items": [{"id": "c-codex", "enabled": true}]}, "assume": {}});
    let (_, tried) = call(&app, "POST", "/api/routing/review-evaluate", Some(draft), false).await;
    assert_eq!((tried["chosen"].as_str(), tried["orderVersion"].as_i64()), (Some("c-codex"), Some(-1)), "{tried}");
    assert_eq!(read_at(&lab.ws.store.db.read().unwrap(), KEY).unwrap().unwrap().items[0].id, "c-claude", "a draft saves nothing");
    // A project: inherits, then its own, then removed.
    let project = lab.project("Reviewed");
    let project_uri = format!("/api/projects/{project}/review-order");
    let (_, inherited) = call(&app, "GET", &project_uri, None, false).await;
    assert_eq!((inherited["effective"]["source"].as_str(), inherited["inherited"]["mode"].as_str()), (Some("workspace"), Some("order")), "{inherited}");
    let own = json!({"expectedVersion": 0, "order": {"enabled": true, "autoFallback": false, "items": [{"id": "c-codex", "enabled": true}]}});
    let (status, saved) = call(&app, "PUT", &project_uri, Some(own), false).await;
    assert_eq!((status, saved["effective"]["source"].as_str()), (StatusCode::OK, Some("project")), "{saved}");
    let (_, fixed) = call(&app, "POST", "/api/routing/review-evaluate", Some(json!({"projectId": project})), false).await;
    assert_eq!((fixed["source"].as_str(), fixed["chosen"].as_str()), (Some("project"), Some("c-codex")));
    let (status, removed) = call(&app, "DELETE", &project_uri, None, false).await;
    assert_eq!((status, removed["order"].is_null(), removed["effective"]["source"].as_str()), (StatusCode::OK, true, Some("workspace")));
    let (status, _) = call(&app, "GET", "/api/projects/no-such-project/review-order", None, false).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    // Removed in the Workspace: its fixed reviewer again.
    let (_, removed) = call(&app, "DELETE", uri, None, false).await;
    assert_eq!(removed["effective"], json!({"mode": "fixed", "source": "builtin"}));
    let (_, fixed) = call(&app, "POST", "/api/routing/review-evaluate", Some(json!({})), false).await;
    assert_eq!((fixed["mode"].as_str(), fixed["fixed"]["harness"].as_str()), (Some("fixed"), Some("codex")));
    // Only those two saves read the catalog (the pool is refused before it,
    // the project's order has no Claude item), each a folder start of the
    // scripted bridge's own, and no prompt reached it.
    let starts = std::fs::read_to_string(lab.dir.path().join("starts")).unwrap();
    assert!(starts.lines().count() == 2 && starts.lines().all(|l| l.starts_with("folder ")), "{starts}");
    assert!(!lab.dir.path().join("prompts").exists(), "no prompt was sent to the scripted bridge");
}
