use super::*;
use crate::{github::client::Repository, model::AgentDetail};
use std::{collections::BTreeMap, path::PathBuf};

fn git(dir: &Path, args: &[&str]) {
    let out = std::process::Command::new("git").arg("-C").arg(dir)
        .args(["-c", "user.name=Lab", "-c", "user.email=lab@example.invalid", "-c", "commit.gpgsign=false"])
        .args(args).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

fn write(dir: &Path, path: &str, text: &str) {
    let file = dir.join(path);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, text).unwrap();
}

/// A checkout with a.txt, b.txt and results/r.txt committed, under `dir`.
fn checkout(dir: &Path) -> PathBuf {
    let repo = dir.join("project");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    for path in ["a.txt", "b.txt", "results/r.txt"] {
        write(&repo, path, &format!("{path}\n"));
    }
    git(&repo, &["add", "-A"]);
    git(&repo, &["commit", "-q", "-m", "base"]);
    std::fs::canonicalize(repo).unwrap()
}

fn names(paths: &[Vec<u8>]) -> Vec<String> {
    let mut names: Vec<String> = paths.iter().map(|p| String::from_utf8_lossy(p).into_owned()).collect();
    names.sort();
    names
}

/// The changed tracked files of a checkout: work tree, index and commits
/// since a given one; untracked files never.
#[tokio::test]
async fn a_read_lists_the_tracked_files_changed_since_a_commit() {
    let dir = tempfile::tempdir().unwrap();
    let repo = checkout(dir.path());
    let (head, paths) = changed(&repo, None, &LIMITS).await.unwrap();
    assert!(is_sha(&head) && paths.is_empty(), "{head} {paths:?}");
    write(&repo, "a.txt", "changed\n");
    write(&repo, "n.txt", "new\n");
    git(&repo, &["add", "n.txt"]);
    write(&repo, "untracked.txt", "untracked\n");
    write(&repo, "results/r.txt", "evidence\n");
    let (_, paths) = changed(&repo, None, &LIMITS).await.unwrap();
    assert_eq!(names(&paths), ["a.txt", "n.txt", "results/r.txt"]);
    write(&repo, "b.txt", "committed\n");
    git(&repo, &["commit", "-q", "-m", "b", "b.txt"]);
    let index = std::fs::read(repo.join(".git/index")).unwrap();
    let (now, paths) = changed(&repo, Some(&head), &LIMITS).await.unwrap();
    assert_ne!(now, head);
    assert_eq!(names(&paths), ["a.txt", "b.txt", "n.txt", "results/r.txt"], "a commit since then counts too");
    assert_eq!(std::fs::read(repo.join(".git/index")).unwrap(), index, "a read writes nothing in the checkout");
    assert!(evidence(b"results/r.txt") && evidence(b".tmp/x") && !evidence(b"src/results/x"), "evidence is at the top only");
    assert_eq!(digest(b"a.txt").len(), 64);
}

/// Each way a read can fail says why, in a word that names no path; none
/// passes for a read that found nothing.
#[tokio::test]
async fn a_read_that_cannot_finish_says_why_and_names_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let repo = checkout(dir.path());
    assert_eq!(changed(Path::new("relative/folder"), None, &LIMITS).await.unwrap_err(), "folder_missing");
    assert_eq!(changed(&dir.path().join("gone"), None, &LIMITS).await.unwrap_err(), "folder_missing");
    // A checkout Git won't open (its .git names nothing) is unread, never
    // taken for a folder that is no checkout.
    let damaged = dir.path().join("damaged");
    write(&damaged, ".git", "gitdir: /synthetic/nothing\n");
    assert_eq!(changed(&damaged, None, &LIMITS).await.unwrap_err(), "checkout_unreadable");
    // A folder with no .git in or above it is no checkout. The test's own
    // folder may be inside one, so the top folder stands for it.
    if !Path::new("/.git").exists() {
        assert_eq!(changed(Path::new("/"), None, &LIMITS).await.unwrap_err(), "not_a_checkout");
    }
    let empty = dir.path().join("empty");
    std::fs::create_dir_all(&empty).unwrap();
    git(&empty, &["init", "-q"]);
    assert_eq!(changed(&empty, None, &LIMITS).await.unwrap_err(), "no_commit");
    assert_eq!(changed(&repo, Some(&"0".repeat(40)), &LIMITS).await.unwrap_err(), "commit_unreadable");
    assert_eq!(changed(&repo, Some("--output=x"), &LIMITS).await.unwrap_err(), "commit_unreadable", "only a commit name reaches Git");
    assert!(!repo.join("x").exists());
    for n in 0..4 {
        write(&repo, &format!("many-{n}.txt"), "x\n");
    }
    git(&repo, &["add", "-A"]);
    let small = Limits { time: LIMITS.time, bytes: 16 };
    assert_eq!(changed(&repo, None, &small).await.unwrap_err(), "too_large", "an answer cut short is no answer");
    let none = Limits { time: Duration::ZERO, bytes: LIMITS.bytes };
    assert_eq!(changed(&repo, None, &none).await.unwrap_err(), "timeout");
}

/// No helper the checkout configures runs: a filter driver's clean command
/// (which a plain git diff runs, as the control shows) and an fsmonitor hook.
#[tokio::test]
async fn a_read_runs_no_helper_the_checkout_configures() {
    let dir = tempfile::tempdir().unwrap();
    let repo = checkout(dir.path());
    let mark = dir.path().join("filter-ran");
    let hook = dir.path().join("fsmonitor-hook");
    let hooked = dir.path().join("fsmonitor-ran");
    std::fs::write(&hook, format!("#!/bin/sh\ntouch '{}'\n", hooked.display())).unwrap();
    std::fs::set_permissions(&hook, <std::fs::Permissions as std::os::unix::fs::PermissionsExt>::from_mode(0o755)).unwrap();
    write(&repo, ".gitattributes", "*.txt filter=mark\n");
    git(&repo, &["add", ".gitattributes"]);
    git(&repo, &["commit", "-q", "-m", "attributes"]);
    git(&repo, &["config", "filter.mark.clean", &format!("sh -c 'touch {}; cat'", mark.display())]);
    git(&repo, &["config", "core.fsmonitor", &hook.to_string_lossy()]);
    // The same content with another time: Git hashes the file to compare it.
    let old = std::time::UNIX_EPOCH + Duration::from_secs(1_000_000_000);
    std::fs::File::options().write(true).open(repo.join("a.txt")).unwrap().set_modified(old).unwrap();
    let index = std::fs::read(repo.join(".git/index")).unwrap();
    let (_, paths) = changed(&repo, None, &LIMITS).await.unwrap();
    assert!(paths.is_empty(), "{:?}", names(&paths));
    assert!(!mark.exists(), "the filter driver did not run");
    assert!(!hooked.exists(), "the fsmonitor hook did not run");
    assert_eq!(std::fs::read(repo.join(".git/index")).unwrap(), index, "the read rewrote no index");
    // The control: Git's own diff runs the driver here, the file's time
    // still differing from the index's.
    let out = std::process::Command::new("git").arg("-C").arg(&repo).args(["-c", "core.fsmonitor=false", "diff", "--name-only", "HEAD"])
        .output().unwrap();
    assert!(out.status.success());
    assert!(mark.exists(), "a plain diff runs the driver, so the read above did keep it from running");
}

fn agent(ws: &Workspace, id: &str) {
    let detail: AgentDetail = serde_json::from_value(json!({"agent":{"id":id,"name":format!("Agent {id}"),"cwd":"/synthetic/work",
        "model":"","harness":"claude","color":"sage","status":"idle","createdAt":"now","updatedAt":"now",
        "unreadCount":0,"pendingCount":0,"lastSeq":0,"reviewedSeq":0},"turns":[],"pending":[],"artifacts":[]})).unwrap();
    ws.store.insert(&detail).unwrap();
}

struct Core {
    _dir: tempfile::TempDir,
    ws: Arc<Workspace>,
    project: String,
    repo: PathBuf,
}

impl Core {
    /// An isolated Core of its own (its own data folder), whose Project's
    /// folder is a checkout, led by "lead", with a template of each
    /// delivery; no executor is ever started.
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let repo = checkout(dir.path());
        let ws = Workspace::new(dir.path().join("data"), dir.path().to_string_lossy().into(), dir.path().join("no-codex").to_string_lossy().into())
            .unwrap();
        ws.executor_slots.quiet.store(true, std::sync::atomic::Ordering::Relaxed);
        let project = ws.store.create_project("Lab", BTreeMap::from([("local".into(), repo.to_string_lossy().into_owned())])).unwrap().id;
        agent(&ws, "lead");
        ws.store.set_agent_project("lead", Some(&project)).unwrap();
        crate::agent_roles::save(&ws.store, &project, 0, vec!["lead".into()]).unwrap();
        ws.store.db.write().unwrap().execute("INSERT INTO workspace_meta(key,value) VALUES('executors.templates',?1)",
            [json!({"version":1,"templates":[
                {"id":"investigate","label":"Investigate","harness":"codex","routing":"fixed","deliveryMode":"none"},
                {"id":"build","label":"Build","harness":"codex","routing":"fixed","deliveryMode":"pr"}]}).to_string()]).unwrap();
        ws.store.github_link_repo(&project, &Repository { id: 7, full_name: "o/r".into() }).unwrap();
        Core { _dir: dir, ws, project, repo }
    }

    /// A task dispatched from `template` by the lead: (task, executor, dispatch).
    async fn dispatched(&self, title: &str, template: &str) -> (String, String, String) {
        let task = self.ws.collaboration_call(None, "task_create", json!({"requestId":format!("create {title}"),"title":title,"projectId":self.project}))
            .await.unwrap()["task"]["id"].as_str().unwrap().to_owned();
        let input = json!({"requestId":format!("dispatch {title}"),"taskId":task,"expectedVersion":1,"executor":{"templateId":template}});
        let answer = self.ws.collaboration_call(Some("lead"), "task_dispatch", input).await.unwrap();
        let executor = answer["agentId"].as_str().unwrap().to_owned();
        assert_eq!(self.ws.store.agent(&executor).unwrap().cwd, self.repo.to_string_lossy(), "it works in its Project's folder");
        (task, executor, answer["task"]["dispatch"]["id"].as_str().unwrap().to_owned())
    }

    async fn result(&self, task: &str, executor: &str, dispatch: &str, request: &str) -> Value {
        let version = self.ws.store.collaboration_call(None, "task_get", json!({"taskId":task,"view":"current"})).unwrap()["current"]["version"].clone();
        self.ws.collaboration_call(Some(executor), "task_submit_result",
            json!({"requestId":request,"taskId":task,"expectedVersion":version,"dispatchId":dispatch,"summary":"Handed in."})).await.unwrap()
    }

    fn link(&self, task: &str, number: u64) {
        self.ws.store.github_link_object(task, &Repository { id: 7, full_name: "o/r".into() }, "pull", number,
            json!({"title":format!("PR {number}"),"state":"open","headSha":"a".repeat(40)})).unwrap();
    }
}

/// R-112 M6 on an isolated Core, through the calls an Agent makes: the four
/// scenarios of the approved design, from a template dispatch to its result,
/// with a real checkout as the executor's folder. Nothing is refused.
#[tokio::test]
async fn on_an_isolated_core_each_scenario_is_said_as_designed() {
    let core = Core::new();

    // Everything as its template says: none, nothing linked or changed.
    let (task, executor, dispatch) = core.dispatched("Matches", "investigate").await;
    let answer = core.result(&task, &executor, &dispatch, "r-match").await;
    assert_eq!(answer["deliveryCheck"]["state"], "matches", "{answer}");
    assert_eq!(answer["deliveryCheck"]["worktree"], json!({"state":"read","changedFiles":0}));
    assert!(answer["deliveryCheck"].get("notice").is_none());

    // none, a PR linked after its dispatch.
    let (task, executor, dispatch) = core.dispatched("Linked", "investigate").await;
    core.link(&task, 21);
    let answer = core.result(&task, &executor, &dispatch, "r-linked").await;
    assert_eq!((answer["deliveryCheck"]["state"].as_str(), answer["deliveryCheck"]["differences"].clone()), (Some("differs"), json!(["pr_linked"])));
    assert!(answer["deliveryCheck"]["notice"].as_str().unwrap().contains("PR #21"));
    assert_eq!(answer["task"]["status"], "review", "not refused");

    // none, tracked files changed since its dispatch: b.txt was changed
    // before it (not its own), results/ is evidence, an untracked file
    // is no tracked change; a.txt is the one change.
    write(&core.repo, "b.txt", "changed before the dispatch\n");
    let (task, executor, dispatch) = core.dispatched("Changed", "investigate").await;
    write(&core.repo, "a.txt", "changed by the executor\n");
    write(&core.repo, "b.txt", "changed again\n");
    write(&core.repo, "results/r.txt", "evidence\n");
    write(&core.repo, "notes.txt", "untracked\n");
    let answer = core.result(&task, &executor, &dispatch, "r-changed").await;
    let check = &answer["deliveryCheck"];
    assert_eq!((check["state"].as_str(), check["worktree"].clone()), (Some("differs"), json!({"state":"read","changedFiles":1})), "{check}");
    let text = check.to_string();
    assert!(!text.contains("a.txt") && !text.contains(&*core.repo.to_string_lossy()), "no file or folder named: {text}");
    // The receipt an Agent reads carries it.
    assert_eq!(crate::mcp_views::answer("task_submit_result", answer.clone(), None)["deliveryCheck"], *check);

    // pr, no PR; then its PR.
    let (task, executor, dispatch) = core.dispatched("Build", "build").await;
    let answer = core.result(&task, &executor, &dispatch, "r-no-pr").await;
    assert_eq!((answer["deliveryCheck"]["state"].as_str(), answer["deliveryCheck"]["differences"].clone()), (Some("differs"), json!(["no_pr"])));
    core.link(&task, 31);
    let answer = core.result(&task, &executor, &dispatch, "r-pr").await;
    assert_eq!(answer["deliveryCheck"]["state"], "matches");
    let materials = core.ws.store.collaboration_call(None, "task_get", json!({"taskId":task,"dispatchId":dispatch})).unwrap();
    assert_eq!(materials["dispatchMaterials"]["template"]["deliveryMode"], "pr", "as its dispatch froze it");
    let kept = core.ws.store.db.read().unwrap().query_row("SELECT data FROM dispatch_baselines WHERE dispatch_id=?1", [&dispatch],
        |r| r.get::<_, String>(0)).unwrap();
    assert!(!kept.contains("txt"), "the baseline keeps digests, never paths: {kept}");
}
