//! The review order (YN-291): how it is stored and checked, which scope a
//! task's reviews follow, that a Workspace without one behaves as before, and
//! its routes. Synthetic candidates in a temporary Workspace; no account,
//! credential or model.
use super::*;
use crate::pr_review::{settings::{self, Settings, Spec}, tests::review_lab::{self, lab, Lab}};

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

