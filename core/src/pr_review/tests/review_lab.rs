//! A Workspace for the review order's tests (YN-291): a temporary data
//! folder, a fake `gh` that answers one PR from a file, a fake `codex
//! app-server` that answers `account/read` from a file of its home, a
//! listed Codex home and synthetic candidates. No account, credential or
//! model is used, and nothing outside the temporary folder is read.
use super::super::{order, Start};
use crate::{github::client::Repository, routing_accounts::CodexHome, workspace::Workspace};
use serde_json::{json, Value};
use std::{os::unix::fs::PermissionsExt, sync::Arc};

pub(crate) fn base() -> String {
    "a".repeat(40)
}

pub(crate) fn head() -> String {
    "b".repeat(40)
}

pub(crate) struct Lab {
    pub dir: tempfile::TempDir,
    pub ws: Arc<Workspace>,
    pub task: String,
}

impl Lab {
    /// What the fake `gh` answers for the PR from now on.
    pub(crate) fn pull(&self, base: &str, head: &str) {
        std::fs::write(self.dir.path().join("pull.json"), json!({"base": {"sha": base}, "head": {"sha": head}}).to_string()).unwrap();
    }

    /// Saves the routing policy with `candidates`, as its next version.
    pub(crate) fn policy(&self, candidates: Vec<Value>) {
        let current = self.ws.store.routing_policy().unwrap().version;
        let policy = json!({"enabled": true, "whenNone": "wait", "dailyApiCapUsd": 5, "candidates": candidates});
        assert!(self.ws.store.save_routing_policy(current, policy).unwrap().is_ok());
    }

    /// Saves an order under `key` (`order::KEY` or a project's) as its next version.
    pub(crate) fn order(&self, key: &str, enabled: bool, auto_fallback: bool, items: &[(&str, bool)]) -> order::Order {
        let mut db = self.ws.store.db.write().unwrap();
        let current = order::read_at(&db, key).unwrap().map_or(0, |o| o.version);
        let draft = order::Draft { enabled, auto_fallback, items: items.iter().map(|(id, on)| order::Item { id: (*id).into(), enabled: *on }).collect() };
        order::save(&mut db, key, current, draft).unwrap().unwrap()
    }

    /// What the fake Codex answers to `account/read` from now on, for the
    /// host's own login (`None`) or the listed home `work`.
    pub(crate) fn account(&self, home: Option<&str>, answer: Value) {
        let file = match home {
            None => self.dir.path().join("login-account.json"),
            Some(home) => self.dir.path().join(format!("codex-{home}")).join("account.json"),
        };
        std::fs::write(file, answer.to_string()).unwrap();
    }

    /// Every message the fake Codex got, in order: `{method, home}`, `home`
    /// being its CODEX_HOME (null for the host's own login).
    pub(crate) fn codex_requests(&self) -> Vec<Value> {
        std::fs::read_to_string(self.dir.path().join("codex-requests.jsonl")).unwrap_or_default()
            .lines().map(|l| serde_json::from_str(l).unwrap()).collect()
    }

    /// The listed home `work`'s folder.
    pub(crate) fn home(&self) -> String {
        self.dir.path().join("codex-work").display().to_string()
    }

    /// The task's project, made now.
    pub(crate) fn project(&self, name: &str) -> String {
        let project = self.ws.store.create_project(name, Default::default()).unwrap().id;
        let internal = crate::collaboration_store::task_key(&self.ws.store.db.read().unwrap(), &self.task).unwrap().0;
        crate::projects::set_task_project(&self.ws.store.db.write().unwrap(), &internal, Some(&project)).unwrap();
        project
    }
}

/// A Claude Code candidate on this host's own login.
pub(crate) fn claude(id: &str, label: &str) -> Value {
    json!({"id": id, "label": label, "enabled": true, "harness": "claude", "model": "opus", "credential": {"kind": "login"}, "conditions": []})
}

/// A Codex candidate on this host's own login, naming no model.
pub(crate) fn codex(id: &str, label: &str) -> Value {
    json!({"id": id, "label": label, "enabled": true, "harness": "codex", "model": "", "credential": {"kind": "login"}, "conditions": []})
}

/// A Codex candidate on the listed Codex home `work`.
pub(crate) fn codex_home(id: &str, label: &str) -> Value {
    json!({"id": id, "label": label, "enabled": true, "harness": "codex", "model": "", "credential": {"kind": "codexHome", "id": "work"}, "conditions": []})
}

/// What Codex 0.177 answers to `account/read` for a ChatGPT subscription
/// (synthetic user ID and email).
pub(crate) fn subscription(user: &str, email: &str) -> Value {
    json!({"account": {"type": "chatgpt", "email": email, "planType": "plus"}, "userId": user, "requiresOpenaiAuth": true, "workspaceRouting": null})
}

/// The host's own Codex login's account in a new lab.
pub(crate) fn login_account() -> Value {
    subscription("user-login", "login@example.test")
}

/// The home `work`'s account in a new lab.
pub(crate) fn work_account() -> Value {
    subscription("user-work", "work@example.test")
}

/// A stand-in for `codex app-server --stdio`: it records each message's
/// method with its CODEX_HOME, answers `initialize`, answers `account/read`
/// with its home's `account.json` (the lab folder's `login-account.json`
/// without one; not signed in when missing), and refuses anything else. A
/// `pull-after-account-read.json` in the lab folder becomes the PR the fake
/// `gh` answers once an `account/read` is answered: the PR moving on while
/// an account is read.
const FAKE_CODEX: &str = r#"#!@PY@
import json, os, sys
D = "@D@"
home = os.environ.get("CODEX_HOME")
account = os.path.join(home, "account.json") if home else os.path.join(D, "login-account.json")
for line in sys.stdin:
    try:
        msg = json.loads(line)
    except ValueError:
        continue
    m = msg.get("method")
    if not m:
        continue
    with open(os.path.join(D, "codex-requests.jsonl"), "a") as f:
        f.write(json.dumps({"method": m, "home": home}) + "\n")
    if "id" not in msg:
        continue
    if m == "initialize":
        reply = {"result": {}}
    elif m == "account/read":
        moved = os.path.join(D, "pull-after-account-read.json")
        if os.path.exists(moved):
            os.replace(moved, os.path.join(D, "pull.json"))
        try:
            with open(account) as f:
                reply = {"result": json.load(f)}
        except OSError:
            reply = {"result": {"account": None, "userId": None, "requiresOpenaiAuth": True, "workspaceRouting": None}}
    else:
        reply = {"error": {"code": -32601, "message": "not in this fake"}}
    reply["id"] = msg["id"]
    print(json.dumps(reply), flush=True)
"#;

fn python3() -> std::path::PathBuf {
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).map(|dir| dir.join("python3")).find(|p| p.is_file())
        .expect("the review order's tests need python3 on PATH for their fake Codex")
}

pub(crate) fn start(task: &str, key: &str) -> Start {
    Start {
        task_id: task.into(),
        link_id: "7:pull:1".into(),
        request_id: key.into(),
        notify_agent_id: None,
        base_sha: None,
        head_sha: None,
        acknowledge_unreviewable: None,
        previous_review_id: None,
        beyond_round_limit: None,
    }
}

/// The Workspace, a task with PR 7:pull:1 of owner/repo linked, a fake
/// `gh` answering that PR at `base()` and `head()`, and the fake Codex
/// signed in to `login_account()` on the host's own login and to
/// `work_account()` in the home `work`.
pub(crate) fn lab() -> Lab {
    let dir = tempfile::tempdir().unwrap();
    let gh = dir.path().join("gh");
    std::fs::write(&gh, "#!/bin/sh\nexec cat \"$(dirname \"$0\")/pull.json\"\n").unwrap();
    std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o700)).unwrap();
    let codex = dir.path().join("codex");
    std::fs::write(&codex, FAKE_CODEX.replace("@PY@", &python3().display().to_string()).replace("@D@", &dir.path().display().to_string())).unwrap();
    std::fs::set_permissions(&codex, std::fs::Permissions::from_mode(0o700)).unwrap();
    let mut ws = Workspace::new(dir.path().join("data"), dir.path().display().to_string(), codex.display().to_string()).unwrap();
    Arc::get_mut(&mut ws).unwrap().github.client.program = gh.to_string_lossy().into();
    let home = dir.path().join("codex-work");
    std::fs::create_dir(&home).unwrap();
    std::fs::set_permissions(&home, std::fs::Permissions::from_mode(0o700)).unwrap();
    ws.store.save_codex_homes(&[CodexHome { id: "work".into(), label: "Work".into(), home: home.display().to_string() }]).unwrap();
    let task = ws.store.collaboration_call(None, "task_create", json!({"requestId": "create", "title": "Deliver PR"})).unwrap()["task"]["id"]
        .as_str().unwrap().to_owned();
    ws.store.github_link_object(&task, &Repository { id: 7, full_name: "owner/repo".into() }, "pull", 1,
        json!({"baseSha": base(), "headSha": head()})).unwrap();
    let lab = Lab { dir, ws, task };
    lab.pull(&base(), &head());
    lab.account(None, login_account());
    lab.account(Some("work"), work_account());
    lab
}
