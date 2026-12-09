//! The remote Linux executor (remote.rs, remote_job.py) end to end through
//! its own reconciliation tick, over stand-ins for OpenSSH that run the
//! remote command on this host with a private HOME and machine identity:
//! one that answers, one that cannot connect, one whose start reply is lost
//! after the start ran, one that loses a start before it arrives, one whose
//! name now reaches another machine, one on a machine that restarted, and
//! accounts whose login script prints to stdout or forges replies, or that
//! have no usable python3.
use super::*;
use crate::{model::AgentDetail, remote::RemoteMachine};
use std::path::PathBuf;
use std::time::Instant;

struct Lab {
    dir: tempfile::TempDir,
    ws: Arc<Workspace>,
    work: PathBuf,
    ssh: String,
    down: String,
    lossy: String,
    dropping: String,
    other: String,
    rebooted: String,
    /// The account's login script prints to stdout before the command runs.
    banner: String,
    /// The machine has no python3.
    nopython: String,
    /// Its python3 is too old for the helper.
    oldpython: String,
    /// A login script prints forged replies and the helper never runs.
    forged: String,
    /// The helper is killed there (exit 137).
    crashy: String,
}

impl Drop for Lab {
    fn drop(&mut self) {
        // No command of a failed test is left running: what is left of each
        // attempt's group, checked as the helper checks it, in any root.
        for entry in walk(&self.dir.path().join("home")) {
            if entry.ends_with("started.json") {
                let Ok(started) = std::fs::read_to_string(&entry) else { continue };
                let Ok(started) = serde_json::from_str::<Value>(&started) else { continue };
                for pid in members(&started) {
                    let _ = std::process::Command::new("kill")
                        .args(["-KILL", &pid.to_string()])
                        .stderr(std::process::Stdio::null())
                        .status();
                }
            }
        }
    }
}

/// Live processes of a recorded process group: same group and session,
/// started no earlier than its leader.
fn members(started: &Value) -> Vec<i64> {
    let (Some(pgid), Some(birth)) = (started["pgid"].as_i64(), started["starttime"].as_u64()) else {
        return Vec::new();
    };
    std::fs::read_dir("/proc")
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let pid: i64 = entry.file_name().to_str()?.parse().ok()?;
            let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
            let fields: Vec<&str> = stat.rsplit_once(") ")?.1.split_whitespace().collect();
            let live = !matches!(fields[0], "Z" | "X");
            let (group, session, start) = (fields[2].parse::<i64>().ok()?, fields[3].parse::<i64>().ok()?, fields[19].parse::<u64>().ok()?);
            (live && group == pgid && session == pgid && start >= birth).then_some(pid)
        })
        .collect()
}

fn walk(dir: &std::path::Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.is_dir() {
            found.extend(walk(&path));
        } else {
            found.push(path);
        }
    }
    found
}

fn script(path: PathBuf, body: String) -> String {
    use std::os::unix::fs::PermissionsExt;
    std::fs::write(&path, body).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path.to_string_lossy().into_owned()
}

/// Skip ssh's options and the destination; what is left is the remote command.
const ARGS: &str = "while [ $# -gt 0 ]; do case \"$1\" in -T) shift;; -o) shift 2;; *) break;; esac; done\nshift\n";

fn lab() -> Lab {
    let dir = tempfile::tempdir().unwrap();
    let (home, work) = (dir.path().join("home"), dir.path().join("work"));
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&work).unwrap();
    let ws = Workspace::new(dir.path().join("data"), "/tmp".into(), "unused".into()).unwrap();
    // This PC's budget, which its Windows jobs hold too (job_submit stores the
    // host's suggested one before a first Windows job).
    ws.store.set_job_budget(Resources { cpu_millis: 8000, memory_mi_b: 16384, swap_mi_b: 0 }).unwrap();
    let agent: AgentDetail = serde_json::from_value(json!({"agent":{"id":"a","name":"a","cwd":"/workspace","model":"test","color":"sage","status":"idle","createdAt":"now","updatedAt":"now","unreadCount":0,"pendingCount":0,"lastSeq":0,"reviewedSeq":0},"turns":[],"pending":[],"artifacts":[]})).unwrap();
    ws.store.insert(&agent).unwrap();
    ws.store
        .collaboration_call(None, "task_create", json!({"requestId":"task","title":"Remote research","status":"doing"}))
        .unwrap();
    ws.store
        .add_machine(&RemoteMachine {
            id: "m1".into(),
            name: "lab box".into(),
            target: "lab-box".into(),
            codex: "codex".into(),
            default_cwd: work.to_string_lossy().into_owned(),
            limit_mode: Some("limited".into()),
            ..Default::default()
        })
        .unwrap();
    let path = |name: &str| dir.path().join(name);
    std::fs::write(path("machine-a"), "0123456789abcdef0123456789abcdef\n").unwrap();
    std::fs::write(path("machine-b"), "fedcba9876543210fedcba9876543210\n").unwrap();
    std::fs::write(path("boot-b"), format!("{}\n", uuid::Uuid::new_v4())).unwrap();
    // What the account can enforce there: nothing (no systemd user manager),
    // whatever this host has; the lab machine runs in the limited mode.
    std::fs::write(path("capabilities.json"), r#"{"manager": false, "busctl": false, "delegated": [], "linger": false}"#).unwrap();
    // Git there never looks above the lab, which may be inside a checkout.
    let at = |machine: &str| {
        format!("HOME={} YUZUNO_JOBS_MACHINE_ID_FILE={} YUZUNO_JOBS_CAPABILITIES_FILE={} GIT_CEILING_DIRECTORIES={}",
            home.display(), path(machine).display(), path("capabilities.json").display(), dir.path().display())
    };
    let a = at("machine-a");
    let ssh = script(path("ssh"), format!("#!/bin/sh\n{ARGS}{a} exec /bin/sh -c \"$1\"\n"));
    let down = script(
        path("ssh-down"),
        "#!/bin/sh\necho 'ssh: connect to host lab-box port 22: Connection refused' >&2\nexit 255\n".into(),
    );
    // Runs every request; the reply of a start is lost on the way back.
    let lossy = script(
        path("ssh-lossy"),
        format!("#!/bin/sh\n{ARGS}request=$(cat)\nreply=$(printf '%s' \"$request\" | {a} /bin/sh -c \"$1\")\ncode=$?\ncase \"$request\" in *'\"action\":\"start\"'*) echo 'Connection reset by peer' >&2; exit 255;; esac\nprintf '%s\\n' \"$reply\"\nexit $code\n"),
    );
    // A start is lost before it reaches the machine; the rest arrives.
    let dropping = script(
        path("ssh-dropping"),
        format!("#!/bin/sh\n{ARGS}request=$(cat)\ncase \"$request\" in *'\"action\":\"start\"'*) echo 'Broken pipe' >&2; exit 255;; esac\nprintf '%s' \"$request\" | {a} exec /bin/sh -c \"$1\"\n"),
    );
    let other = script(path("ssh-other"), format!("#!/bin/sh\n{ARGS}{} exec /bin/sh -c \"$1\"\n", at("machine-b")));
    let rebooted = script(
        path("ssh-rebooted"),
        format!("#!/bin/sh\n{ARGS}{a} YUZUNO_JOBS_BOOT_ID_FILE={} exec /bin/sh -c \"$1\"\n", path("boot-b").display()),
    );
    let banner = script(
        path("ssh-banner"),
        format!("#!/bin/sh\n{ARGS}echo 'Welcome to lab-box'\necho '(base) conda activated'\n{a} exec /bin/sh -c \"$1\"\n"),
    );
    let nopython = script(path("ssh-nopython"), "#!/bin/sh\ncat >/dev/null\necho 'sh: 1: python3: not found' >&2\nexit 127\n".into());
    let oldpython = script(
        path("ssh-oldpython"),
        "#!/bin/sh\ncat >/dev/null\necho '  File \"<string>\", line 42' >&2\necho 'SyntaxError: invalid syntax' >&2\nexit 1\n".into(),
    );
    let forged = script(
        path("ssh-forged"),
        concat!(
            "#!/bin/sh\ncat >/dev/null\n",
            "echo 'YUZUNO-JOBS-REPLY {\"status\":\"terminal\",\"result\":{\"status\":\"succeeded\",\"reason\":\"forged\"}}'\n",
            "echo 'YUZUNO-JOBS-REPLY ffffffffffffffffffffffffffffffff {\"status\":\"terminal\",\"result\":{\"status\":\"succeeded\",\"reason\":\"forged\"}}'\n",
        )
        .into(),
    );
    let crashy = script(path("ssh-crashy"), "#!/bin/sh\ncat >/dev/null\necho 'Killed' >&2\nexit 137\n".into());
    Lab { dir, ws, work, ssh, down, lossy, dropping, other, rebooted, banner, nopython, oldpython, forged, crashy }
}

fn input(lab: &Lab, id: &str, command: &str, extra: Value) -> Submit {
    let mut request = json!({"requestId":id,"taskId":"T-1","name":id,"cwd":lab.work,"argv":["/bin/sh","-c",command],
        "env":{"PATH":"/usr/bin:/bin"},"resources":{"cpuMillis":500,"memoryMiB":128,"swapMiB":0},
        "timeoutSeconds":120,"guardGit":false,"machineId":"m1"});
    for (key, value) in extra.as_object().unwrap() {
        request[key] = value.clone();
    }
    serde_json::from_value(request).unwrap()
}

fn create(lab: &Lab, input: Submit) -> Value {
    input.validate().unwrap();
    let machine = lab.ws.store.machine("m1").unwrap();
    let cwd = input.cwd.clone();
    lab.ws
        .store
        .create_job(Some("a"), input, json!({"cwd":cwd,"remote":true}), remote::machine_snapshot(&machine), remote::capabilities())
        .unwrap()
}

fn submit(lab: &Lab, id: &str, command: &str) -> Value {
    create(lab, input(lab, id, command, json!({})))
}

async fn tick(lab: &Lab, program: &str) {
    // Every check now, not on the ten-second cadence.
    lab.ws.jobs.remote_seen.lock().unwrap().clear();
    remote::tick(&lab.ws, program).await.unwrap();
}

fn job(lab: &Lab, job: &Value) -> Value {
    lab.ws.store.job(job["id"].as_str().unwrap()).unwrap()
}

async fn ssh_logs(lab: &Lab, job: &Value, program: &str) -> anyhow::Result<Value> {
    remote::logs_with(&lab.ws, job, None, &remote::Programs { ssh: program, windows: None, mux: None, mac: remote::MAC_TOOLS }).await
}

fn cancel(lab: &Lab, of: &Value) {
    lab.ws.store.request_job_cancel(Some("a"), of["id"].as_str().unwrap()).unwrap();
}

async fn until(lab: &Lab, program: &str, of: &Value, done: impl Fn(&Value) -> bool) -> Value {
    for _ in 0..100 {
        tick(lab, program).await;
        let now = job(lab, of);
        if done(&now) {
            return now;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("no settled state: {}", job(lab, of));
}

/// The attempt's folder on the stand-in machine: under the root it was sent
/// to, or the machine's default before it was sent.
fn folder(lab: &Lab, of: &Value) -> PathBuf {
    let now = job(lab, of);
    let root = now["remote"]["root"].as_str().unwrap_or(crate::remote::DEFAULT_ROOT);
    in_home(lab, root).join("jobs").join(of["id"].as_str().unwrap()).join(of["attempt"].as_str().unwrap())
}

/// A root on the stand-in machine: `~/` is its home.
fn in_home(lab: &Lab, root: &str) -> PathBuf {
    match root.strip_prefix("~/") {
        Some(rest) => lab.dir.path().join("home").join(rest),
        None => PathBuf::from(root),
    }
}

fn read(path: PathBuf) -> Value {
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

async fn pid_in(lab: &Lab, name: &str) -> i32 {
    for _ in 0..50 {
        if let Ok(text) = std::fs::read_to_string(lab.work.join(name)) {
            if let Ok(pid) = text.trim().parse() {
                return pid;
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("{name} was not written");
}

/// Running: present and not a zombie waiting to be reaped.
fn alive(pid: i64) -> bool {
    crate::test_platform::running(pid)
}

async fn gone(pid: i64) -> bool {
    for _ in 0..50 {
        if !alive(pid) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    false
}

fn starts(lab: &Lab) -> usize {
    std::fs::read_to_string(lab.work.join("runs.txt")).map(|text| text.lines().count()).unwrap_or(0)
}

#[tokio::test]
async fn a_remote_job_runs_there_once_and_its_outcome_and_output_come_from_the_machine() {
    let lab = lab();
    // With no remote job a pass reports so, and the loop waits to be woken.
    assert!(!remote::tick(&lab.ws, &lab.ssh).await.unwrap());
    let first = submit(&lab, "first", "echo begin; echo once >> runs.txt; sleep 1; echo end");
    assert_eq!(first["executor"], json!({"kind":"ssh","machineId":"m1","machineName":"lab box"}));
    assert!(first["capabilities"]["gpu"].as_str().unwrap().starts_with("By device UUID on that machine"), "{first}");
    tick(&lab, &lab.ssh).await;
    let running = job(&lab, &first);
    assert_eq!(running["status"], "running", "{running}");
    assert!(running["reason"].as_str().unwrap().starts_with("Running on lab box in its own process group"));
    // Pinned to the machine that answered, with the request digest, before the start.
    let remote = &running["remote"];
    assert_eq!(remote["hostId"].as_str().unwrap().len(), 32);
    assert_eq!(remote["acknowledged"], true);
    let intent = read(folder(&lab, &first).join("intent.json"));
    assert_eq!(intent["hostId"], remote["hostId"]);
    assert_eq!(intent["digest"], remote["digest"]);
    assert_eq!(intent["workspaceKey"], json!(lab.ws.store.workspace_id().unwrap()));
    assert_eq!(intent["machineId"], "m1");
    assert!(remote::tick(&lab.ws, &lab.ssh).await.unwrap(), "a job holds a slot: keep checking");
    let done = until(&lab, &lab.ssh, &first, |j| j["reserved"] == false).await;
    assert_eq!((done["status"].as_str(), done["result"]["evidence"]["result"]["exitCode"].as_i64()), (Some("succeeded"), Some(0)));
    assert_eq!(starts(&lab), 1);
    assert!(!remote::tick(&lab.ws, &lab.ssh).await.unwrap(), "nothing left: idle again");
    let log = ssh_logs(&lab, &done, &lab.ssh).await.unwrap();
    assert_eq!(log["text"], "begin\nend\n");
    assert!(log.get("hostId").is_none());
}

#[tokio::test]
async fn a_machine_with_its_own_data_root_keeps_every_attempt_there_and_writes_nothing_else() {
    let lab = lab();
    std::fs::create_dir(lab.dir.path().join("home/jobs-lab")).unwrap();
    let machine = RemoteMachine { data_root: Some("~/jobs-lab/.yuzuno".into()), ..lab.ws.store.machine("m1").unwrap() };
    lab.ws.store.update_machine(&machine).unwrap();
    let first = submit(&lab, "rooted", "echo begin; echo once >> runs.txt; echo end");
    let done = until(&lab, &lab.ssh, &first, |j| j["reserved"] == false).await;
    assert_eq!(done["status"], "succeeded", "{done}");
    // Pinned with the machine: the absolute folder its helper resolved.
    assert_eq!(done["remote"]["root"].as_str().map(PathBuf::from), Some(in_home(&lab, "~/jobs-lab/.yuzuno")));
    let attempt = in_home(&lab, "~/jobs-lab/.yuzuno").join("jobs").join(first["id"].as_str().unwrap()).join(first["attempt"].as_str().unwrap());
    assert!(attempt.join("intent.json").is_file() && attempt.join("result.json").is_file());
    assert_eq!(ssh_logs(&lab, &done, &lab.ssh).await.unwrap()["text"], "begin\nend\n");
    let home = crate::test_platform::home_entries(&lab.dir.path().join("home"));
    assert_eq!(home, ["jobs-lab"], "nothing in the home folder outside that root");
    // A root whose parent does not exist there: refused before anything starts.
    lab.ws.store.update_machine(&RemoteMachine { data_root: Some("~/missing/.yuzuno".into()), ..machine }).unwrap();
    let refused = submit(&lab, "parentless", "echo once >> runs.txt");
    let ended = until(&lab, &lab.ssh, &refused, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(ended["status"], "rejected", "{ended}");
    assert!(ended["reason"].as_str().unwrap().contains("the data root's parent must exist"), "{ended}");
    assert!(!lab.dir.path().join("home/missing").exists());
    assert_eq!(starts(&lab), 1);
    // A request without a usable root is refused by the helper itself.
    let mut request = remote::bound_for_tests(&done, &lab.ws.store.workspace_id().unwrap(), "status");
    for bad in [json!("~/../x"), Value::Null] {
        request["root"] = bad.clone();
        let reply = remote::invoke(&lab.ssh, &lab.ws.store.machine("m1").unwrap(), request.clone()).await;
        assert!(matches!(&reply, remote::Reply::Refused(why) if why.contains("root must")), "{bad}: {reply:?}");
    }
}

#[tokio::test]
async fn an_attempt_sent_before_roots_were_recorded_is_still_found_in_the_legacy_root() {
    let lab = lab();
    // As an older Core left it: started in ~/.yuzuno-next, no root recorded.
    let machine = lab.ws.store.machine("m1").unwrap();
    lab.ws.store.update_machine(&RemoteMachine { data_root: Some(crate::remote::LEGACY_ROOT.into()), ..machine.clone() }).unwrap();
    let first = submit(&lab, "legacy", "echo begin; echo once >> runs.txt; sleep 60");
    until(&lab, &lab.ssh, &first, |j| j["status"] == "running").await;
    let id = first["id"].as_str().unwrap();
    lab.ws.store.db.write().unwrap()
        .execute("UPDATE local_jobs SET data=json_remove(data,'$.remote.root') WHERE id=?1", [id]).unwrap();
    lab.ws.store.update_machine(&machine).unwrap();
    assert!(job(&lab, &first)["remote"]["root"].is_null());
    assert_eq!(remote::attempt_root(&job(&lab, &first)), crate::remote::LEGACY_ROOT);
    // Checked there: still running, never absent, fenced or started again.
    tick(&lab, &lab.ssh).await;
    let checked = job(&lab, &first);
    assert_eq!(checked["status"], "running", "{checked}");
    cancel(&lab, &first);
    let cancelled = until(&lab, &lab.ssh, &first, |j| j["reserved"] == false).await;
    assert_eq!(cancelled["status"], "cancelled", "{cancelled}");
    assert_eq!(ssh_logs(&lab, &cancelled, &lab.ssh).await.unwrap()["text"], "begin\n");
    assert_eq!(starts(&lab), 1);
    let legacy = in_home(&lab, crate::remote::LEGACY_ROOT).join("jobs").join(id).join(first["attempt"].as_str().unwrap());
    assert!(legacy.join("result.json").is_file());
    assert!(!in_home(&lab, crate::remote::DEFAULT_ROOT).exists(), "nothing of it in the new root");
    // A job sent now goes to the machine's root, the default.
    let next = submit(&lab, "next", "true");
    let done = until(&lab, &lab.ssh, &next, |j| j["reserved"] == false).await;
    assert_eq!(done["remote"]["root"].as_str().map(PathBuf::from), Some(in_home(&lab, crate::remote::DEFAULT_ROOT)));
    assert!(folder(&lab, &next).join("result.json").is_file());
    // Pinned by an older Core, sent by this one: the machine's root as configured.
    let pinned = submit(&lab, "pinned", "true");
    let id = pinned["id"].as_str().unwrap();
    let reserved = lab.ws.store.reserve_remote(id).unwrap().unwrap();
    // Each call to an SSH machine names a root, where its helper is
    // installed (YN-280); this one names the machine's.
    let hello = remote::invoke(&lab.ssh, &machine, json!({"action": "hello", "root": crate::remote::DEFAULT_ROOT})).await;
    let remote::Reply::Answer(hello) = hello else { panic!("{hello:?}") };
    lab.ws.store.remote_note(id, &reserved["attempt"], json!({"hostId": hello["hostId"], "digest": remote::digest(&remote::spec(&reserved))}), None).unwrap();
    let done = until(&lab, &lab.ssh, &pinned, |j| j["reserved"] == false).await;
    assert_eq!((done["status"].as_str(), done["remote"]["root"].as_str()), (Some("succeeded"), Some(crate::remote::DEFAULT_ROOT)), "{done}");
}

#[tokio::test]
async fn a_remote_job_takes_its_machine_as_registered_when_it_is_inserted_and_starts_nowhere_else() {
    let lab = lab();
    // The submission read the machine before; it is removed before the insert.
    let stale = remote::machine_snapshot(&lab.ws.store.machine("m1").unwrap());
    let saved: String = lab.ws.store.db.read().unwrap().query_row("SELECT data FROM machines WHERE id='m1'", [], |r| r.get(0)).unwrap();
    lab.ws.store.db.write().unwrap().execute("DELETE FROM machines WHERE id='m1'", []).unwrap();
    let request = input(&lab, "late", "echo once >> runs.txt", json!({}));
    let error = lab
        .ws
        .store
        .create_job(Some("a"), request, json!({"cwd":lab.work,"remote":true}), stale, remote::capabilities())
        .unwrap_err()
        .to_string();
    assert!(error.contains("machineId is not a registered SSH machine"), "{error}");
    assert_eq!(lab.ws.store.list_jobs(None, None, None).unwrap()["jobs"].as_array().unwrap().len(), 0, "nothing was queued");
    lab.ws.store.db.write().unwrap().execute("INSERT INTO machines(id,data) VALUES('m1',?1)", [&saved]).unwrap();
    // Accepted, it records the SSH destination it was accepted for; a new
    // destination before anything was sent ends it unstarted, never there.
    let first = submit(&lab, "moved", "echo once >> runs.txt");
    assert_eq!(first["machine"]["target"], "lab-box");
    lab.ws
        .store
        .db
        .write()
        .unwrap()
        .execute("UPDATE machines SET data=json_set(data,'$.target','other-box') WHERE id='m1'", [])
        .unwrap();
    let ended = until(&lab, &lab.ssh, &first, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(ended["status"], "rejected", "{ended}");
    assert!(ended["reason"].as_str().unwrap().contains("SSH destination changed after this job was submitted"), "{ended}");
    assert!(ended["remote"]["startSentAt"].is_null());
    assert_eq!(starts(&lab), 0);
    assert!(!folder(&lab, &first).exists(), "nothing reached the machine");
}

#[tokio::test]
async fn a_remote_jobs_declared_resources_and_reservation_are_not_this_hosts() {
    let lab = lab();
    lab.ws
        .store
        .set_job_budget(Resources { cpu_millis: 1000, memory_mi_b: 512, swap_mi_b: 0 })
        .unwrap();
    // Far beyond this host's budget: accepted, as it is recorded, not admitted here.
    let big = create(&lab, input(&lab, "big", "sleep 2", json!({"resources":{"cpuMillis":64000,"memoryMiB":262144,"swapMiB":0}})));
    tick(&lab, &lab.ssh).await;
    assert_eq!(job(&lab, &big)["status"], "running");
    // A local job still gets this host's whole budget, and the local scan
    // never picks up a remote job.
    let local: Submit = serde_json::from_value(json!({"requestId":"local","taskId":"T-1","name":"local","cwd":"/workspace","argv":["/usr/bin/true"],"resources":{"cpuMillis":800,"memoryMiB":256,"swapMiB":0}})).unwrap();
    let local = lab
        .ws
        .store
        .create_job(Some("a"), local, json!({"cwd":"/workspace"}), json!({"id":"local-test","name":"test","suggestedBudget":{"cpuMillis":1000,"memoryMiB":512,"swapMiB":0}}), json!({"bootId":"boot"}))
        .unwrap();
    let started = lab.ws.store.reserve_next_job(None, None, None).unwrap().unwrap();
    assert_eq!(started["id"], local["id"]);
    assert!(lab.ws.store.reserve_next_job(None, None, None).unwrap().is_none());
    // Its working directory is on the machine: this host's disk check skips it.
    assert_eq!(lab.ws.store.live_job_cwds().unwrap(), ["/workspace"]);
    until(&lab, &lab.ssh, &big, |j| j["reserved"] == false).await;
}

#[tokio::test]
async fn a_lost_start_reply_leaves_it_unknown_and_the_same_attempt_is_found_never_started_twice() {
    let lab = lab();
    let first = submit(&lab, "lossy", "echo once >> runs.txt; sleep 2");
    // The machine started it, but the reply never came back.
    tick(&lab, &lab.lossy).await;
    let unknown = job(&lab, &first);
    assert_eq!((unknown["status"].as_str(), unknown["reserved"].as_bool()), (Some("unknown"), Some(true)));
    assert!(unknown["reason"].as_str().unwrap().starts_with("No acknowledgement from lab box for this start"));
    assert!(unknown["remote"]["startSentAt"].is_string());
    assert!(unknown["remote"]["acknowledged"].is_null());
    let running = until(&lab, &lab.ssh, &first, |j| j["status"] == "running").await;
    assert_eq!(running["attempt"], first["attempt"]);
    assert_eq!(running["remote"]["acknowledged"], true);
    until(&lab, &lab.ssh, &first, |j| j["status"] == "succeeded").await;
    assert_eq!(starts(&lab), 1);
}

#[tokio::test]
async fn a_start_that_never_arrived_is_fenced_so_not_started_is_certain() {
    let lab = lab();
    let first = submit(&lab, "dropped", "echo once >> runs.txt");
    tick(&lab, &lab.dropping).await;
    let unknown = job(&lab, &first);
    assert_eq!((unknown["status"].as_str(), unknown["reserved"].as_bool()), (Some("unknown"), Some(true)));
    let rejected = until(&lab, &lab.ssh, &first, |j| j["reserved"] == false).await;
    assert_eq!(rejected["status"], "rejected", "{rejected}");
    assert!(rejected["reason"].as_str().unwrap().contains("the start never reached it"));
    assert!(folder(&lab, &first).join("fenced.json").exists());
    // The same start arriving late is refused: nothing runs.
    let machine = lab.ws.store.machine("m1").unwrap();
    let workspace = lab.ws.store.workspace_id().unwrap();
    let mut late = remote::bound_for_tests(&rejected, &workspace, "start");
    for (key, value) in remote::spec(&rejected).as_object().unwrap() {
        late[key] = value.clone();
    }
    match remote::invoke(&lab.ssh, &machine, late).await {
        remote::Reply::Refused(message) => assert!(message.contains("gave up on this start"), "{message}"),
        other => panic!("{other:?}"),
    }
    assert_eq!(starts(&lab), 0);
}

#[tokio::test]
async fn a_core_that_stopped_between_steps_resumes_without_starting_twice_or_guessing() {
    let lab = lab();
    // Stopped after pinning the machine, before the start left: it is sent now, once.
    let pinned = submit(&lab, "pinned", "echo once >> runs.txt");
    let id = pinned["id"].as_str().unwrap();
    // The reserved job: its slot fixed the machine's mode, which its spec carries.
    let reserved = lab.ws.store.reserve_remote(id).unwrap().unwrap();
    let hello = json!({"action":"hello","root":crate::remote::DEFAULT_ROOT});
    let host = match remote::invoke(&lab.ssh, &lab.ws.store.machine("m1").unwrap(), hello).await {
        remote::Reply::Answer(reply) => reply["hostId"].clone(),
        other => panic!("{other:?}"),
    };
    let digest = remote::digest(&remote::spec(&reserved));
    lab.ws.store.remote_note(id, &pinned["attempt"], json!({"hostId":host,"digest":digest}), None).unwrap();
    // Nothing new starts there while Core drains for an update.
    lab.ws.admission.begin_drain("t108-drain").unwrap();
    tick(&lab, &lab.ssh).await;
    let held = job(&lab, &pinned);
    assert_eq!((held["status"].as_str(), held["remote"]["startSentAt"].is_null()), (Some("starting"), true), "{held}");
    assert_eq!(starts(&lab), 0);
    lab.ws.admission.reopen("t108-drain").unwrap();
    let done = until(&lab, &lab.ssh, &pinned, |j| j["reserved"] == false).await;
    assert_eq!(done["status"], "succeeded", "{done}");
    assert_eq!(starts(&lab), 1);
    // Stopped after recording the start, before it left: never re-sent, and
    // the fenced check shows it was not started.
    let marked = submit(&lab, "marked", "echo again >> runs.txt");
    let id = marked["id"].as_str().unwrap();
    lab.ws.store.reserve_remote(id).unwrap().unwrap();
    lab.ws
        .store
        .remote_note(id, &marked["attempt"], json!({"hostId":host,"digest":digest,"startSentAt":crate::model::now()}), None)
        .unwrap();
    let rejected = until(&lab, &lab.ssh, &marked, |j| j["reserved"] == false).await;
    assert_eq!(rejected["status"], "rejected", "{rejected}");
    assert_eq!(starts(&lab), 1);
}

/// SSH that cannot connect exits 255 without reading the request. Its own
/// message is the answer, not the pipe it closed: with a request larger than
/// a pipe holds, writing it always meets the closed pipe.
#[tokio::test]
async fn an_ssh_that_exits_before_reading_the_request_is_judged_by_what_it_said() {
    let lab = lab();
    let refused = script(
        lab.dir.path().join("ssh-refused"),
        "#!/bin/sh\necho 'ssh: connect to host lab-box port 22: Connection refused' >&2\nexit 255\n".into(),
    );
    let request = json!({"action": "hello", "padding": "x".repeat(256 * 1024)});
    match remote::invoke(&refused, &lab.ws.store.machine("m1").unwrap(), request).await {
        remote::Reply::NoAnswer(why) => assert!(why.contains("Connection refused"), "{why}"),
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn an_unreachable_machine_keeps_the_slot_is_told_once_and_the_same_attempt_is_checked_again() {
    let lab = lab();
    let first = submit(&lab, "steady", "sleep 3");
    tick(&lab, &lab.ssh).await;
    assert_eq!(job(&lab, &first)["status"], "running");
    tick(&lab, &lab.down).await;
    let unknown = job(&lab, &first);
    assert_eq!((unknown["status"].as_str(), unknown["reserved"].as_bool()), (Some("unknown"), Some(true)));
    assert!(unknown["reason"].as_str().unwrap().starts_with("lab box did not answer"), "{unknown}");
    assert!(unknown["result"]["evidence"]["error"].as_str().unwrap().contains("Connection refused"), "{unknown}");
    let told = unknown["notifications"]["unknown"].clone();
    assert!(told.is_string());
    tick(&lab, &lab.down).await;
    assert_eq!(job(&lab, &first)["notifications"]["unknown"], told, "told once");
    let again = until(&lab, &lab.ssh, &first, |j| j["status"] != "unknown").await;
    assert!(matches!(again["status"].as_str(), Some("running" | "succeeded")), "{again}");
    until(&lab, &lab.ssh, &first, |j| j["status"] == "succeeded").await;
}

#[tokio::test]
async fn a_name_that_now_reaches_another_machine_never_passes_for_the_attempt_or_releases_it() {
    let lab = lab();
    let first = submit(&lab, "pinned", "sleep 60");
    until(&lab, &lab.ssh, &first, |j| j["status"] == "running").await;
    let leader = read(folder(&lab, &first).join("started.json"))["pid"].as_i64().unwrap();
    tick(&lab, &lab.other).await;
    let unknown = job(&lab, &first);
    assert_eq!((unknown["status"].as_str(), unknown["reserved"].as_bool()), (Some("unknown"), Some(true)));
    assert!(unknown["reason"].as_str().unwrap().starts_with("lab box now reaches a different machine"), "{unknown}");
    // Cancel cannot reach the attempt there: it stays held, and nothing is stopped.
    cancel(&lab, &first);
    tick(&lab, &lab.other).await;
    tick(&lab, &lab.other).await;
    let held = job(&lab, &first);
    assert_eq!((held["status"].as_str(), held["reserved"].as_bool()), (Some("unknown"), Some(true)));
    assert!(alive(leader));
    // The name reaches the machine again: the cancel goes through.
    let cancelled = until(&lab, &lab.ssh, &first, |j| j["reserved"] == false).await;
    assert_eq!(cancelled["status"], "cancelled", "{cancelled}");
    assert!(gone(leader).await);
}

#[tokio::test]
async fn a_dead_supervisor_and_a_child_left_by_the_leader_keep_the_slot_until_cancel_stops_them() {
    let lab = lab();
    let first = submit(&lab, "orphan", "sleep 60 & echo $! > child.pid; while [ ! -e go ]; do sleep 0.05; done");
    until(&lab, &lab.ssh, &first, |j| j["status"] == "running").await;
    let child = pid_in(&lab, "child.pid").await as i64;
    let supervisor = read(folder(&lab, &first).join("supervisor.json"))["pid"].as_i64().unwrap();
    let leader = read(folder(&lab, &first).join("started.json"))["pid"].as_i64().unwrap();
    std::process::Command::new("kill").args(["-KILL", &supervisor.to_string()]).status().unwrap();
    assert!(gone(supervisor).await);
    tick(&lab, &lab.ssh).await;
    let lost = job(&lab, &first);
    assert_eq!((lost["status"].as_str(), lost["reserved"].as_bool()), (Some("unknown"), Some(true)));
    assert!(lost["reason"].as_str().unwrap().contains("its command is still running"), "{lost}");
    let told = lost["notifications"]["unknown"].clone();
    // The leader exits; its sleep child is still there: no outcome, no release.
    std::fs::write(lab.work.join("go"), "").unwrap();
    assert!(gone(leader).await);
    tick(&lab, &lab.ssh).await;
    let left = job(&lab, &first);
    assert_eq!((left["status"].as_str(), left["reserved"].as_bool()), (Some("unknown"), Some(true)));
    assert!(left["reason"].as_str().unwrap().contains("1 process(es) of its group are still running"), "{left}");
    assert!(alive(child));
    tick(&lab, &lab.ssh).await;
    assert_eq!(job(&lab, &first)["reason"], left["reason"]);
    assert!(told.is_string());
    cancel(&lab, &first);
    let cancelled = until(&lab, &lab.ssh, &first, |j| j["reserved"] == false).await;
    assert_eq!(cancelled["status"], "cancelled", "{cancelled}");
    assert!(cancelled["reason"].as_str().unwrap().contains("its supervisor was gone"));
    assert!(gone(child).await);
}

/// A supervisor that is gone does not take the timeout with it: before the
/// deadline it recorded the attempt is unknown and keeps its slot; the first
/// check after it stops the command's group and records the timeout, which
/// releases the slot. The unknown is told once, the timeout once. On macOS
/// too: the deadline is on one clock for every process (YN-144).
#[tokio::test]
async fn a_lost_attempt_still_running_at_its_timeout_is_stopped_and_released_at_the_next_check() {
    let lab = lab();
    let first = create(&lab, input(&lab, "overdue", "exec sleep 60", json!({"timeoutSeconds": 5})));
    until(&lab, &lab.ssh, &first, |j| j["status"] == "running").await;
    let since = std::time::Instant::now();
    let supervisor = read(folder(&lab, &first).join("supervisor.json"))["pid"].as_i64().unwrap();
    let leader = read(folder(&lab, &first).join("started.json"))["pid"].as_i64().unwrap();
    std::process::Command::new("kill").args(["-KILL", &supervisor.to_string()]).status().unwrap();
    assert!(gone(supervisor).await);
    tick(&lab, &lab.ssh).await;
    let lost = job(&lab, &first);
    assert_eq!((lost["status"].as_str(), lost["reserved"].as_bool()), (Some("unknown"), Some(true)), "{lost}");
    assert!(lost["reason"].as_str().unwrap().contains("its command is still running"), "{lost}");
    let told = lost["notifications"]["unknown"].clone();
    assert!(told.is_string(), "{lost}");
    // Its deadline was taken just after it was seen running.
    tokio::time::sleep((Duration::from_secs(5 + 2)).saturating_sub(since.elapsed())).await;
    tick(&lab, &lab.ssh).await;
    let ended = job(&lab, &first);
    assert_eq!((ended["status"].as_str(), ended["reserved"].as_bool()), (Some("failed"), Some(false)), "{ended}");
    assert_eq!(ended["reason"], "timeout after 5 s; its supervisor was gone, so its process group was stopped here");
    assert!(gone(leader).await);
    assert_eq!(ended["notifications"]["unknown"], told, "{ended}");
    assert!(ended["notifications"]["failed"].is_string(), "{ended}");
    tick(&lab, &lab.ssh).await;
    assert_eq!(job(&lab, &first)["notifications"], ended["notifications"]);
}

/// A cancel of a lost attempt whose command ignores TERM is not settled by
/// the call that sends it TERM (4 s); Core asks again at its next check, and
/// that call KILLs it, 5 s after the first TERM: cancelled, slot released. On
/// macOS too: the first TERM's time is on one clock for every process (YN-144).
#[tokio::test]
async fn a_cancel_of_a_lost_attempt_that_ignores_term_is_settled_at_a_later_check() {
    let lab = lab();
    let first = submit(&lab, "stubborn", "trap '' TERM; exec sleep 60");
    until(&lab, &lab.ssh, &first, |j| j["status"] == "running").await;
    let supervisor = read(folder(&lab, &first).join("supervisor.json"))["pid"].as_i64().unwrap();
    let leader = read(folder(&lab, &first).join("started.json"))["pid"].as_i64().unwrap();
    std::process::Command::new("kill").args(["-KILL", &supervisor.to_string()]).status().unwrap();
    assert!(gone(supervisor).await);
    cancel(&lab, &first);
    tick(&lab, &lab.ssh).await;
    let held = job(&lab, &first);
    assert_eq!((held["status"].as_str(), held["reserved"].as_bool()), (Some("unknown"), Some(true)), "{held}");
    assert!(alive(leader));
    tick(&lab, &lab.ssh).await;
    let cancelled = job(&lab, &first);
    assert_eq!((cancelled["status"].as_str(), cancelled["reserved"].as_bool()), (Some("cancelled"), Some(false)), "{cancelled}");
    assert!(cancelled["reason"].as_str().unwrap().contains("its supervisor was gone"), "{cancelled}");
    assert!(gone(leader).await);
    assert!(cancelled["notifications"]["cancelled"].is_string(), "{cancelled}");
}

/// A lost attempt's deadline written before its records named their clock
/// (an older helper's supervisor): on Linux it was CLOCK_MONOTONIC already,
/// so it still applies; on macOS it was that process's own clock, which no
/// other process can read, so it is never applied in the supervisor's place
/// and the attempt keeps its slot until a cancel, as before (YN-144).
#[tokio::test]
async fn a_lost_attempts_deadline_from_before_the_clock_was_named_keeps_its_meaning() {
    let lab = lab();
    // Its own timeout far off, so that only the rewritten deadline can pass.
    let first = create(&lab, input(&lab, "unmarked", "exec sleep 60", json!({"timeoutSeconds": 30})));
    until(&lab, &lab.ssh, &first, |j| j["status"] == "running").await;
    let attempt = folder(&lab, &first);
    let supervisor = read(attempt.join("supervisor.json"))["pid"].as_i64().unwrap();
    let leader = read(attempt.join("started.json"))["pid"].as_i64().unwrap();
    std::process::Command::new("kill").args(["-KILL", &supervisor.to_string()]).status().unwrap();
    assert!(gone(supervisor).await);
    // As an older supervisor wrote it: no clock, and long past on this one.
    let mut deadline = read(attempt.join("deadline.json"));
    assert_eq!(deadline["clock"], "CLOCK_MONOTONIC", "{deadline}");
    deadline.as_object_mut().unwrap().remove("clock");
    deadline["monotonic"] = json!(0.5);
    std::fs::write(attempt.join("deadline.json"), deadline.to_string()).unwrap();
    tick(&lab, &lab.ssh).await;
    let checked = job(&lab, &first);
    if cfg!(target_os = "macos") {
        assert_eq!((checked["status"].as_str(), checked["reserved"].as_bool()), (Some("unknown"), Some(true)), "{checked}");
        assert!(alive(leader));
        cancel(&lab, &first);
        let cancelled = until(&lab, &lab.ssh, &first, |j| j["reserved"] == false).await;
        assert_eq!(cancelled["status"], "cancelled", "{cancelled}");
    } else {
        assert_eq!((checked["status"].as_str(), checked["reserved"].as_bool()), (Some("failed"), Some(false)), "{checked}");
        assert_eq!(checked["reason"], "timeout after 30 s; its supervisor was gone, so its process group was stopped here");
    }
    assert!(gone(leader).await);
}

#[tokio::test]
async fn a_restarted_machine_interrupts_the_attempt_and_an_unclear_record_keeps_the_slot() {
    let lab = lab();
    let first = submit(&lab, "reboot", "sleep 60");
    until(&lab, &lab.ssh, &first, |j| j["status"] == "running").await;
    let interrupted = until(&lab, &lab.rebooted, &first, |j| j["reserved"] == false).await;
    assert_eq!(interrupted["status"], "interrupted", "{interrupted}");
    assert!(interrupted["reason"].as_str().unwrap().contains("machine restarted"));
    let unclear = submit(&lab, "unclear", "sleep 60");
    until(&lab, &lab.ssh, &unclear, |j| j["status"] == "running").await;
    std::fs::write(folder(&lab, &unclear).join("intent.json"), "{").unwrap();
    tick(&lab, &lab.ssh).await;
    let held = job(&lab, &unclear);
    assert_eq!((held["status"].as_str(), held["reserved"].as_bool()), (Some("unknown"), Some(true)));
    assert!(held["reason"].as_str().unwrap().contains("record on lab box is unclear"), "{held}");
    cancel(&lab, &unclear);
    tick(&lab, &lab.ssh).await;
    assert_eq!(job(&lab, &unclear)["reserved"], true, "an unclear record is never released");
}

#[tokio::test]
async fn a_record_lost_after_it_was_acknowledged_keeps_the_slot_even_when_cancelled() {
    let lab = lab();
    let first = submit(&lab, "lost", "sleep 60");
    until(&lab, &lab.ssh, &first, |j| j["status"] == "running").await;
    // Its supervisor and command stopped and its folder removed there, by hand.
    let supervisor = read(folder(&lab, &first).join("supervisor.json"))["pid"].as_i64().unwrap();
    std::process::Command::new("kill").args(["-KILL", &supervisor.to_string()]).status().unwrap();
    assert!(gone(supervisor).await);
    let started = read(folder(&lab, &first).join("started.json"));
    for pid in members(&started) {
        std::process::Command::new("kill").args(["-KILL", &pid.to_string()]).status().unwrap();
    }
    std::fs::remove_dir_all(folder(&lab, &first)).unwrap();
    tick(&lab, &lab.ssh).await;
    let lost = job(&lab, &first);
    assert_eq!((lost["status"].as_str(), lost["reserved"].as_bool()), (Some("unknown"), Some(true)));
    assert!(lost["reason"].as_str().unwrap().contains("gone although the machine had acknowledged it"), "{lost}");
    // A cancel is no fence: never "nothing was started", never released.
    cancel(&lab, &first);
    tick(&lab, &lab.ssh).await;
    tick(&lab, &lab.ssh).await;
    let held = job(&lab, &first);
    assert_eq!((held["status"].as_str(), held["reserved"].as_bool()), (Some("unknown"), Some(true)), "{held}");
    assert!(!folder(&lab, &first).exists(), "nothing was written there");
}

#[tokio::test]
async fn cancel_stops_the_attempts_process_tree_on_the_machine() {
    let lab = lab();
    let first = submit(&lab, "tree", "sleep 60 & echo $! > child.pid; sleep 60");
    until(&lab, &lab.ssh, &first, |j| j["status"] == "running").await;
    let child = pid_in(&lab, "child.pid").await as i64;
    cancel(&lab, &first);
    let cancelled = until(&lab, &lab.ssh, &first, |j| j["reserved"] == false).await;
    assert_eq!(cancelled["status"], "cancelled", "{cancelled}");
    assert!(!alive(child), "the backgrounded child of the command is gone too");
    // A cancel before anything was sent there needs no machine at all.
    let early = submit(&lab, "early", "echo never >> runs.txt");
    lab.ws.store.reserve_remote(early["id"].as_str().unwrap()).unwrap().unwrap();
    cancel(&lab, &early);
    let cancelled = until(&lab, &lab.down, &early, |j| j["reserved"] == false).await;
    assert_eq!(cancelled["status"], "cancelled", "{cancelled}");
    assert_eq!(starts(&lab), 0);
}

#[tokio::test]
async fn failures_and_refusals_are_outcomes_and_slots_are_per_machine() {
    let lab = lab();
    let failing = submit(&lab, "failing", "echo DONE; exit 4");
    let done = until(&lab, &lab.ssh, &failing, |j| j["reserved"] == false).await;
    assert_eq!((done["status"].as_str(), done["reason"].as_str()), (Some("failed"), Some("exit-code 4")));
    // An empty later argument, as Core accepts it, reaches the command.
    let empty = create(&lab, input(&lab, "empty", "", json!({"argv":["/bin/sh","-c","printf '[%s]' \"$1\"","sh",""]})));
    let ran = until(&lab, &lab.ssh, &empty, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(ran["status"], "succeeded", "{ran}");
    assert_eq!(ssh_logs(&lab, &ran, &lab.ssh).await.unwrap()["text"], "[]");
    // A working directory missing there: refused, nothing started, nothing held.
    let missing = create(&lab, input(&lab, "missing", "true", json!({"cwd":"/nonexistent/folder"})));
    let refused = until(&lab, &lab.ssh, &missing, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(refused["status"], "rejected");
    assert!(refused["reason"].as_str().unwrap().contains("does not exist on this machine"), "{refused}");
    let jobs: Vec<Value> = (0..3).map(|i| submit(&lab, &format!("slot{i}"), "sleep 2")).collect();
    tick(&lab, &lab.ssh).await;
    let states: Vec<String> = jobs.iter().map(|j| job(&lab, j)["status"].as_str().unwrap().to_owned()).collect();
    assert_eq!(states, ["running", "running", "queued"]);
    assert_eq!(job(&lab, &jobs[2])["reason"], "Waiting for a slot on lab box: 2 of 2 in use");
    until(&lab, &lab.ssh, &jobs[2], |j| j["status"] == "succeeded").await;
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn remote_requests_are_checked_and_pause_and_stages_are_unavailable() {
    let lab = lab();
    for (extra, message) in [
        (json!({"machineId":"windows","cwd":"C:\\work","gpu":{"memoryMiB":1000}}), "GPU admission is not available on Windows on this PC"),
        (json!({"exclusive":true}), "exclusive applies to this host"),
        (json!({"machineId":"windows","cwd":"C:\\work","guardGit":true}), "guardGit is not available on Windows on this PC"),
        (json!({"machineId":"windows","cwd":"C:\\work","guardPaths":["src"]}), "guardPaths narrows guardGit, which is not available on Windows"),
        (json!({"machineId":"windows","cwd":"C:\\work","outputs":["a.txt"]}), "outputs are not available on Windows on this PC"),
        // On Windows, paths of that PC with its separators (T-108).
        (json!({"machineId":"windows","cwd":"C:\\work","inputs":["..\\a.txt"]}), "inputs on Windows are drive paths"),
        (json!({"machineId":"windows","cwd":"C:\\work","inputs":["\\a.txt"]}), "inputs on Windows are drive paths"),
        (json!({"machineId":"windows","cwd":"C:\\work","inputs":["D:a.txt"]}), "inputs on Windows are drive paths"),
        (json!({"machineId":"windows","cwd":"C:\\work","artifacts":[{"path":"C:\\a.json"}]}), "artifacts on Windows are paths relative to cwd"),
        (json!({"machineId":"windows","cwd":"C:\\work","artifacts":[{"path":"out\\..\\..\\a.json"}]}), "artifacts on Windows are paths relative to cwd"),
        (json!({"machineId":"windows","cwd":"C:\\work","artifacts":[{"path":"a.json:stream"}]}), "artifacts on Windows are paths relative to cwd"),
        (json!({"machineId":"windows","cwd":"C:\\work","checkpoint":{"graceSeconds":10,"stoppedExitCode":75}}),
            "Stop at a checkpoint is not available on Windows on this PC"),
        (json!({"machineId":"mac","checkpoint":{"graceSeconds":10,"stoppedExitCode":75}}), "Stop at a checkpoint is not available on a macOS Core"),
    ] {
        let error = input(&lab, "bad", "true", extra).validate().unwrap_err().to_string();
        assert!(error.contains(message), "{error}");
    }
    // On an SSH machine a checkpoint is saved there (YN-280).
    input(&lab, "ok", "true", json!({"checkpoint":{"graceSeconds":10,"stoppedExitCode":75}})).validate().unwrap();
    // On an SSH machine inputs and artifacts are files there (T-108), and
    // its helper reads Git there (YN-83 S2).
    input(&lab, "ok", "true", json!({"inputs":["a.txt"],"artifacts":[{"path":"a.json","format":"json"}]})).validate().unwrap();
    input(&lab, "ok", "true", json!({"guardGit":true,"guardPaths":["src"]})).validate().unwrap();
    input(&lab, "ok", "true", json!({"outputs":["out/report.txt"]})).validate().unwrap();
    // And on Windows, files of that PC.
    input(&lab, "ok", "true", json!({"machineId":"windows","cwd":"C:\\work","inputs":["a.txt","data\\b.bin","D:\\shared\\c.txt"],
        "artifacts":[{"path":"out\\result.json","format":"json"},{"path":"out/lines.jsonl","format":"jsonl"}]})).validate().unwrap();
    // A run's stages may run on an SSH machine (YN-83 S2), by a remote Job's
    // rules, never on Windows, and a stage with the stages it needs on one machine.
    let run = |stages: Value| -> anyhow::Result<()> {
        let run: runs::RunSubmit = serde_json::from_value(json!({"requestId":"run","taskId":"T-1","name":"Remote run","stages":stages}))?;
        run.validate()
    };
    let stage = |key: &str, extra: Value| {
        let mut stage = json!({"key":key,"cwd":"/workspace","argv":["/usr/bin/true"],"guardGit":false,
            "resources":{"cpuMillis":200,"memoryMiB":64,"swapMiB":0}});
        for (name, value) in extra.as_object().unwrap() {
            stage[name] = value.clone();
        }
        stage
    };
    run(json!([stage("a", json!({"machineId":"m1"})), stage("b", json!({"machineId":"m1","needs":["a"]}))])).unwrap();
    // A GPU stage and a stage with a checkpoint run there too (YN-280).
    run(json!([stage("a", json!({"machineId":"m1","gpu":{"memoryMiB":1000}}))])).unwrap();
    run(json!([stage("a", json!({"machineId":"m1","checkpoint":{"graceSeconds":10,"stoppedExitCode":75},"timeoutSeconds":60}))])).unwrap();
    // An alias is resolved before the one-machine rule is applied for good.
    run(json!([stage("a", json!({"machineId":"agent"})), stage("b", json!({"machineId":"m1","needs":["a"]}))])).unwrap();
    for (stages, message) in [
        (json!([stage("a", json!({"machineId":"windows"}))]), "Stage a: stages do not run on Windows on this PC"),
        (json!([stage("a", json!({"machineId":"m1"})), stage("b", json!({"needs":["a"]}))]),
            "Stage b: its upstream stage a runs on another machine; a stage reads its upstream files where they are"),
        (json!([stage("a", json!({"machineId":"m1","exclusive":true}))]), "Stage a: exclusive applies to this host's jobs only"),
        (json!([stage("a", json!({"machineId":"windows","checkpoint":{"graceSeconds":10,"stoppedExitCode":75}}))]),
            "Stage a: stages do not run on Windows on this PC"),
    ] {
        let error = run(stages).unwrap_err().to_string();
        assert!(error.starts_with(message), "{error}");
    }
    let first = submit(&lab, "pausable", "sleep 5");
    until(&lab, &lab.ssh, &first, |j| j["status"] == "running").await;
    // No scope of its own on this machine (the lab's account holds nothing).
    let error = lab.ws.store.request_job_pause(first["id"].as_str().unwrap(), false).unwrap_err().to_string();
    assert!(error.starts_with("Pause is not available for this job on lab box: it runs without a scope of its own there"), "{error}");
    cancel(&lab, &first);
    until(&lab, &lab.ssh, &first, |j| j["reserved"] == false).await;
}

#[tokio::test]
async fn machine_edits_and_removal_wait_for_the_remote_jobs_that_run_there() {
    let lab = lab();
    let first = submit(&lab, "guarded", "sleep 3");
    let moved = || RemoteMachine { target: "other-box".into(), ..lab.ws.store.machine("m1").unwrap() };
    // Queued, then running: neither removed nor pointed elsewhere (T-111's
    // guards, which count jobs by executor.machineId).
    for state in ["queued", "running"] {
        if state == "running" {
            until(&lab, &lab.ssh, &first, |j| j["status"] == "running").await;
        }
        assert_eq!(job(&lab, &first)["status"], state);
        let error = lab.ws.store.remove_machine("m1").unwrap_err().to_string();
        assert!(error.contains("Jobs still run on this machine"), "{state}: {error}");
        let error = lab.ws.store.update_machine(&moved()).unwrap_err().to_string();
        assert!(error.contains("change its SSH destination once they finish"), "{state}: {error}");
    }
    // A new name is fine; the job keeps the name it was accepted with.
    lab.ws.store.update_machine(&RemoteMachine { name: "lab box 2".into(), ..lab.ws.store.machine("m1").unwrap() }).unwrap();
    // Unknown (the machine does not answer) still holds the machine.
    tick(&lab, &lab.down).await;
    assert_eq!(job(&lab, &first)["status"], "unknown");
    assert!(lab.ws.store.remove_machine("m1").unwrap_err().to_string().contains("Jobs still run on this machine"));
    let done = until(&lab, &lab.ssh, &first, |j| j["reserved"] == false).await;
    assert_eq!(done["status"], "succeeded", "{done}");
    // Finished: the machine can change and go; a later submission is refused
    // in its own insert transaction.
    lab.ws.store.update_machine(&moved()).unwrap();
    lab.ws.store.remove_machine("m1").unwrap();
    let error = lab
        .ws
        .store
        .create_job(Some("a"), input(&lab, "after", "true", json!({})), json!({"cwd":lab.work,"remote":true}), Value::Null, remote::capabilities())
        .unwrap_err()
        .to_string();
    assert!(error.contains("not a registered SSH machine"), "{error}");
}

#[tokio::test]
async fn a_machine_that_cannot_run_the_helper_is_not_started() {
    let lab = lab();
    // No python3, or one too old for the helper: final at hello, nothing sent.
    for (name, program) in [("nopython", &lab.nopython), ("oldpython", &lab.oldpython)] {
        let refused = submit(&lab, name, "echo never >> runs.txt");
        let ended = until(&lab, program, &refused, |j| j["reserved"] == false && j["status"] != "queued").await;
        assert_eq!(ended["status"], "rejected", "{ended}");
        let reason = ended["reason"].as_str().unwrap();
        let (why, shell) = if name == "nopython" {
            ("it has no usable python3", "python3: not found")
        } else {
            ("its python3 is too old for the Jobs helper, which needs 3.6 or newer", "SyntaxError")
        };
        assert!(reason.starts_with(&format!("Not started on lab box: {why}")) && reason.contains(shell), "{ended}");
        assert!(ended["remote"]["startSentAt"].is_null());
    }
    assert_eq!(starts(&lab), 0);
    // A helper that fails for another reason at hello (here killed) may pass:
    // nothing was sent, so the job waits and asks again.
    let later = submit(&lab, "later", "echo once >> runs.txt");
    tick(&lab, &lab.crashy).await;
    let waiting = job(&lab, &later);
    assert_eq!((waiting["status"].as_str(), waiting["reserved"].as_bool()), (Some("starting"), Some(true)), "{waiting}");
    assert!(waiting["reason"].as_str().unwrap().starts_with("Waiting for lab box to answer before starting"), "{waiting}");
    assert!(waiting["remote"]["startSentAt"].is_null() && waiting["remote"]["hostId"].is_null());
    until(&lab, &lab.ssh, &later, |j| j["status"] == "succeeded").await;
    assert_eq!(starts(&lab), 1);
    // A helper that breaks once the start was sent is no answer: unknown, held.
    let held = submit(&lab, "held", "sleep 5");
    until(&lab, &lab.ssh, &held, |j| j["status"] == "running").await;
    tick(&lab, &lab.oldpython).await;
    let unknown = job(&lab, &held);
    assert_eq!((unknown["status"].as_str(), unknown["reserved"].as_bool()), (Some("unknown"), Some(true)), "{unknown}");
    until(&lab, &lab.ssh, &held, |j| j["status"] == "succeeded").await;
}

#[tokio::test]
async fn what_a_login_script_prints_never_passes_for_a_reply() {
    let lab = lab();
    let first = submit(&lab, "noisy", "echo begin; echo once >> runs.txt");
    let done = until(&lab, &lab.banner, &first, |j| j["reserved"] == false).await;
    assert_eq!(done["status"], "succeeded", "{done}");
    assert_eq!(ssh_logs(&lab, &done, &lab.banner).await.unwrap()["text"], "begin\n");
    assert_eq!(starts(&lab), 1);
    // Forged "succeeded" replies printed by a login script, and no helper: never an outcome.
    let held = submit(&lab, "forged", "sleep 3");
    until(&lab, &lab.ssh, &held, |j| j["status"] == "running").await;
    tick(&lab, &lab.forged).await;
    let unknown = job(&lab, &held);
    assert_eq!((unknown["status"].as_str(), unknown["reserved"].as_bool()), (Some("unknown"), Some(true)), "{unknown}");
    let done = until(&lab, &lab.ssh, &held, |j| j["reserved"] == false).await;
    assert_eq!((done["status"].as_str(), done["reason"].as_str()), (Some("succeeded"), Some("success")), "{done}");
}

/// YN-83: the unusable-python check moved into its own function for the
/// remote session; Jobs keeps its order and every message as it was.
#[test]
fn unusable_python_keeps_the_jobs_order_and_messages() {
    use remote::{parse_reply, unusable_python, Reply, UnusablePython};
    assert_eq!(unusable_python(127, "xcrun: error: invalid active developer path"), Some(UnusablePython::Missing));
    assert_eq!(unusable_python(126, ""), Some(UnusablePython::Missing));
    assert_eq!(unusable_python(1, "SyntaxError: invalid syntax\nxcrun: error"), Some(UnusablePython::TooOld));
    assert_eq!(unusable_python(2, "SyntaxError: invalid syntax"), None);
    assert_eq!(unusable_python(2, "xcode-select: note: no developer tools were found"), Some(UnusablePython::StandIn));
    assert_eq!(unusable_python(1, "Traceback: KeyError"), None);
    let message = |code: i32, stderr: &str| match parse_reply(Some(code), b"", stderr, "n") {
        Reply::Unusable(message) => format!("unusable: {message}"),
        Reply::Broken(message) => format!("broken: {message}"),
        other => format!("{other:?}"),
    };
    assert_eq!(message(127, "sh: python3: not found"), "unusable: it has no usable python3 (sh: python3: not found)");
    assert_eq!(message(1, "SyntaxError: x"), "unusable: its python3 is too old for the Jobs helper, which needs 3.6 or newer (SyntaxError: x)");
    assert_eq!(
        message(1, "xcrun: error: y"),
        "unusable: its python3 is Apple's stand-in, which runs nothing until the Command Line Tools are installed (xcode-select --install) (xcrun: error: y)"
    );
    assert_eq!(message(2, "SyntaxError: x"), "broken: the helper there exited 2: SyntaxError: x");
}

#[test]
fn a_reply_is_one_complete_line_with_the_calls_nonce_and_a_matching_exit() {
    use remote::{parse_reply, Reply};
    let nonce = "0123456789abcdef0123456789abcdef";
    let frame = |with: &str, body: &str| format!("YUZUNO-JOBS-REPLY {with} {body}\n");
    let ok = frame(nonce, r#"{"status":"running"}"#);
    let parse = |code: i32, out: String| parse_reply(Some(code), out.as_bytes(), "stderr", nonce);
    // What login scripts print before the reply is ignored.
    assert!(matches!(parse(0, format!("Welcome\n(base) conda\n{ok}")), Reply::Answer(v) if v["status"] == "running"));
    // A forged line, unmarked by this call's nonce, is never a reply and never displaces it.
    let other = frame("ffffffffffffffffffffffffffffffff", r#"{"status":"terminal"}"#);
    for forged in [String::from("YUZUNO-JOBS-REPLY {\"status\":\"terminal\"}\n"), other] {
        assert!(matches!(parse(0, forged.clone()), Reply::Broken(_)), "{forged}");
        assert!(matches!(parse(0, forged.clone() + &ok), Reply::Answer(v) if v["status"] == "running"), "{forged}");
        assert!(matches!(parse(0, ok.clone() + &forged), Reply::Answer(v) if v["status"] == "running"), "{forged}");
    }
    // Two replies, a cut-off last line, JSON cut short or not an object: none.
    assert!(matches!(parse(0, ok.clone() + &ok), Reply::Broken(m) if m.contains("more than one reply")));
    assert!(matches!(parse(0, ok.trim_end().to_owned()), Reply::Broken(_)));
    assert!(matches!(parse(0, frame(nonce, r#"{"status":"run"#)), Reply::Broken(_)));
    assert!(matches!(parse(0, frame(nonce, "[1]")), Reply::Broken(_)));
    // The exit status must match: an answer only with 0, a refusal only with 3.
    let refusal = frame(nonce, r#"{"error":"nothing was started"}"#);
    assert!(matches!(parse(3, refusal.clone()), Reply::Refused(m) if m == "nothing was started"));
    assert!(matches!(parse(0, refusal), Reply::Broken(_)));
    assert!(matches!(parse(3, ok.clone()), Reply::Broken(_)));
    assert!(matches!(parse(1, ok.clone()), Reply::Broken(m) if m.contains("exited 1")));
    // Only the shell's "no python3" (127, 126) or a SyntaxError (too old) means
    // the machine cannot run the helper; any other failure may pass.
    assert!(matches!(parse(127, String::new()), Reply::Unusable(m) if m.starts_with("it has no usable python3")));
    assert!(matches!(parse(126, String::new()), Reply::Unusable(_)));
    let too_old = parse_reply(Some(1), b"", "  File \"<string>\", line 4\nSyntaxError: invalid syntax", nonce);
    assert!(matches!(too_old, Reply::Unusable(m) if m.starts_with("its python3 is too old")));
    assert!(matches!(parse(137, String::new()), Reply::Broken(m) if m.contains("exited 137")));
    // Not reached, or ended by a signal: no answer rather than a broken helper.
    assert!(matches!(parse(255, ok.clone()), Reply::NoAnswer(_)));
    assert!(matches!(parse_reply(None, ok.as_bytes(), "", nonce), Reply::NoAnswer(_)));
    // Over the reply limit: none, whatever it holds.
    assert!(matches!(parse(0, "x".repeat(256 * 1024) + &ok), Reply::Broken(m) if m.contains("KiB")));
}

#[cfg(target_os = "linux")]
#[test]
fn the_remote_helper_on_its_own() {
    let script = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../acceptance/remote-jobs/helper_test.py");
    let output = std::process::Command::new("/usr/bin/python3").arg(script).output().unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
}

/// A stand-in for the native Windows helper, run with the request on stdin.
fn windows_helper(lab: &Lab, name: &str, body: &str) -> String {
    let source = lab.dir.path().join(format!("{name}.py"));
    std::fs::write(&source, body).unwrap();
    script(lab.dir.path().join(name), format!("#!/bin/sh\nexec /usr/bin/python3 {}\n", source.display()))
}

/// Answers hello as a machine of its own and refuses everything else, so
/// nothing is ever started.
const HELLO_ONLY: &str = r#"
import json, sys
request = json.load(sys.stdin)
mark = "YUZUNO-JOBS-REPLY %s " % request["replyNonce"]
if request.get("action") == "hello":
    print(mark + json.dumps({"status": "hello", "protocol": 1, "hostId": "w" * 64, "bootId": "2026-10-18T00:00:00Z"}))
    sys.exit(0)
print(mark + json.dumps({"error": "this stand-in starts nothing"}))
sys.exit(3)
"#;

#[tokio::test]
async fn a_windows_helper_of_another_protocol_never_gets_a_start() {
    let lab = lab();
    let older = windows_helper(&lab, "windows-older", &HELLO_ONLY.replace("\"protocol\": 1", "\"protocol\": 0"));
    let queued = create_windows(&lab, windows_input("older", r"C:\work"));
    let ended = until(&lab, &older, &queued, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(ended["status"], "rejected", "{ended}");
    assert_eq!(ended["reason"],
        "Not started on Windows on this PC: its helper speaks protocol 0, and this Core needs 1; nothing was sent there", "{ended}");
    assert!(ended["remote"]["startSentAt"].is_null() && ended["remote"]["hostId"].is_null(), "{ended}");
}

/// Answers inspect as windows_job.cs does: each input's final path on
/// Windows, or a problem (paths naming one: "missing…", "linux…" for a reply
/// with a Linux path).
const INSPECTING: &str = r#"
import json, sys
request = json.load(sys.stdin)
mark = "YUZUNO-JOBS-REPLY %s " % request["replyNonce"]
if request.get("action") != "inspect":
    print(mark + json.dumps({"error": "this stand-in only inspects"}))
    sys.exit(3)
files = []
for path in request["inputs"]:
    if path.startswith("missing"):
        files.append({"path": path, "problem": "missing"})
    else:
        final = "/home/u/" + path if path.startswith("linux") else request["cwd"] + "\\" + path
        files.append({"path": path, "absolutePath": final, "sha256": "a" * 64, "bytes": 1})
print(mark + json.dumps({"status": "inspected", "cwd": request["cwd"], "files": files, "totalBytes": len(files), "hostId": "w" * 64}))
"#;

/// Inputs on Windows are files of that PC, read by its own helper at submit
/// (inspect), never on this host or through /mnt: frozen with the final path
/// Windows gave, and the submit refused when one cannot be. The start then
/// carries them and the declared artifacts (v3).
#[tokio::test]
async fn windows_inputs_are_frozen_by_its_own_helper_and_go_with_the_start() {
    let lab = lab();
    let helper = remote::WindowsHelper::trusting(&windows_helper(&lab, "windows-inspect", INSPECTING));
    let programs = remote::Programs { ssh: &lab.ssh, windows: Some(&helper), mux: None, mac: remote::MAC_TOOLS };
    let snapshot = remote::remote_snapshot(&lab.ws, &programs, "windows", r"C:\work", &["a.txt".into()]).await.unwrap();
    assert_eq!((snapshot["frozenOn"]["kind"].as_str(), snapshot["hostId"].as_str()), (Some("windows"), Some("w".repeat(64).as_str())));
    assert_eq!(snapshot["files"][0]["absolutePath"], r"C:\work\a.txt");
    let error = remote::remote_snapshot(&lab.ws, &programs, "windows", r"C:\work", &["missing.txt".into()]).await.unwrap_err().to_string();
    assert_eq!(error, "Inputs on Windows on this PC cannot be frozen, so nothing was submitted: missing.txt: missing");
    let error = remote::remote_snapshot(&lab.ws, &programs, "windows", r"C:\work", &["linux.txt".into()]).await.unwrap_err().to_string();
    assert!(error.ends_with("its reply does not name each input with its digest"), "{error}");
    // No helper in this Core: nothing is read anywhere, and nothing is submitted.
    let none = remote::Programs { ssh: &lab.ssh, windows: None, mux: None, mac: remote::MAC_TOOLS };
    let error = remote::remote_snapshot(&lab.ws, &none, "windows", r"C:\work", &["a.txt".into()]).await.unwrap_err().to_string();
    assert!(error.starts_with("The inputs could not be read on Windows on this PC, so nothing was submitted"), "{error}");
    // The start carries the frozen inputs and the artifacts, so its digest is v3.
    let mut input = windows_input("io", r"C:\work");
    input.inputs = vec!["a.txt".into()];
    input.artifacts = serde_json::from_value(json!([{"path": "out\\r.json", "format": "json"}])).unwrap();
    input.validate().unwrap();
    let job = lab.ws.store.create_job(Some("a"), input, snapshot, Value::Null, remote::windows_capabilities()).unwrap();
    // Bound at submit, as on an SSH machine: an older Core never starts it unchecked.
    assert!(job["remote"]["prebound"].is_object(), "{job}");
    let spec = remote::spec(&job);
    assert_eq!(job["remote"]["digest"].as_str(), Some(remote::digest(&spec).as_str()));
    assert_eq!(spec["inputs"], json!([{"path": "a.txt", "absolutePath": r"C:\work\a.txt", "sha256": "a".repeat(64)}]));
    assert_eq!(spec["artifacts"], json!([{"path": "out\\r.json", "format": "json", "minBytes": 1}]));
    let mut without = spec.clone();
    without.as_object_mut().unwrap().retain(|key, _| key != "inputs" && key != "artifacts");
    assert_ne!(remote::digest(&spec), remote::digest(&without));
}

/// One pass with this Core's Windows helper, or none.
async fn windows_tick(lab: &Lab, helper: Option<&remote::WindowsHelper>) {
    lab.ws.jobs.remote_seen.lock().unwrap().clear();
    remote::tick_with(&lab.ws, &remote::Programs { ssh: &lab.ssh, windows: helper, mux: None, mac: remote::MAC_TOOLS }).await.unwrap();
}

#[tokio::test]
async fn only_the_trusted_windows_helper_is_ever_run() {
    let lab = lab();
    // None in this Core's release: nothing is run, and that is final.
    let none = create_windows(&lab, windows_input("none", r"C:\work"));
    windows_tick(&lab, None).await;
    let ended = job(&lab, &none);
    assert_eq!(ended["status"], "rejected", "{ended}");
    assert_eq!(ended["reason"], "Not started on Windows on this PC: this Core has no Windows Jobs helper (its release ships none, or a development Core was not given YUZUNO_WINDOWS_JOBS_HELPER with YUZUNO_WINDOWS_JOBS_HELPER_SHA256)", "{ended}");
    // A file whose bytes are not the trusted ones is never run either.
    let ran = lab.dir.path().join("ran");
    let changed = windows_helper(&lab, "windows-changed", &format!("open({:?}, 'w').close()\n{HELLO_ONLY}", ran.display().to_string()));
    let other = remote::WindowsHelper { path: changed.clone(), sha256: "0".repeat(64), interop: true };
    let refused = create_windows(&lab, windows_input("changed", r"C:\work"));
    windows_tick(&lab, Some(&other)).await;
    let ended = job(&lab, &refused);
    assert_eq!(ended["status"], "rejected", "{ended}");
    let reason = ended["reason"].as_str().unwrap();
    assert!(reason.starts_with(&format!(
        "Not started on Windows on this PC: the Windows Jobs helper at {changed} is not the one this Core trusts (SHA-256 ")), "{ended}");
    assert!(reason.ends_with(&format!("expected {}); it was not run", "0".repeat(64))), "{ended}");
    assert!(!ran.exists(), "a helper with other bytes was run");
    // The trusted one is run, and the record keeps what Core checked apart from what it says of itself.
    let digest = |path: &str| format!("{:x}", <sha2::Sha256 as sha2::Digest>::digest(std::fs::read(path).unwrap()));
    let trusted = create_windows(&lab, windows_input("trusted", r"C:\work"));
    windows_tick(&lab, Some(&remote::WindowsHelper::trusting(&changed))).await;
    let ended = job(&lab, &trusted);
    assert!(ran.exists());
    assert_eq!(ended["remote"]["helper"], json!({"sha256": digest(&changed), "protocol": 1, "reportedSha256": null, "os": null}), "{ended}");
    // A path counts only with a well-formed digest.
    let sha = Some("A".repeat(64));
    assert_eq!(remote::configured_helper(Some("/h.exe".into()), sha.clone()).unwrap().sha256, "a".repeat(64));
    for (path, sha256) in [(None, sha.clone()), (Some(String::new()), sha), (Some("/h.exe".into()), None),
        (Some("/h.exe".into()), Some("a".repeat(63))), (Some("/h.exe".into()), Some("g".repeat(64)))] {
        assert!(remote::configured_helper(path.clone(), sha256.clone()).is_none(), "{path:?} {sha256:?}");
    }
}

/// Answers hello, and that the attempt runs; nothing is started.
const RUNNING: &str = r#"
import json, sys
request = json.load(sys.stdin)
mark = "YUZUNO-JOBS-REPLY %s " % request["replyNonce"]
host = "w" * 64
if request.get("action") == "hello":
    reply = {"status": "hello", "protocol": 1, "hostId": host, "bootId": "b"}
else:
    reply = {"status": "running", "hostId": host, "bootId": "b",
             "started": {"pid": 42, "jobObject": "Local\\yuzuno-job-test", "startedAtUnix": 1, "bootId": "b"}}
print(mark + json.dumps(reply))
"#;

#[tokio::test]
async fn a_windows_helper_changed_under_a_running_attempt_leaves_it_unknown() {
    let lab = lab();
    let path = windows_helper(&lab, "windows-running", RUNNING);
    let trusted = remote::WindowsHelper::trusting(&path);
    let queued = create_windows(&lab, windows_input("swapped", r"C:\work"));
    windows_tick(&lab, Some(&trusted)).await;
    let running = job(&lab, &queued);
    assert_eq!(running["status"], "running", "{running}");
    // Other bytes at the same path: never run, so the attempt is unknown and keeps its slot.
    let mut bytes = std::fs::read(&path).unwrap();
    bytes.extend_from_slice(b"# changed\n");
    std::fs::write(&path, bytes).unwrap();
    windows_tick(&lab, Some(&trusted)).await;
    let now = job(&lab, &queued);
    assert_eq!((now["status"].as_str(), now["reserved"].as_bool()), (Some("unknown"), Some(true)), "{now}");
    assert!(now["result"]["evidence"]["error"].as_str().unwrap().contains("is not the one this Core trusts"), "{now}");
}

/// A helper of another protocol: whatever it is asked about this attempt,
/// it answers unclear and changes nothing (windows_job.cs SameProtocol).
const OTHER_PROTOCOL: &str = r#"
import json, sys
request = json.load(sys.stdin)
mark = "YUZUNO-JOBS-REPLY %s " % request["replyNonce"]
print(mark + json.dumps({"status": "unclear", "hostId": "w" * 64, "bootId": "b",
    "reason": "it was started by a Windows Jobs helper of protocol 1, and this helper speaks 2; nothing there was changed"}))
"#;

/// Answers hello; a start runs into a crash, with no reply.
const START_CRASHES: &str = r#"
import json, sys
request = json.load(sys.stdin)
if request.get("action") == "hello":
    print("YUZUNO-JOBS-REPLY %s " % request["replyNonce"] + json.dumps({"status": "hello", "protocol": 1, "hostId": "w" * 64, "bootId": "b"}))
    sys.exit(0)
sys.exit(1)
"#;

#[tokio::test]
async fn a_windows_attempt_whose_start_was_sent_is_never_ended_by_a_helper_fault() {
    let lab = lab();
    let running = windows_helper(&lab, "windows-running", RUNNING);
    let trusted = remote::WindowsHelper::trusting(&running);
    let off = remote::WindowsHelper { interop: false, ..trusted.clone() };
    let other = remote::WindowsHelper::trusting(&windows_helper(&lab, "windows-other", OTHER_PROTOCOL));
    let queued = create_windows(&lab, windows_input("faults", r"C:\work"));
    windows_tick(&lab, Some(&trusted)).await;
    assert_eq!(job(&lab, &queued)["status"], "running");
    let sent_at = job(&lab, &queued)["remote"]["startSentAt"].clone();
    assert!(sent_at.is_string());
    // No helper, interop off, a helper of another protocol: unknown, the same attempt
    // and its slot kept; once the helper can be used again it is that attempt, running.
    for (fault, helper) in [("no helper", None), ("interop off", Some(&off)), ("another protocol", Some(&other))] {
        windows_tick(&lab, helper).await;
        let now = job(&lab, &queued);
        assert_eq!((now["status"].as_str(), now["reserved"].as_bool()), (Some("unknown"), Some(true)), "{fault}: {now}");
        assert_eq!((&now["attempt"], &now["remote"]["startSentAt"]), (&queued["attempt"], &sent_at), "{fault}");
        windows_tick(&lab, Some(&trusted)).await;
        let again = job(&lab, &queued);
        assert_eq!((again["status"].as_str(), &again["attempt"]), (Some("running"), &queued["attempt"]), "{fault}: {again}");
    }
    windows_tick(&lab, Some(&off)).await;
    let now = job(&lab, &queued);
    assert!(now["result"]["evidence"]["error"].as_str().unwrap().contains("WSL interop is off"), "{now}");
    // A cancel answered by a helper of another protocol releases nothing.
    cancel(&lab, &queued);
    windows_tick(&lab, Some(&other)).await;
    let now = job(&lab, &queued);
    assert_eq!((now["status"].as_str(), now["reserved"].as_bool()), (Some("unknown"), Some(true)), "{now}");
    assert!(now["reason"].as_str().unwrap().contains("helper of protocol 1, and this helper speaks 2"), "{now}");
    // A start sent but never acknowledged: a helper fault leaves it unknown, never "not started".
    let crashing = remote::WindowsHelper::trusting(&windows_helper(&lab, "windows-crashing", START_CRASHES));
    let sent = create_windows(&lab, windows_input("sent", r"C:\work"));
    windows_tick(&lab, Some(&crashing)).await;
    let unacknowledged = job(&lab, &sent);
    assert_eq!(unacknowledged["status"], "unknown", "{unacknowledged}");
    assert!(unacknowledged["remote"]["startSentAt"].is_string() && unacknowledged["remote"]["acknowledged"].is_null());
    for (fault, helper) in [("no helper", None), ("interop off", Some(&off))] {
        windows_tick(&lab, helper).await;
        let now = job(&lab, &sent);
        assert_eq!((now["status"].as_str(), now["reserved"].as_bool()), (Some("unknown"), Some(true)), "{fault}: {now}");
        assert_eq!(now["remote"]["startSentAt"], unacknowledged["remote"]["startSentAt"], "{fault}");
    }
}

fn windows_input(id: &str, cwd: &str) -> Submit {
    serde_json::from_value(json!({"requestId":id,"taskId":"T-1","name":id,"cwd":cwd,"argv":["cmd.exe","/c","echo","hi"],
        "resources":{"cpuMillis":500,"memoryMiB":128,"swapMiB":0},"timeoutSeconds":120,"guardGit":false,"machineId":"windows"}))
    .unwrap()
}

fn create_windows(lab: &Lab, input: Submit) -> Value {
    input.validate().unwrap();
    let cwd = input.cwd.clone();
    lab.ws
        .store
        .create_job(Some("a"), input, json!({"cwd":cwd,"remote":true}), Value::Null, remote::windows_capabilities())
        .unwrap()
}

#[tokio::test]
async fn a_windows_attempt_is_pinned_to_the_root_its_helper_reports_and_an_older_one_stays_in_its_own() {
    let lab = lab();
    let calls = lab.dir.path().join("calls.jsonl");
    let source = lab.dir.path().join("windows-rooted.py");
    std::fs::write(&source, format!(r#"
import json, sys
request = json.load(sys.stdin)
with open({calls:?}, "a") as log:
    log.write(json.dumps({{"action": request.get("action"), "argv": sys.argv[1:]}}) + "\n")
mark = "YUZUNO-JOBS-REPLY %s " % request["replyNonce"]
if request.get("action") == "hello":
    print(mark + json.dumps({{"status": "hello", "protocol": 1, "hostId": "w" * 64, "bootId": "b",
                             "dataRoot": "C:\\Users\\me\\AppData\\Local\\YuzunoData\\windows-jobs"}}))
    sys.exit(0)
print(mark + json.dumps({{"error": "this stand-in starts nothing"}}))
sys.exit(3)
"#, calls = calls.display().to_string())).unwrap();
    let helper = script(lab.dir.path().join("windows-rooted"), format!("#!/bin/sh\nexec /usr/bin/python3 {} \"$@\"\n", source.display()));
    let logged = || -> Vec<Value> {
        std::fs::read_to_string(&calls).unwrap_or_default().lines().map(|line| serde_json::from_str(line).unwrap()).collect()
    };
    let queued = create_windows(&lab, windows_input("rooted", r"C:\work"));
    let ended = until(&lab, &helper, &queued, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(ended["status"], "rejected", "{ended}");
    let absolute = r"C:\Users\me\AppData\Local\YuzunoData\windows-jobs";
    assert_eq!(ended["remote"]["root"], absolute, "{ended}");
    assert_eq!(logged(), [
        json!({"action": "hello", "argv": ["--root", r"%LOCALAPPDATA%\YuzunoData\windows-jobs"]}),
        json!({"action": "start", "argv": ["--root", absolute]}),
    ]);
    // Sent by an older Core: no root recorded, so its old default root.
    std::fs::remove_file(&calls).unwrap();
    let older = create_windows(&lab, windows_input("older", r"C:\work"));
    let id = older["id"].as_str().unwrap();
    let reserved = lab.ws.store.reserve_remote(id).unwrap().unwrap();
    lab.ws.store.remote_note(id, &reserved["attempt"], json!({"hostId": "w".repeat(64), "digest": remote::digest(&remote::spec(&reserved)),
        "startSentAt": crate::model::now()}), None).unwrap();
    tick(&lab, &helper).await;
    let held = job(&lab, &older);
    assert_eq!((held["status"].as_str(), held["reserved"].as_bool()), (Some("unknown"), Some(true)), "{held}");
    assert!(held["remote"]["root"].is_null());
    assert_eq!(logged(), [json!({"action": "status", "argv": ["--root", r"%LOCALAPPDATA%\yuzuno-next"]})]);
}

#[tokio::test]
async fn a_windows_job_is_recorded_for_windows_and_goes_through_its_helper() {
    let lab = lab();
    // A Windows drive path, and no Linux PATH or LANG added to its environment.
    let mut input = windows_input("win", r"C:\work");
    input.default_env();
    assert!(input.env.is_empty(), "{:?}", input.env);
    let queued = create_windows(&lab, input);
    assert_eq!(queued["executor"], json!({"kind":"windows","machineId":"windows","machineName":"Windows on this PC"}));
    assert_eq!(queued["machine"]["kind"], "windows");
    assert_eq!(queued["capabilities"]["executor"], "windows");
    assert_eq!(queued["capabilities"]["gpu"], "unavailable");
    assert!(queued["unit"].is_null(), "{queued}");
    // Pinned by the helper's own identity; its refusal of the start means nothing was started.
    let helper = windows_helper(&lab, "windows-helper", HELLO_ONLY);
    let ended = until(&lab, &helper, &queued, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(ended["status"], "rejected", "{ended}");
    assert_eq!(ended["remote"]["hostId"], "w".repeat(64));
    assert_eq!(ended["reason"], "Not started on Windows on this PC: this stand-in starts nothing", "{ended}");
}

#[tokio::test]
async fn a_windows_helper_that_cannot_run_ends_a_hello_but_a_crash_waits() {
    let lab = lab();
    // Missing (or interop off): nothing reached Windows, so this is final.
    let missing = lab.dir.path().join("no-such-helper.exe").to_string_lossy().into_owned();
    let refused = create_windows(&lab, windows_input("missing", r"C:\work"));
    let ended = until(&lab, &missing, &refused, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(ended["status"], "rejected", "{ended}");
    let reason = ended["reason"].as_str().unwrap();
    assert!(reason.starts_with("Not started on Windows on this PC: the Windows Jobs helper cannot be run from this Core's WSL"), "{ended}");
    assert!(ended["remote"]["startSentAt"].is_null());
    // A helper that exits without a reply may pass: wait, nothing sent.
    let crashy = windows_helper(&lab, "windows-crashy", "import sys\nsys.stdin.read()\nsys.exit(1)\n");
    let waiting = create_windows(&lab, windows_input("crashy", r"C:\work"));
    tick(&lab, &crashy).await;
    let now = job(&lab, &waiting);
    assert_eq!((now["status"].as_str(), now["reserved"].as_bool()), (Some("starting"), Some(true)), "{now}");
    assert!(now["reason"].as_str().unwrap().starts_with("Waiting for Windows on this PC to answer before starting"), "{now}");
    assert!(now["remote"]["startSentAt"].is_null());
    // Later, a helper that answers: the same job goes on (and here is refused cleanly).
    let helper = windows_helper(&lab, "windows-helper", HELLO_ONLY);
    let ended = until(&lab, &helper, &waiting, |j| j["reserved"] == false).await;
    assert_eq!(ended["status"], "rejected", "{ended}");
}

#[test]
fn a_windows_job_needs_a_windows_drive_path_and_a_linux_job_a_linux_one() {
    for cwd in [r"C:\work", "D:/data/run", r"c:\"] {
        windows_input("ok", cwd).validate().unwrap();
    }
    for cwd in ["/home/user/work", r"\\server\share", r"C:work", "C:", "", "C:\\work\u{7}"] {
        let error = windows_input("bad", cwd).validate().unwrap_err().to_string();
        assert!(error.starts_with("cwd must be an absolute Windows directory"), "{cwd}: {error}");
    }
    let mut linux = windows_input("linux", r"C:\work");
    linux.machine_id = Some("m1".into());
    assert!(linux.validate().unwrap_err().to_string().starts_with("cwd must be an absolute local directory"));
    let windows = remote::parse_windows_reply;
    let nonce = "0123456789abcdef0123456789abcdef";
    let ok = format!("YUZUNO-JOBS-REPLY {nonce} {{\"status\":\"running\"}}\n");
    assert!(matches!(windows(Some(0), ok.as_bytes(), "", nonce), remote::Reply::Answer(_)));
    // No SSH and no shell: 255 and 127 are a helper that did not answer, not "unreachable" or "no python3".
    for code in [255, 127, 1] {
        assert!(matches!(windows(Some(code), b"", "", nonce), remote::Reply::Broken(m) if m.contains("on Windows exited")), "{code}");
    }
    assert!(matches!(windows(None, ok.as_bytes(), "", nonce), remote::Reply::NoAnswer(_)));
}

/// The digest Core and the helper compute (remote_job.py `digest`): the same
/// values the helper gives, v1 for a spec without limits (what an attempt
/// recorded before limits keeps) and v2 binding them.
#[test]
fn the_digest_matches_the_helper_and_binds_limits_only_in_v2() {
    let spec = json!({"argv":["/bin/sh","-c","echo hi"],"cwd":"/work","env":{"PATH":"/usr/bin:/bin","A":"b"},"timeoutSeconds":60});
    assert_eq!(remote::digest(&spec), "cc35275e639972268a349ca5e7544352b15dc5cb2a908465704a452ec3825891");
    let mut limited = spec.clone();
    limited["limits"] = json!({"mode":"limited","cpuMillis":500,"memoryMiB":64,"swapMiB":0});
    assert_eq!(remote::digest(&limited), "53ae20cba4271ecb76b7c725d4b6645818f377a27d6b4f90ee0c50e9e0be33c8");
    limited["limits"]["mode"] = json!("strict");
    assert_ne!(remote::digest(&limited), "53ae20cba4271ecb76b7c725d4b6645818f377a27d6b4f90ee0c50e9e0be33c8");
    let mut null = spec.clone();
    null["limits"] = Value::Null;
    assert_eq!(remote::digest(&null), remote::digest(&spec));
}

/// v3 binds an SSH attempt's frozen inputs and declared artifacts; v1 and v2
/// stay what they were. The same vectors as the helper's own test
/// (acceptance/remote-jobs/helper_test.py), v1 and v2 also computed by the
/// helper before inputs and artifacts.
#[test]
fn the_digest_v3_matches_the_helper_and_leaves_v1_and_v2_as_they_were() {
    let base = json!({"argv":["true"],"cwd":"/w","env":{},"timeoutSeconds":5});
    assert_eq!(remote::digest(&base), "9fd6c28e5279171ad00e05426404968e28d63227503f7d147a3a41a5c78ad84b");
    let mut limited = base.clone();
    limited["limits"] = json!({"mode":"strict","cpuMillis":500,"memoryMiB":64,"swapMiB":0});
    assert_eq!(remote::digest(&limited), "206e040dcf5f2adf8433f931d68dd450a5f7a30dec60129ae8e9538314b11d81");
    let io = |mut spec: Value| {
        spec["inputs"] = json!([{"path":"in.txt","absolutePath":"/w/in.txt","sha256":"a".repeat(64)}]);
        spec["artifacts"] = json!([{"path":"out.json","format":"json","minBytes":1}]);
        spec
    };
    assert_eq!(remote::digest(&io(base.clone())), "09a436e958f0430dc2f7578eab4d6e9c2805c2c3bc8942e9a942f78d269b369e");
    assert_eq!(remote::digest(&io(limited)), "03a9297c3650f42ee3f5e5e374206e2d315e156144c52231ab8baeb96c42c795");
    // Empty lists are no inputs or artifacts: v1 as before.
    let mut empty = base.clone();
    (empty["inputs"], empty["artifacts"]) = (json!([]), json!([]));
    assert_eq!(remote::digest(&empty), "9fd6c28e5279171ad00e05426404968e28d63227503f7d147a3a41a5c78ad84b");
    let mut changed = io(base);
    changed["inputs"][0]["sha256"] = json!("b".repeat(64));
    assert_ne!(remote::digest(&changed), "09a436e958f0430dc2f7578eab4d6e9c2805c2c3bc8942e9a942f78d269b369e");
}

fn host_a() -> String {
    let full = format!("{:x}", <sha2::Sha256 as sha2::Digest>::digest(b"yuzuno-jobs-host-v1:0123456789abcdef0123456789abcdef"));
    full[..32].to_owned()
}

fn sha(text: &str) -> String {
    format!("{:x}", <sha2::Sha256 as sha2::Digest>::digest(text.as_bytes()))
}

async fn frozen(lab: &Lab, program: &str, inputs: &[&str]) -> anyhow::Result<Value> {
    let inputs: Vec<String> = inputs.iter().map(|p| p.to_string()).collect();
    remote::remote_snapshot(&lab.ws, &remote::Programs { ssh: program, windows: None, mux: None, mac: remote::MAC_TOOLS }, "m1", &lab.work.to_string_lossy(), &inputs).await
}

/// As job_submit: the job with what was frozen on the machine.
fn create_frozen(lab: &Lab, input: Submit, snapshot: Value) -> Value {
    input.validate().unwrap();
    let machine = lab.ws.store.machine("m1").unwrap();
    lab.ws.store.create_job(Some("a"), input, snapshot, remote::machine_snapshot(&machine), remote::capabilities()).unwrap()
}

/// Inputs are files on the machine: frozen there at submit, by SHA-256 with
/// the machine that answered, from the job's cwd there (T-108). Nothing of
/// this host is read; a missing input, or a machine that does not answer,
/// refuses the submit.
#[tokio::test]
async fn inputs_are_frozen_on_the_machine_at_submit_and_one_that_cannot_be_refuses_it() {
    let lab = lab();
    std::fs::write(lab.work.join("in.txt"), "frozen\n").unwrap();
    let snapshot = frozen(&lab, &lab.ssh, &["in.txt"]).await.unwrap();
    assert_eq!(snapshot["hostId"], json!(host_a()));
    assert_eq!(snapshot["files"][0]["absolutePath"], json!(lab.work.join("in.txt").canonicalize().unwrap()));
    assert_eq!(snapshot["files"][0]["sha256"], json!(sha("frozen\n")));
    assert!(snapshot["scope"].as_str().unwrap().starts_with("Inputs are files on lab box, frozen there by SHA-256"));
    let error = frozen(&lab, &lab.ssh, &["in.txt", "none.txt"]).await.unwrap_err().to_string();
    assert_eq!(error, "Inputs on lab box cannot be frozen, so nothing was submitted: none.txt: missing");
    let error = frozen(&lab, &lab.down, &["in.txt"]).await.unwrap_err().to_string();
    assert!(error.starts_with("The inputs could not be read on lab box, so nothing was submitted: "), "{error}");
    // Without inputs nothing is asked of the machine.
    let none = frozen(&lab, &lab.down, &[]).await.unwrap();
    assert_eq!(none["scope"], "Nothing is frozen on the remote machine: Core does not see its files");
    assert!(none.get("files").is_none());
    // A repeated submit (a lost reply) is the job first inserted, with what
    // was frozen then, not another reading.
    let first = create_frozen(&lab, input(&lab, "same", "true", json!({"inputs":["in.txt"]})), snapshot.clone());
    std::fs::write(lab.work.join("in.txt"), "changed\n").unwrap();
    let again = frozen(&lab, &lab.ssh, &["in.txt"]).await.unwrap();
    let repeated = create_frozen(&lab, input(&lab, "same", "true", json!({"inputs":["in.txt"]})), again);
    assert_eq!((repeated["id"].clone(), repeated["snapshot"].clone()), (first["id"].clone(), snapshot.clone()));
    // The machine pointed elsewhere while its inputs were read (no job of it
    // unfinished, so it may be): nothing is inserted.
    let lab = self::lab();
    std::fs::write(lab.work.join("in.txt"), "frozen\n").unwrap();
    let read = frozen(&lab, &lab.ssh, &["in.txt"]).await.unwrap();
    lab.ws.store.update_machine(&RemoteMachine { target: "other-box".into(), ..lab.ws.store.machine("m1").unwrap() }).unwrap();
    let moved = input(&lab, "moved", "true", json!({"inputs":["in.txt"]}));
    let error = lab.ws.store.create_job(Some("a"), moved.clone(), read, Value::Null, remote::capabilities()).unwrap_err().to_string();
    assert_eq!(error, "lab box was changed while its inputs were being read there, so nothing was submitted; submit it again");
    assert!(lab.ws.store.previous_job(Some("a"), &moved).unwrap().is_none());
}

/// Frozen inputs and declared artifacts go with the start (v3): the command
/// runs with unchanged inputs, and its artifacts are checked on the machine
/// and recorded with the attempt and the machine they were checked on.
#[tokio::test]
async fn inputs_and_artifacts_go_with_the_start_and_are_checked_on_the_machine() {
    let lab = lab();
    std::fs::write(lab.work.join("in.txt"), "frozen\n").unwrap();
    let snapshot = frozen(&lab, &lab.ssh, &["in.txt"]).await.unwrap();
    let job = create_frozen(&lab, input(&lab, "io", "cat in.txt > out.txt; printf '{\"n\":1}\\n' > out.jsonl",
        json!({"inputs":["in.txt"],"artifacts":[{"path":"out.txt"},{"path":"out.jsonl","format":"jsonl"}]})), snapshot);
    let ended = until(&lab, &lab.ssh, &job, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!((ended["status"].as_str(), ended["reason"].as_str()), (Some("succeeded"), Some("success")), "{ended}");
    let artifacts = ended["result"]["artifacts"].as_array().unwrap();
    assert!(artifacts.iter().all(|a| a["ok"] == true && a["preExisting"] == false), "{ended}");
    assert_eq!(artifacts[0]["sha256"], json!(sha("frozen\n")));
    assert_eq!(artifacts[1]["lines"], 1);
    assert_eq!(ended["result"]["artifactsOn"], json!({"machineId":"m1","name":"lab box","hostId":host_a()}));
    // Pinned as v3 with what the start carried, which the machine kept.
    let spec = remote::spec(&ended);
    assert_eq!(ended["remote"]["digest"], json!(remote::digest(&spec)));
    let kept = read(folder(&lab, &ended).join("spec.json"));
    assert_eq!((kept["inputs"].clone(), kept["artifacts"].clone()), (spec["inputs"].clone(), spec["artifacts"].clone()));
    assert_eq!(kept["inputs"][0]["sha256"], json!(sha("frozen\n")));
    // Its artifacts are on that machine: a download streams one from there
    // (YN-83 S2), copied nowhere.
    let (status, _, _, body) = download(&lab, &lab.ssh, &ended, true, 0).await;
    assert_eq!((status, body.unwrap()), (200, b"frozen\n".to_vec()));
    // What the job records of the executor says so, and claims no more: a
    // file already at the path is noted, not refused (R1 P3).
    let said = ended["capabilities"]["artifacts"].as_str().unwrap();
    assert!(said.contains("noted, not judged") && !said.contains("written by this attempt"), "{said}");
}

/// `count` relative paths of about `budget` bytes of `unit`, in components of
/// at most 255 bytes, each a 1-byte file under the lab's work folder.
#[cfg(target_os = "linux")]
fn long_paths(lab: &Lab, unit: &str, count: usize, budget: usize) -> Vec<String> {
    let per = 255 / unit.len();
    (0..count)
        .map(|i| {
            let tag = format!("{i:03}");
            let (mut parts, mut used) = (Vec::new(), 0);
            while used + 512 < budget {
                parts.push(unit.repeat(per));
                used += unit.len() * per + 1;
            }
            let room = (budget.saturating_sub(used + tag.len()) / unit.len()).clamp(1, per - tag.len());
            parts.push(format!("{tag}{}", unit.repeat(room)));
            let path = parts.join("/");
            let file = lab.work.join(&path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(&file, "x").unwrap();
            path
        })
        .collect()
}

/// A terminal reply too long for one reply still ends the same attempt and
/// releases its slot: Job 85755f3e's sample, 18 artifacts with paths of about
/// 3.8 KB of CJK characters, made a 281,327-byte reply. Here it comes through
/// a cancel that arrived after the attempt had ended there. Each artifact's
/// check comes back with its declared path, and what the reply left out is
/// named. Before, that reply and every later one had no answer, cancel's
/// included, so the job stayed unknown and held.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_terminal_reply_too_long_for_one_reply_still_ends_the_attempt_and_releases_its_slot() {
    let lab = lab();
    let paths = long_paths(&lab, "中", 18, 4095 - lab.work.to_string_lossy().len() - 64);
    let declared: Vec<Value> = paths.iter().map(|path| json!({"path": path})).collect();
    let first = create(&lab, input(&lab, "long", "while [ ! -e go ]; do sleep 0.05; done", json!({"artifacts": declared})));
    until(&lab, &lab.ssh, &first, |j| j["status"] == "running").await;
    std::fs::write(lab.work.join("go"), "").unwrap();
    let outcome = folder(&lab, &first).join("result.json");
    for _ in 0..100 {
        if outcome.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(outcome.exists(), "the attempt did not end there");
    cancel(&lab, &first);
    tick(&lab, &lab.ssh).await;
    let ended = job(&lab, &first);
    assert_eq!((ended["status"].as_str(), ended["reserved"].as_bool()), (Some("succeeded"), Some(false)), "{ended}");
    let checks = ended["result"]["artifacts"].as_array().unwrap();
    assert_eq!(checks.len(), 18);
    for (check, path) in checks.iter().zip(&paths) {
        assert_eq!((check["path"].as_str(), check["ok"].as_bool(), check["sha256"].as_str()),
            (Some(path.as_str()), Some(true), Some(sha("x").as_str())), "{check}");
        assert!(check.get("absolutePath").is_none(), "{check}");
    }
    let record = format!("{}/artifacts.json", folder(&lab, &first).display());
    let omitted = &ended["result"]["artifactsOmitted"];
    assert_eq!((omitted["count"].as_u64(), omitted["unmatched"].as_u64(), omitted["record"].as_str(), omitted["machine"].as_str()),
        (Some(18), Some(0), Some(record.as_str()), Some("lab box")), "{omitted}");
    assert!(omitted["replyBytes"].as_u64().unwrap() > 256 * 1024, "{omitted}");
    let reason = ended["reason"].as_str().unwrap();
    assert!(reason.starts_with("success; its reply would have been ") && reason.contains(&record), "{reason}");
    assert!(ended["notifications"]["succeeded"].is_string() && ended["notifications"].get("unknown").is_none(), "{ended}");
    // The machine keeps the whole check, the absolute paths included.
    let kept = read(folder(&lab, &first).join("artifacts.json"));
    assert!(kept["artifacts"].as_array().unwrap().iter().all(|a| a["absolutePath"].is_string()));
}

/// A check that came without its path gets the declared one back only when
/// the SHA-256 the machine sent is that path's; one that does not match is
/// shown without a path, and counted and said.
#[test]
fn a_check_without_its_path_gets_the_declared_one_only_when_its_digest_matches() {
    let job = json!({"id": "j", "attempt": "a", "executor": {"kind": "ssh", "machineId": "m1", "machineName": "lab box"},
        "remote": {"hostId": "h", "root": "/data/.yuzuno"}, "artifacts": [{"path": "one.txt"}, {"path": "two.txt"}]});
    let reply = json!({"status": "terminal", "result": {"status": "succeeded", "reason": "success", "artifacts": [
        {"index": 0, "ok": true, "pathSha256": sha("one.txt")}, {"index": 1, "ok": true, "pathSha256": sha("other.txt")}],
        "artifactsOmitted": {"fields": ["path", "absolutePath"], "count": 2, "replyBytes": 300000, "record": "artifacts.json"}}});
    let value = remote::evidence(&job, &reply).unwrap();
    assert_eq!(value["artifacts"][0]["path"], "one.txt");
    assert!(value["artifacts"][1].get("path").is_none(), "{value}");
    assert_eq!(value["artifactsOmitted"], json!({"fields": ["path", "absolutePath"], "count": 2, "replyBytes": 300000,
        "unmatched": 1, "record": "/data/.yuzuno/jobs/j/a/artifacts.json", "machine": "lab box"}));
    assert!(value["reason"].as_str().unwrap()
        .ends_with("; 1 check(s) did not match a declared artifact and are shown without a path"), "{value}");
    // A reply that fits is kept as it came.
    let fits = json!({"status": "terminal", "result": {"status": "succeeded", "reason": "success",
        "artifacts": [{"path": "one.txt", "absolutePath": "/w/one.txt", "ok": true}]}});
    let value = remote::evidence(&job, &fits).unwrap();
    assert_eq!((value["reason"].as_str(), &value["artifacts"]), (Some("success"), &fits["result"]["artifacts"]));
    assert!(value.get("artifactsOmitted").is_none(), "{value}");
}

/// Inputs whose details would not fit one reply refuse the submit with the
/// size, and nothing is frozen: Job 85755f3e's sample, 128 inputs with ASCII
/// paths of 1,791 bytes, made a 486,129-byte inspect reply.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn inputs_too_long_for_one_reply_refuse_the_submit_with_their_size() {
    let lab = lab();
    let paths = long_paths(&lab, "a", 128, 1800);
    let named: Vec<&str> = paths.iter().map(String::as_str).collect();
    let error = frozen(&lab, &lab.ssh, &named).await.unwrap_err().to_string();
    assert!(error.starts_with(
        "The inputs could not be read on lab box, so nothing was submitted: The inputs' details would make a "), "{error}");
    assert!(error.ends_with(
        "-byte reply, more than one reply to Core may carry (229376 bytes); nothing was frozen. Name fewer inputs, or ones with shorter paths"),
        "{error}");
}

/// An input changed while queued stops the start before the command runs; a
/// failed command and a failed artifact are told apart.
#[tokio::test]
async fn a_changed_input_stops_the_start_and_a_failed_command_is_not_an_artifact_failure() {
    let lab = lab();
    std::fs::write(lab.work.join("in.txt"), "v1\n").unwrap();
    let snapshot = frozen(&lab, &lab.ssh, &["in.txt"]).await.unwrap();
    let changed = create_frozen(&lab, input(&lab, "changed", "touch ran", json!({"inputs":["in.txt"]})), snapshot);
    std::fs::write(lab.work.join("in.txt"), "v2\n").unwrap();
    let ended = until(&lab, &lab.ssh, &changed, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(ended["status"], "rejected", "{ended}");
    assert_eq!(ended["reason"], "Inputs changed on this machine while queued (in.txt (its content changed)); command was not started");
    assert!(!lab.work.join("ran").exists());
    let failing = create(&lab, input(&lab, "failing", "printf x > out.txt; exit 3", json!({"artifacts":[{"path":"out.txt"}]})));
    let failed = until(&lab, &lab.ssh, &failing, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!((failed["status"].as_str(), failed["reason"].as_str()), (Some("failed"), Some("exit-code 3")), "{failed}");
    assert!(failed["result"].get("artifacts").is_none(), "{failed}");
    let missing = create(&lab, input(&lab, "missing", "true", json!({"artifacts":[{"path":"none.txt"}]})));
    let failed = until(&lab, &lab.ssh, &missing, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(failed["status"], "failed", "{failed}");
    assert_eq!(failed["reason"], "Exit 0, but declared artifacts failed verification: none.txt: missing");
    assert_eq!(failed["result"]["artifacts"][0]["problem"], "missing");
}

/// Inputs frozen on one machine never start on another the name now reaches.
#[tokio::test]
async fn inputs_frozen_on_one_machine_never_start_on_another() {
    let lab = lab();
    std::fs::write(lab.work.join("in.txt"), "frozen\n").unwrap();
    let snapshot = frozen(&lab, &lab.ssh, &["in.txt"]).await.unwrap();
    let job = create_frozen(&lab, input(&lab, "moved", "touch ran", json!({"inputs":["in.txt"]})), snapshot);
    let ended = until(&lab, &lab.other, &job, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(ended["status"], "rejected", "{ended}");
    assert_eq!(ended["reason"], "Not started on lab box: it now reaches a different machine than the one its inputs were frozen on at submit; nothing was sent there");
    assert!(!lab.work.join("ran").exists());
}

/// A start whose reply is lost is the same attempt when the machine answers
/// again, with its inputs and artifacts: it never runs twice.
#[tokio::test]
async fn a_lost_start_reply_with_inputs_and_artifacts_is_still_the_same_attempt() {
    let lab = lab();
    std::fs::write(lab.work.join("in.txt"), "frozen\n").unwrap();
    let snapshot = frozen(&lab, &lab.ssh, &["in.txt"]).await.unwrap();
    let first = create_frozen(&lab, input(&lab, "lossy", "echo run >> runs.txt; cp in.txt out.txt",
        json!({"inputs":["in.txt"],"artifacts":[{"path":"out.txt"}]})), snapshot);
    tick(&lab, &lab.lossy).await;
    assert_eq!(job(&lab, &first)["status"], "unknown");
    let ended = until(&lab, &lab.ssh, &first, |j| j["reserved"] == false).await;
    assert_eq!((ended["status"].as_str(), ended["attempt"].clone()), (Some("succeeded"), first["attempt"].clone()), "{ended}");
    assert_eq!(starts(&lab), 1);
    assert_eq!(ended["result"]["artifacts"][0]["sha256"], json!(sha("frozen\n")));
}

/// Windows on this PC and this Core's host are one physical machine (T-108):
/// their jobs hold one budget, never counted twice nor added together, and
/// each side waits for what the other holds.
#[tokio::test]
async fn windows_and_this_hosts_jobs_share_one_budget() {
    let lab = lab();
    lab.ws.store.set_job_budget(Resources { cpu_millis: 1000, memory_mi_b: 512, swap_mi_b: 0 }).unwrap();
    // Beyond the shared budget: refused at once, nothing queued.
    let mut big = windows_input("big", r"C:\work");
    big.resources.cpu_millis = 2000;
    let refused = lab
        .ws
        .store
        .create_job(Some("a"), big, json!({"cwd":"C:\\work","remote":true}), Value::Null, remote::windows_capabilities())
        .unwrap_err();
    assert!(refused.to_string().contains("which its Linux and Windows jobs share"), "{refused}");
    // A running Windows job (600 mCPU / 192 MiB with its collector) holds it.
    let trusted = remote::WindowsHelper::trusting(&windows_helper(&lab, "windows-running", RUNNING));
    let first = create_windows(&lab, windows_input("first", r"C:\work"));
    windows_tick(&lab, Some(&trusted)).await;
    assert_eq!(job(&lab, &first)["status"], "running");
    // A local job of the same size waits for this host's budget...
    let local: Submit = serde_json::from_value(json!({"requestId":"local","taskId":"T-1","name":"local","cwd":"/workspace","argv":["/usr/bin/true"],"resources":{"cpuMillis":500,"memoryMiB":128,"swapMiB":0}})).unwrap();
    let local = lab
        .ws
        .store
        .create_job(Some("a"), local, json!({"cwd":"/workspace"}), json!({"id":"local-test","name":"test","suggestedBudget":{"cpuMillis":1000,"memoryMiB":512,"swapMiB":0}}), json!({"bootId":"boot"}))
        .unwrap();
    assert!(lab.ws.store.reserve_next_job(None, None, None).unwrap().is_none());
    let waiting = job(&lab, &local);
    assert!(waiting["reason"].as_str().unwrap().starts_with("Waiting for shared CPU quota: needs 600 mCPU including collector, 400 mCPU available"), "{waiting}");
    // ...and so does a second Windows job, with a slot free on Windows.
    let second = create_windows(&lab, windows_input("second", r"C:\work"));
    windows_tick(&lab, Some(&trusted)).await;
    let second = job(&lab, &second);
    assert_eq!((second["status"].as_str(), second["reserved"].as_bool()), (Some("queued"), Some(false)), "{second}");
    assert_eq!(second["reason"], "Waiting for this PC's Jobs budget, which its Linux and Windows jobs share: needs 600 mCPU / 192 MiB RAM / 0 MiB swap including collector; 400 mCPU / 320 MiB RAM / 0 MiB swap free", "{second}");
}

/// A Windows job queued before this host stored a Jobs budget (a Workspace
/// with no local job yet, or a job an older Core queued) gets the host's
/// suggested budget from the tick instead of stalling the queue; one the whole
/// budget cannot hold says so; and a job whose reservation fails does not hold
/// up the jobs after it (T-108 review R1).
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_windows_job_without_a_stored_budget_or_beyond_it_does_not_stall_the_queue() {
    let lab = lab();
    let trusted = remote::WindowsHelper::trusting(&windows_helper(&lab, "windows-running", RUNNING));
    let first = create_windows(&lab, windows_input("first", r"C:\work"));
    lab.ws.store.db.write().unwrap().execute("DELETE FROM local_job_settings", []).unwrap();
    windows_tick(&lab, Some(&trusted)).await;
    assert_eq!(job(&lab, &first)["status"], "running");
    assert!(store::budget(&lab.ws.store.db.read().unwrap(), None).is_ok(), "the tick stored the host's suggested budget");
    // Lowered below what a queued job needs: it waits and says why.
    let queued = create_windows(&lab, windows_input("queued", r"C:\work"));
    lab.ws.store.set_job_budget(Resources { cpu_millis: 300, memory_mi_b: 512, swap_mi_b: 0 }).unwrap();
    windows_tick(&lab, Some(&trusted)).await;
    let waiting = job(&lab, &queued);
    let reason = waiting["reason"].as_str().unwrap();
    assert_eq!(waiting["status"], "queued");
    assert!(reason.starts_with("Cannot start under this PC's Jobs budget") && reason.ends_with("Raise the budget or cancel this job"), "{reason}");
    // A budget that cannot be read fails only that job's reservation: an SSH
    // job queued after it still starts.
    lab.ws.store.db.write().unwrap().execute("UPDATE local_job_settings SET data='{'", []).unwrap();
    let ssh = submit(&lab, "after", "sleep 30");
    windows_tick(&lab, Some(&trusted)).await;
    assert_eq!(job(&lab, &queued)["status"], "queued");
    assert_ne!(job(&lab, &ssh)["status"], "queued", "{}", job(&lab, &ssh));
}

/// Windows' own ceiling (T-108): two at once unless the user sets 1–64 in
/// this host's Jobs settings. It is only a ceiling inside the shared budget:
/// raising it starts the next attempt, lowering or clearing it stops nothing
/// that holds a slot, and an unknown attempt keeps its slot.
#[tokio::test]
async fn windows_has_its_own_ceiling_inside_the_shared_budget() {
    let lab = lab();
    let trusted = remote::WindowsHelper::trusting(&windows_helper(&lab, "windows-running", RUNNING));
    let [a, b, c] = ["a", "b", "c"].map(|id| create_windows(&lab, windows_input(id, r"C:\work")));
    windows_tick(&lab, Some(&trusted)).await;
    let status = |of: &Value| job(&lab, of)["status"].as_str().unwrap().to_owned();
    assert_eq!([status(&a), status(&b), status(&c)], ["running", "running", "queued"]);
    assert_eq!(job(&lab, &c)["reason"], "Waiting for a slot on Windows on this PC: 2 of 2 in use");
    // Raised: the third starts.
    assert_eq!(lab.ws.store.set_windows_max_jobs(Some(3)).unwrap(), Some(3));
    windows_tick(&lab, Some(&trusted)).await;
    assert_eq!(status(&c), "running");
    // Lowered below what runs: nothing is stopped; a new one waits.
    lab.ws.store.set_windows_max_jobs(Some(1)).unwrap();
    let d = create_windows(&lab, windows_input("d", r"C:\work"));
    windows_tick(&lab, Some(&trusted)).await;
    assert_eq!([status(&a), status(&b), status(&c), status(&d)], ["running", "running", "running", "queued"]);
    assert_eq!(job(&lab, &d)["reason"], "Waiting for a slot on Windows on this PC: 3 of 1 in use");
    // An unknown attempt keeps its slot.
    assert!(lab.ws.store.job_unknown(a["id"].as_str().unwrap(), "this test lost track of it").unwrap());
    lab.ws.store.set_windows_max_jobs(None).unwrap();
    windows_tick(&lab, Some(&trusted)).await;
    assert_eq!(job(&lab, &a)["reserved"], true);
    assert_eq!(job(&lab, &d)["reason"], "Waiting for a slot on Windows on this PC: 3 of 2 in use");
    // The budget view tells the ceiling, whether it was set and what holds it.
    let view = lab.ws.store.job_budget_view(json!({"suggestedBudget":{"cpuMillis":8000,"memoryMiB":16384,"swapMiB":0}})).unwrap();
    assert_eq!(view["windows"], json!({"maxJobs":2,"set":false,"defaultMaxJobs":2,"activeCount":3,"sharesThisBudget":true}));
}

/// An older Core ignores Windows' ceiling, so setting one keeps such Cores out
/// of the Workspace (T-137's guard), as a machine's Jobs limits do.
#[tokio::test]
async fn a_set_windows_ceiling_keeps_older_cores_out() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let ws = Workspace::new(dir.path().join("data"), "/tmp".into(), "unused".into()).unwrap();
    let mode = || std::fs::metadata(dir.path().join("data/workspace.lock")).unwrap().permissions().mode() & 0o777;
    // Open (writable by its owner) while nothing here is what an older Core
    // would mishandle; closed is read-only (0400).
    let open = mode();
    assert!(open & 0o200 != 0 && open != 0o400, "{open:o}");
    // Out of range: refused, nothing stored, the lock left as it was.
    for wrong in [0, 65] {
        let refused = ws.store.set_windows_max_jobs(Some(wrong)).unwrap_err();
        assert!(refused.to_string().contains("must be 1–64"), "{refused}");
    }
    assert_eq!((store::windows_max_jobs(&ws.store.db.read().unwrap()).unwrap(), mode()), (None, open));
    ws.store.set_windows_max_jobs(Some(1)).unwrap();
    assert_eq!((store::windows_max_jobs(&ws.store.db.read().unwrap()).unwrap(), mode()), (Some(1), 0o400));
}

/// A machine's mode is bound into each attempt when its slot is taken (T-108):
/// strict starts nothing on a machine that cannot hold the declared limits,
/// and limited runs there and records what is only declared.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_strict_machine_that_cannot_hold_the_limits_starts_nothing_and_limited_says_what_is_declared() {
    let lab = lab();
    let strict = RemoteMachine { limit_mode: Some("strict".into()), ..lab.ws.store.machine("m1").unwrap() };
    lab.ws.store.update_machine(&strict).unwrap();
    let refused = submit(&lab, "strict", "touch ran");
    let ended = until(&lab, &lab.ssh, &refused, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(ended["status"], "rejected", "{ended}");
    assert_eq!(ended["executor"]["limitMode"], "strict", "{ended}");
    let reason = ended["reason"].as_str().unwrap();
    assert!(reason.starts_with("Not started on lab box: This machine cannot hold strict limits, so nothing was started: "), "{reason}");
    assert!(reason.contains("CPU cannot be limited here") && reason.contains("memory cannot be limited here"), "{reason}");
    assert!(!lab.work.join("ran").exists());
    assert!(!folder(&lab, &ended).join("intent.json").exists());
    // Chosen for the machine, limited runs with what it holds (nothing here).
    let limited = RemoteMachine { limit_mode: Some("limited".into()), ..lab.ws.store.machine("m1").unwrap() };
    lab.ws.store.update_machine(&limited).unwrap();
    let ran = submit(&lab, "limited", "echo ran");
    let ended = until(&lab, &lab.ssh, &ran, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!((ended["status"].as_str(), ended["executor"]["limitMode"].as_str()), (Some("succeeded"), Some("limited")), "{ended}");
    let limits = &ended["result"]["evidence"]["result"]["limits"];
    assert_eq!((limits["memory"].as_str(), limits["cpu"].as_str(), &limits["held"]), (Some("declared"), Some("declared"), &Value::Null), "{ended}");
    assert_eq!((limits["cpuMillis"].as_i64(), limits["memoryMiB"].as_i64()), (Some(500), Some(128)), "{ended}");
}

/// A machine's own ceiling and budget admit its attempts (T-108); a Job that
/// could never fit its budget is refused at once.
#[tokio::test]
async fn a_machines_ceiling_and_budget_admit_its_attempts() {
    let lab = lab();
    let one = RemoteMachine { max_jobs: Some(1), ..lab.ws.store.machine("m1").unwrap() };
    lab.ws.store.update_machine(&one).unwrap();
    let first = submit(&lab, "first", "sleep 30");
    let second = submit(&lab, "second", "sleep 30");
    tick(&lab, &lab.ssh).await;
    assert_eq!(job(&lab, &first)["status"], "running");
    assert_eq!(job(&lab, &second)["reason"], "Waiting for a slot on lab box: 1 of 1 in use");
    // Three slots, but 1000 mCPU / 1024 MiB: the first (600 / 192 with its supervisor) leaves too little.
    let budgeted = RemoteMachine { max_jobs: Some(3), budget: Some(crate::remote::MachineBudget { cpu_millis: 1000, memory_mib: 1024 }), ..lab.ws.store.machine("m1").unwrap() };
    lab.ws.store.update_machine(&budgeted).unwrap();
    tick(&lab, &lab.ssh).await;
    let waiting = job(&lab, &second);
    assert_eq!(waiting["status"], "queued");
    assert_eq!(waiting["reason"], "Waiting for lab box's Jobs budget: needs 600 mCPU / 192 MiB RAM including its supervisor; 400 mCPU / 832 MiB RAM free of 1000 mCPU / 1024 MiB RAM", "{waiting}");
    let too_big = input(&lab, "too-big", "true", json!({"resources":{"cpuMillis":2000,"memoryMiB":128,"swapMiB":0}}));
    too_big.validate().unwrap();
    let error = lab.ws.store.create_job(Some("a"), too_big, json!({"cwd":lab.work,"remote":true}), Value::Null, remote::capabilities()).unwrap_err();
    assert!(error.to_string().starts_with("Job can never fit this machine's Jobs budget (1000 mCPU / 1024 MiB RAM"), "{error}");
    cancel(&lab, &first);
    cancel(&lab, &second);
    until(&lab, &lab.ssh, &first, |j| j["reserved"] == false).await;
}

/// A running attempt says what its helper froze when it started it (T-108):
/// memory held in its scope, CPU only declared and the session dependence on
/// a limited Linux machine; both held by a Windows Job Object; an attempt
/// started without limits keeps saying they are not enforced.
#[test]
fn a_running_reason_says_the_limits_the_attempt_was_started_with() {
    let reason = |kind: &str, started: Value| {
        let job = json!({"id":"j","attempt":"a","executor":{"kind":kind,"machineName":"lab_host"}});
        remote::evidence(&job, &json!({"status":"running","started":started})).unwrap()["reason"].as_str().unwrap().to_owned()
    };
    let scoped = json!({"pgid":42,"startedAtUnix":1,"bootId":"b","limits":{"mode":"limited","cpuMillis":500,"memoryMiB":64,"swapMiB":0,
        "memory":"limited","swap":"limited","cpu":"declared","facts":{"linger":true},"held":{"memory.max":"67108864"}}});
    assert_eq!(reason("ssh", scoped), "Running on lab_host in its own process group (42); memory held at 64 MiB in its own systemd scope; CPU declared only, not limited");
    // No swap accounting there: memory is held, swap only declared.
    let unswapped = json!({"pgid":45,"limits":{"mode":"limited","cpuMillis":500,"memoryMiB":64,"swapMiB":0,
        "memory":"limited","swap":"declared","cpu":"limited","facts":{"linger":true}}});
    assert_eq!(reason("ssh", unswapped), "Running on lab_host in its own process group (45); memory held at 64 MiB in its own systemd scope, swap declared only (that kernel does not account it); CPU held at 500 mCPU");
    // Nothing the account can hold: declared, without blaming linger.
    let declared = json!({"pgid":43,"limits":{"mode":"limited","cpuMillis":500,"memoryMiB":64,"swapMiB":0,"memory":"declared","cpu":"declared","facts":{"linger":false},
        "caveats":["memory is declared only, not limited: this account's systemd user manager does not answer"]}});
    assert_eq!(reason("ssh", declared), "Running on lab_host in its own process group (43); memory declared only, not limited; CPU declared only, not limited");
    // limited on an account that does not linger: no scope, all declared, and why.
    let unlingering = json!({"pgid":46,"limits":{"mode":"limited","cpuMillis":500,"memoryMiB":64,"swapMiB":0,"memory":"declared","swap":"declared","cpu":"declared",
        "facts":{"linger":false},"caveats":["nothing is held in a scope: this account does not linger, so its systemd user manager may stop"]}});
    assert_eq!(reason("ssh", unlingering), "Running on lab_host in its own process group (46); memory declared only, not limited; CPU declared only, not limited; nothing is held in a scope because this account does not linger");
    let windows = json!({"pid":7,"jobObject":"Local\\\\yuzuno-job-a","limits":{"mode":"strict","cpuMillis":500,"memoryMiB":128,"swapMiB":0,"memory":"limited","cpu":"limited"}});
    assert_eq!(reason("windows", windows), "Running on lab_host in its own Job Object (process 7); committed memory held at 128 MiB by its Job Object; CPU held at 500 mCPU");
    // Started without limits: an older Core's attempt or the legacy mode.
    assert_eq!(reason("ssh", json!({"pgid":44})), "Running on lab_host in its own process group (44); declared CPU and RAM are recorded, not enforced there: this machine keeps the record-only mode it had before limits (choose strict or limited for it on the Machines page)");
}

/// A machine with no mode (registered before T-108, or set back to it) keeps
/// the behaviour it had before limits: its attempts are reserved as legacy and
/// carry no limits (digest v1), so nothing is held and nothing is refused for
/// lack of it; an attempt an older Core reserved (no mode at all) is the same.
/// Windows always carries its limits (T-108 review R1, Lead seq 4179), except
/// an attempt an older Core already pinned without them (review R2).
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_machine_without_a_mode_keeps_the_record_only_behaviour_it_had_before_limits() {
    let lab = lab();
    let legacy = RemoteMachine { limit_mode: None, ..lab.ws.store.machine("m1").unwrap() };
    lab.ws.store.update_machine(&legacy).unwrap();
    let ran = submit(&lab, "legacy", "echo ran");
    let ended = until(&lab, &lab.ssh, &ran, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!((ended["status"].as_str(), ended["executor"]["limitMode"].as_str()), (Some("succeeded"), Some("legacy")), "{ended}");
    assert!(remote::spec(&ended).get("limits").is_none(), "no limits in the request");
    assert_eq!(ended["remote"]["digest"], json!(remote::digest(&remote::spec(&ended))));
    assert!(ended["result"]["evidence"]["result"]["limits"].is_null(), "{ended}");
    // An attempt an older Core reserved has no mode: it carries no limits either.
    let older = json!({"argv":["true"],"cwd":"/","env":{},"timeoutSeconds":5,"resources":{"cpuMillis":500,"memoryMiB":128,"swapMiB":0},"executor":{"kind":"ssh"}});
    assert!(remote::spec(&older).get("limits").is_none());
    // Windows without a recorded mode is strict: its Job Object holds the limits.
    let windows = json!({"argv":["true"],"cwd":"C:\\","env":{},"timeoutSeconds":5,"resources":{"cpuMillis":500,"memoryMiB":128,"swapMiB":0},"executor":{"kind":"windows"}});
    assert_eq!(remote::spec(&windows)["limits"]["mode"], "strict");
    // Pinned by this Core, its digest is v2 and its start carries the limits.
    let mut pinned = windows.clone();
    pinned["remote"] = json!({"digest": remote::digest(&remote::spec(&windows))});
    assert_eq!(remote::spec(&pinned)["limits"]["mode"], "strict");
    // Pinned by an older Core with the v1 digest of the request without limits,
    // the start is sent as it was pinned, or the helper would refuse it (review R2).
    let v1 = remote::digest(&json!({"argv":["true"],"cwd":"C:\\","env":{},"timeoutSeconds":5}));
    let mut older = windows.clone();
    older["remote"] = json!({"digest": v1});
    assert!(remote::spec(&older).get("limits").is_none());
    assert_eq!(remote::digest(&remote::spec(&older)), v1);
    // Running, it says its CPU and RAM are only declared, never held.
    let mut running = older.clone();
    running["id"] = json!("j");
    running["attempt"] = json!("a");
    running["executor"]["machineName"] = json!("Windows");
    let said = remote::evidence(&running, &json!({"status":"running","started":{"pid":8,"jobObject":"Local\\\\yuzuno-job-a"}})).unwrap();
    assert_eq!(said["reason"], "Running on Windows in its own Job Object (process 8); declared CPU and RAM are not enforced there");
    assert!(said["started"]["limits"].is_null(), "{said}");
    // Any other stored digest keeps the limits: the start then differs from
    // it and the helper refuses it; nothing is pinned again to hide that.
    let mut wrong = windows.clone();
    wrong["remote"] = json!({"digest": "0".repeat(64)});
    assert_eq!(remote::spec(&wrong)["limits"]["mode"], "strict");
    assert_ne!(remote::digest(&remote::spec(&wrong)), wrong["remote"]["digest"].as_str().unwrap());
}

/// A job with inputs or artifacts is bound when it is submitted (review of
/// the rollback path, Lead seq 4509): its digest, with the mode its limits
/// take then, is recorded and marked prebound. Queued and not yet pinned, it
/// can never be started with an older Core's shorter request: such a Core
/// records a digest only where none is, and the machine refuses a start whose
/// request does not match it, before anything is written there. This Core
/// still starts it as bound, and jobs without either are pinned at their start
/// exactly as before.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_job_with_inputs_or_artifacts_is_bound_at_submit_so_an_older_request_never_runs_it() {
    let lab = lab();
    let limited = RemoteMachine { limit_mode: Some("limited".into()), ..lab.ws.store.machine("m1").unwrap() };
    lab.ws.store.update_machine(&limited).unwrap();
    let bound = create(&lab, input(&lab, "bound", "echo ran >> ran.txt; printf '[1]' > out.json",
        json!({"artifacts": [{"path": "out.json", "format": "json"}]})));
    assert!(bound["remote"]["prebound"].is_object(), "{bound}");
    assert_eq!(bound["executor"]["limitMode"], "limited", "{bound}");
    let pinned = bound["remote"]["digest"].as_str().unwrap().to_owned();
    assert_eq!(remote::digest(&remote::spec(&bound)), pinned);
    // A Core from before inputs and artifacts sends its own request (no
    // artifacts) with the digest it finds: the machine refuses it, writes
    // nothing for the attempt, and nothing runs.
    let machine = lab.ws.store.machine("m1").unwrap();
    let mut older = remote::bound_for_tests(&bound, &lab.ws.store.workspace_id().unwrap(), "start");
    older["expectHost"] = json!(host_a());
    for (key, value) in remote::spec(&bound).as_object().unwrap() {
        if key != "artifacts" && key != "inputs" {
            older[key] = value.clone();
        }
    }
    match remote::invoke(&lab.ssh, &machine, older).await {
        remote::Reply::Refused(message) => assert!(message.contains("digest does not match"), "{message}"),
        other => panic!("an older request was not refused: {other:?}"),
    }
    // Its root is the legacy one (no root recorded yet): nothing there either.
    let id = bound["id"].as_str().unwrap();
    assert!(!folder(&lab, &bound).exists() && !in_home(&lab, crate::remote::LEGACY_ROOT).join("jobs").join(id).exists());
    assert!(!lab.work.join("ran.txt").exists());
    // A slot taken keeps what was bound, and an older Core's pin never
    // replaces the bound digest.
    let reserved = lab.ws.store.reserve_remote(id).unwrap().unwrap();
    assert_eq!(reserved["executor"]["limitMode"], "limited", "{reserved}");
    let noted = lab.ws.store.remote_note(id, &bound["attempt"], json!({"digest": "0".repeat(64)}), None).unwrap().unwrap();
    assert_eq!(noted["remote"]["digest"], pinned.as_str());
    // This Core starts it as bound, once, and checks its artifact.
    let ended = until(&lab, &lab.ssh, &bound, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!((ended["status"].as_str(), ended["executor"]["limitMode"].as_str()), (Some("succeeded"), Some("limited")), "{ended}");
    assert_eq!(ended["remote"]["digest"], pinned.as_str());
    assert_eq!(std::fs::read_to_string(lab.work.join("ran.txt")).unwrap(), "ran\n");
    assert_eq!(ended["result"]["artifacts"][0]["ok"], true, "{ended}");
    // The machine's mode changed while one waits: neither run as bound nor
    // bound again, but not started, saying to submit it again.
    let waiting = create(&lab, input(&lab, "rebound", "touch ran-rebound",
        json!({"artifacts": [{"path": "out.json", "format": "json"}]})));
    let strict = RemoteMachine { limit_mode: Some("strict".into()), ..lab.ws.store.machine("m1").unwrap() };
    lab.ws.store.update_machine(&strict).unwrap();
    let ended = until(&lab, &lab.ssh, &waiting, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(ended["status"], "rejected", "{ended}");
    assert_eq!(ended["reason"], "Not started: lab box's limits mode changed from limited to strict after this job was submitted, and its request was bound with the mode it had then; nothing was sent there. Submit it again to run it in the strict mode");
    assert_eq!((ended["remote"]["digest"].as_str(), ended["remote"]["startSentAt"].as_str()), (waiting["remote"]["digest"].as_str(), None), "{ended}");
    assert!(!lab.work.join("ran-rebound").exists());
    // Without inputs or artifacts nothing is bound at submit: pinned at its
    // start, with the mode the machine has then, as before.
    let plain = submit(&lab, "plain", "true");
    assert!(plain["remote"].is_null() && plain["executor"]["limitMode"].is_null(), "{plain}");
    let ended = until(&lab, &lab.ssh, &plain, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(ended["executor"]["limitMode"], "strict", "{ended}");
    assert!(ended["remote"]["prebound"].is_null(), "{ended}");
}

/// A job bound at submit goes through what any remote job does, with one
/// attempt and the digest it was bound with: its requestId retried returns it
/// as it is; its machine cannot be re-pointed while it waits; a start lost
/// before it arrives is final and a start whose reply is lost is the same
/// attempt, run once; a cancel while it waits ends it with nothing sent.
#[tokio::test]
async fn a_job_bound_at_submit_keeps_one_attempt_and_its_digest_through_retries_lost_starts_and_cancels() {
    let lab = lab();
    let artifacts = json!({"artifacts": [{"path": "o.json", "format": "json"}]});
    let command = "echo run >> runs.txt; printf '[1]' > o.json";
    let bound = create(&lab, input(&lab, "retried", command, artifacts.clone()));
    let digest = bound["remote"]["digest"].clone();
    assert!(bound["remote"]["prebound"].is_object() && digest.is_string(), "{bound}");
    let again = lab.ws.store.previous_job(Some("a"), &input(&lab, "retried", command, artifacts.clone())).unwrap().unwrap();
    assert_eq!((&again["id"], &again["attempt"], &again["remote"]["digest"]), (&bound["id"], &bound["attempt"], &digest));
    let moved = RemoteMachine { target: "elsewhere".into(), ..lab.ws.store.machine("m1").unwrap() };
    let error = lab.ws.store.update_machine(&moved).unwrap_err().to_string();
    assert!(error.contains("Jobs still run on this machine"), "{error}");
    // The start's reply is lost after it ran: unknown, then the same attempt, once.
    let unknown = until(&lab, &lab.lossy, &bound, |j| j["status"] == "unknown").await;
    assert_eq!((&unknown["attempt"], &unknown["remote"]["digest"]), (&bound["attempt"], &digest));
    let ended = until(&lab, &lab.ssh, &bound, |j| j["reserved"] == false).await;
    assert_eq!((ended["status"].as_str(), &ended["attempt"], &ended["remote"]["digest"]), (Some("succeeded"), &bound["attempt"], &digest));
    assert_eq!(std::fs::read_to_string(lab.work.join("runs.txt")).unwrap(), "run\n");
    // A start lost before it arrived is never sent again: not started, final.
    let dropped = create(&lab, input(&lab, "dropped", "touch ran-dropped", artifacts.clone()));
    until(&lab, &lab.dropping, &dropped, |j| j["status"] == "unknown").await;
    let ended = until(&lab, &lab.ssh, &dropped, |j| j["reserved"] == false).await;
    assert_eq!((ended["status"].as_str(), &ended["remote"]["digest"]), (Some("rejected"), &dropped["remote"]["digest"]), "{ended}");
    assert!(ended["reason"].as_str().unwrap().contains("the start never reached it"), "{ended}");
    assert!(!lab.work.join("ran-dropped").exists());
    // Cancelled while it waits: nothing is sent, and the digest stays.
    let waiting = create(&lab, input(&lab, "cancelled", "touch ran-cancelled", artifacts));
    cancel(&lab, &waiting);
    let ended = until(&lab, &lab.ssh, &waiting, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!((ended["status"].as_str(), &ended["remote"]["digest"]), (Some("cancelled"), &waiting["remote"]["digest"]), "{ended}");
    assert!(ended["remote"]["startSentAt"].is_null() && !lab.work.join("ran-cancelled").exists(), "{ended}");
}

/// A wake that arrives while a pass of the remote loop runs (here: a
/// submission stored after the pass read the jobs) gets a pass of its own
/// after it, even when that pass found nothing to do, without another
/// submission, cancel or the loop's idle timeout (T-108 w1: a job waited 61 s
/// for the next submission).
#[tokio::test]
async fn a_wake_during_a_pass_that_found_nothing_runs_another_pass() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let lab = lab();
    let wake = Arc::new(tokio::sync::Notify::new());
    let (entered, release, second) = (Arc::new(tokio::sync::Notify::new()), Arc::new(tokio::sync::Notify::new()),
        Arc::new(tokio::sync::Notify::new()));
    let passes = Arc::new(AtomicUsize::new(0));
    let (counted, first_in, first_out, next) = (passes.clone(), entered.clone(), release.clone(), second.clone());
    let looping = tokio::spawn(remote::run(Arc::downgrade(&lab.ws), wake.clone(), false, move |_ws| {
        let (n, first_in, first_out, next) = (counted.fetch_add(1, Ordering::SeqCst), first_in.clone(), first_out.clone(), next.clone());
        async move {
            if n == 0 {
                // It has read that there is no remote job; the submission comes now.
                first_in.notify_one();
                first_out.notified().await;
            } else {
                next.notify_one();
            }
            Ok(false)
        }
    }));
    wake.notify_one();
    entered.notified().await;
    wake.notify_one();
    release.notify_one();
    let again = tokio::time::timeout(Duration::from_secs(10), second.notified()).await;
    looping.abort();
    assert!(again.is_ok(), "the wake that came during the pass got no pass of its own ({} pass(es))", passes.load(Ordering::SeqCst));
}

/// Pause on another machine (T-108): only an attempt that runs in a scope of
/// its own there, as its start's evidence names it; Windows has no pause.
#[test]
fn only_an_attempt_in_a_scope_of_its_own_can_be_paused() {
    assert_eq!(remote::pause_refusal(&json!({"executor": null})), None);
    let ssh = |held: Value| json!({"executor": {"kind": "ssh", "machineName": "lab box"},
        "result": {"started": {"limits": {"mode": "limited", "held": held}}}});
    assert_eq!(remote::pause_refusal(&ssh(json!({"unit": "yuzuno-remote-job-a.scope"}))), None);
    for bare in [ssh(Value::Null), json!({"executor": {"kind": "ssh", "machineName": "lab box"}})] {
        assert!(remote::pause_refusal(&bare).unwrap().starts_with(
            "Pause is not available for this job on lab box: it runs without a scope of its own there"));
    }
    assert_eq!(remote::pause_refusal(&json!({"executor": {"kind": "windows", "machineName": "Windows on this PC"}})).unwrap(),
        "Pause is not available for jobs on Windows on this PC: this executor has no pause, so nothing was changed");
}

/// A stand-in machine that answers every request with `reply`, echoing the
/// call's nonce as the helper does; `<name>.asked` exists once it was called.
fn replying(lab: &Lab, name: &str, reply: &Value) -> String {
    let file = lab.dir.path().join(format!("{name}.json"));
    std::fs::write(&file, reply.to_string()).unwrap();
    script(lab.dir.path().join(name), format!(
        "#!/bin/sh\n: > {}.asked\nexec python3 -c 'import json,sys; r=json.load(sys.stdin); print(\"YUZUNO-JOBS-REPLY \" + r[\"replyNonce\"] + \" \" + open(sys.argv[1]).read().strip())' {}\n",
        lab.dir.path().join(name).display(), file.display()))
}

async fn ask_pause(lab: &Lab, job: &Value, program: &str) -> Value {
    remote::control_with(&lab.ws, job, "pause", &remote::Programs { ssh: program, windows: None, mux: None, mac: remote::MAC_TOOLS }).await
}

/// The running attempt's status as a machine reports it in a scope of its own
/// there, with what it read of that scope's freezer, if anything.
fn scoped_status(running: &Value, freezer: Value) -> Value {
    let started = &running["result"]["started"];
    let unit = format!("yuzuno-remote-job-{}.scope", running["attempt"].as_str().unwrap());
    let mut limits = started["limits"].clone();
    limits["held"] = json!({"unit": unit, "cgroup": format!("/user.slice/{unit}")});
    let mut reply = json!({"status": "running", "hostId": host_a(), "processes": 1,
        "started": {"startedAtUnix": started["at"], "pgid": started["pgid"], "bootId": started["bootId"], "limits": limits}});
    if !freezer.is_null() {
        reply["freezer"] = freezer;
    }
    reply
}

/// Drive a reconciliation pass until the stand-in machine `name` was asked,
/// then a while longer: its reply must still wait for the jobs gate.
async fn waits_for_gate<F: std::future::Future<Output = ()>>(lab: &Lab, name: &str, pass: &mut std::pin::Pin<Box<F>>) {
    let asked = lab.dir.path().join(format!("{name}.asked"));
    let ended = || format!("the pass ended while the jobs gate was held ({name} asked: {}): its status reply did not wait for the user's pause or resume",
        asked.exists());
    for _ in 0..100 {
        if asked.exists() {
            break;
        }
        assert!(tokio::time::timeout(Duration::from_millis(50), pass.as_mut()).await.is_err(), "{}", ended());
    }
    assert!(asked.exists(), "{name} was never asked");
    assert!(tokio::time::timeout(Duration::from_millis(500), pass.as_mut()).await.is_err(), "{}", ended());
}

/// The machine's answer to a pause or resume is recorded as for local jobs.
/// One that does not come back is unknown, never paused or running, until
/// what the machine reports of the scope (its freezer) settles it.
#[tokio::test]
async fn a_remote_pause_is_what_the_machine_answered_and_its_status_settles_one_left_open() {
    let lab = lab();
    let first = submit(&lab, "pausable", "sleep 30");
    let running = until(&lab, &lab.ssh, &first, |j| j["status"] == "running").await;
    let id = first["id"].as_str().unwrap();
    // The helper there refuses too: no scope of its own, nothing changed.
    let answer = ask_pause(&lab, &running, &lab.ssh).await;
    assert_eq!(answer["state"], "notPaused", "{answer}");
    assert!(answer["reason"].as_str().unwrap().contains(
        "Pause freezes only an attempt's own scope, and this attempt runs without a scope of its own on this machine"), "{answer}");
    let answer = ask_pause(&lab, &running, &lab.down).await;
    assert_eq!(answer["state"], "unknown", "{answer}");
    assert!(answer["reason"].as_str().unwrap().starts_with("lab box did not confirm the pause: "), "{answer}");
    let answer = ask_pause(&lab, &running, &lab.other).await;
    assert_eq!((answer["state"].as_str(), answer["reason"].as_str()),
        (Some("notPaused"), Some("lab box now reaches a different machine; nothing was paused there")));
    // Where the machine reports the attempt in a scope of its own (as one that
    // holds its limits), the user's pause goes as pause::control sends it.
    let unit = format!("yuzuno-remote-job-{}.scope", running["attempt"].as_str().unwrap());
    let status = |freezer: Value| scoped_status(&running, freezer);
    // Core keeps the first running report: this one, once the machine
    // answers again after a lost connection.
    tick(&lab, &lab.down).await;
    assert_eq!(job(&lab, &first)["status"], "unknown");
    tick(&lab, &replying(&lab, "ssh-scoped", &status(Value::Null))).await;
    assert_eq!(remote::pause_refusal(&job(&lab, &first)), None);
    let (asked, act) = lab.ws.store.request_job_pause(id, false).unwrap();
    assert!(act);
    assert_eq!(asked["pause"]["state"], "requested");
    let frozen = json!({"status": "control", "state": "paused", "hostId": host_a(),
        "reason": "Paused: every process in its scope on this machine is frozen; its memory and the machine's reservation are kept",
        "evidence": {"unit": unit, "freezer": {"populated": true, "frozen": true}}});
    let answer = ask_pause(&lab, &asked, &replying(&lab, "ssh-paused", &frozen)).await;
    assert_eq!(answer["state"], "paused", "{answer}");
    let paused = lab.ws.store.record_job_pause(id, &running["attempt"], false, &answer).unwrap();
    assert_eq!((paused["pause"]["state"].as_str(), paused["status"].as_str(), paused["reserved"].as_bool()),
        (Some("paused"), Some("running"), Some(true)));
    let mail = lab.ws.store.collaboration_call(Some("a"), "peer_read", json!({})).unwrap()["messages"].clone();
    let told = mail.as_array().unwrap().iter().find(|m| m["metadata"]["status"] == "paused").unwrap().clone();
    assert!(told["body"].as_str().unwrap().starts_with(&format!("Job pausable ({id}) on lab box was paused by the user")), "{told}");
    // Its status now reports the scope running: thawed outside Yuzuno, said so.
    let thawed = || json!({"populated": true, "frozen": false});
    tick(&lab, &replying(&lab, "ssh-thawed", &status(thawed()))).await;
    let now = job(&lab, &first);
    assert_eq!(now["pause"]["state"], "unknown", "{now}");
    assert!(now["pause"]["reason"].as_str().unwrap().contains("thawed outside Yuzuno"), "{now}");
    // Frozen again, as the machine reads it: paused once more.
    tick(&lab, &replying(&lab, "ssh-frozen", &status(json!({"populated": true, "frozen": true})))).await;
    assert_eq!(job(&lab, &first)["pause"]["state"], "paused");
    // A resume whose reply is lost is unknown, never running, until the
    // machine reports the scope thawed: then it is resumed.
    let (asked, act) = lab.ws.store.request_job_pause(id, true).unwrap();
    assert!(act);
    let lost = remote::control_with(&lab.ws, &asked, "resume", &remote::Programs { ssh: &lab.down, windows: None, mux: None, mac: remote::MAC_TOOLS }).await;
    let unsure = lab.ws.store.record_job_pause(id, &running["attempt"], true, &lost).unwrap();
    assert_eq!((unsure["pause"]["state"].as_str(), unsure["pause"]["intent"].as_str()), (Some("unknown"), Some("resume")));
    tick(&lab, &replying(&lab, "ssh-thawed", &status(thawed()))).await;
    let resumed = job(&lab, &first);
    assert!(resumed.get("pause").is_none(), "{resumed}");
    assert_eq!(resumed["pauses"].as_array().unwrap().len(), 1, "{resumed}");
    // Cancel still reaches the attempt.
    cancel(&lab, &first);
    let ended = until(&lab, &lab.ssh, &first, |j| j["reserved"] == false).await;
    assert_eq!(ended["status"], "cancelled", "{ended}");
}

/// A status reply that read the scope while the user's pause or resume was
/// out (review R1): it waits for that operation's answer to be recorded, as
/// pause.rs control holds the jobs gate from intent to answer, and a reading
/// taken before the operation changed the job is not applied. Each resume is
/// confirmed and told once, and a reading from before one never calls the
/// resumed job frozen outside Yuzuno.
#[tokio::test]
async fn a_status_read_around_a_resume_settles_it_once() {
    let lab = lab();
    let first = submit(&lab, "pausable", "sleep 30");
    let running = until(&lab, &lab.ssh, &first, |j| j["status"] == "running").await;
    let (id, attempt) = (first["id"].as_str().unwrap(), &running["attempt"]);
    tick(&lab, &lab.down).await;
    tick(&lab, &replying(&lab, "ssh-scoped", &scoped_status(&running, Value::Null))).await;
    let paused = json!({"state": "paused", "evidence": {},
        "reason": "Paused: every process in its scope on this machine is frozen; its memory and the machine's reservation are kept"});
    let pause = || {
        assert!(lab.ws.store.request_job_pause(id, false).unwrap().1);
        lab.ws.store.record_job_pause(id, attempt, false, &paused).unwrap()
    };
    let resume = || {
        assert!(lab.ws.store.request_job_pause(id, true).unwrap().1);
        lab.ws.store.record_job_pause(id, attempt, true, &json!({"state": "running"})).unwrap()
    };
    assert_eq!(pause()["pause"]["state"], "paused");

    // The scope reads thawed while the user's resume is out: the reply waits
    // for the resume's answer, and the resume is confirmed once.
    let gate = lab.ws.jobs.gate.lock().await;
    assert!(lab.ws.store.request_job_pause(id, true).unwrap().1);
    let thawed = replying(&lab, "ssh-thawed", &scoped_status(&running, json!({"populated": true, "frozen": false})));
    let mut pass = Box::pin(tick(&lab, &thawed));
    waits_for_gate(&lab, "ssh-thawed", &mut pass).await;
    let answered = lab.ws.store.record_job_pause(id, attempt, true, &json!({"state": "running"})).unwrap();
    assert!(answered.get("pause").is_none(), "{answered}");
    drop(gate);
    pass.await;
    let now = job(&lab, &first);
    assert!(now.get("pause").is_none(), "{now}");
    assert_eq!(now["pauses"].as_array().unwrap().len(), 1, "{now}");
    assert!(now["pauses"][0]["requestedAt"].is_string() && now["pauses"][0]["confirmedAt"].is_string(), "{now}");

    // Paused again; a status call reads the scope still frozen, and its reply
    // comes back after the user's resume was answered: it is not applied.
    assert_eq!(pause()["pause"]["state"], "paused");
    let gate = lab.ws.jobs.gate.lock().await;
    let frozen = replying(&lab, "ssh-frozen", &scoped_status(&running, json!({"populated": true, "frozen": true})));
    let mut pass = Box::pin(tick(&lab, &frozen));
    waits_for_gate(&lab, "ssh-frozen", &mut pass).await;
    assert!(resume().get("pause").is_none());
    drop(gate);
    pass.await;
    let now = job(&lab, &first);
    assert!(now.get("pause").is_none(), "{now}");
    assert_eq!(now["pauses"].as_array().unwrap().len(), 2, "{now}");
    // The next reading, taken after the resume, is applied as usual.
    tick(&lab, &frozen).await;
    let now = job(&lab, &first);
    assert_eq!((now["pause"]["state"].as_str(), now["pause"]["requestedAt"].as_str()), (Some("paused"), None), "{now}");
    assert!(now["pause"]["reason"].as_str().unwrap().starts_with("Frozen outside Yuzuno"), "{now}");

    // Told once per change: two pauses by the user, one frozen outside it,
    // two resumes.
    let mail = lab.ws.store.collaboration_call(Some("a"), "peer_read", json!({})).unwrap()["messages"].clone();
    let told = |status: &str| mail.as_array().unwrap().iter().filter(|m| m["metadata"]["status"] == status).count();
    assert_eq!((told("paused"), told("resumed")), (3, 2), "{mail}");
    cancel(&lab, &first);
    let ended = until(&lab, &lab.ssh, &first, |j| j["reserved"] == false).await;
    assert_eq!(ended["status"], "cancelled", "{ended}");
}

/// An Agent whose record says it runs on the registered machine `machine`.
fn agent_on(lab: &Lab, id: &str, machine: &str) {
    let on = serde_json::to_value(lab.ws.store.machine(machine).unwrap()).unwrap();
    let agent: AgentDetail = serde_json::from_value(json!({"agent":{"id":id,"name":id,"cwd":"/home/u","model":"test","color":"sage",
        "status":"idle","createdAt":"now","updatedAt":"now","unreadCount":0,"pendingCount":0,"lastSeq":0,"reviewedSeq":0,
        "remote":{"machine":on,"runtime":null}},"turns":[],"pending":[],"artifacts":[]})).unwrap();
    lab.ws.store.insert(&agent).unwrap();
}

fn create_as(lab: &Lab, actor: &str, input: Submit) -> anyhow::Result<Value> {
    let machine = lab.ws.store.machine(input.machine_id.as_deref().unwrap()).unwrap();
    let cwd = input.cwd.clone();
    lab.ws.store.create_job(Some(actor), input, json!({"cwd":cwd,"remote":true}), remote::machine_snapshot(&machine), remote::capabilities())
}

#[test]
fn machine_id_agent_is_where_the_submitting_agent_runs_and_the_job_keeps_that_machine() {
    let lab = lab();
    agent_on(&lab, "r", "m1");
    // Named as sent; resolved from the authenticated Agent's own record.
    let sent = input(&lab, "on-agent", "true", json!({"machineId":"agent"}));
    sent.validate().unwrap();
    let resolved = lab.ws.store.resolve_machine(Some("r"), sent.clone(), false).unwrap();
    assert_eq!(resolved.machine_id.as_deref(), Some("m1"));
    resolved.validate().unwrap();
    let job = create_as(&lab, "r", resolved.clone()).unwrap();
    assert_eq!(job["target"], json!({"requested":"agent","kind":"ssh","machineId":"m1","machineName":"lab box"}));
    assert_eq!(job["executor"]["machineId"], "m1");
    assert_eq!(job["agentMachine"]["id"], "m1");
    // A retry is the same Job, matched as it was sent: before and after resolving.
    assert_eq!(lab.ws.store.previous_job(Some("r"), &sent).unwrap().unwrap()["id"], job["id"]);
    assert_eq!(create_as(&lab, "r", resolved).unwrap()["id"], job["id"]);
    // The machine's rules hold for what it resolved to: exclusive is this host's.
    let checked = lab.ws.store.resolve_machine(Some("r"), input(&lab, "alone", "true", json!({"machineId":"agent","exclusive":true})), false).unwrap();
    assert!(checked.validate().unwrap_err().to_string().contains("exclusive applies to this host's jobs only"));
    // No calling Agent: nothing is guessed, and nothing runs anywhere.
    let error = lab.ws.store.resolve_machine(None, input(&lab, "nobody", "true", json!({"machineId":"agent"})), false).unwrap_err();
    assert!(error.to_string().contains("this submission has none"), "{error}");
    // An explicit id is left as it was named.
    let named = lab.ws.store.resolve_machine(Some("r"), input(&lab, "named", "true", json!({})), false).unwrap();
    assert_eq!((named.machine_id.as_deref(), named.requested_machine.is_none()), (Some("m1"), true));
    // Its machine removed while it was closed, then reopened: refused, never
    // another machine (Machines refuses removal under an open Agent).
    lab.ws.store.add_machine(&RemoteMachine { id: "m2".into(), name: "spare box".into(), target: "spare-box".into(),
        codex: "codex".into(), default_cwd: "/tmp".into(), ..Default::default() }).unwrap();
    agent_on(&lab, "r2", "m2");
    lab.ws.store.update("r2", "agent/closed", &json!({}), |d| d.agent.closed_at = Some("now".into())).unwrap();
    lab.ws.store.remove_machine("m2").unwrap();
    lab.ws.store.update("r2", "agent/reopened", &json!({}), |d| d.agent.closed_at = None).unwrap();
    let error = lab.ws.store.resolve_machine(Some("r2"), input(&lab, "gone", "true", json!({"machineId":"agent"})), false).unwrap_err();
    assert!(error.to_string().contains("spare box, which is no longer registered"), "{error}");
}

/// A Mac over SSH (T-186): its helper names the platform at hello, and from
/// then on the attempt is told what a Mac gives: limits reserved for this
/// Core's admission and recorded, never held (macOS has no cgroup), and no
/// pause. The stand-in runs the real helper here and only says "Darwin" in its
/// hello reply, so everything else is the helper's own Linux behaviour.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_mac_is_told_its_limits_are_declared_only_and_that_it_cannot_pause() {
    let lab = lab();
    let path = |name: &str| lab.dir.path().join(name);
    let at = format!("HOME={} YUZUNO_JOBS_MACHINE_ID_FILE={} YUZUNO_JOBS_CAPABILITIES_FILE={}",
        path("home").display(), path("machine-a").display(), path("capabilities.json").display());
    let mac = script(path("ssh-mac"), format!(
        "#!/bin/sh\n{ARGS}request=$(cat)\nreply=$(printf '%s' \"$request\" | {at} /bin/sh -c \"$1\")\ncode=$?\nprintf '%s\\n' \"$reply\" | sed 's/\"platform\": \"Linux\"/\"platform\": \"Darwin\"/'\nexit $code\n"));
    // Before any attempt reached it, nothing is known of the machine.
    assert_eq!(lab.ws.store.machine_platform("m1").unwrap(), None);
    let submitted = submit(&lab, "on-mac", "sleep 2; echo once >> runs.txt");
    assert_eq!(submitted["capabilities"]["platform"], "Linux", "said at submit, before the machine answered");
    let running = until(&lab, &mac, &submitted, |j| j["status"] == "running").await;
    assert_eq!(running["remote"]["platform"], "Darwin", "{running}");
    assert_eq!(running["capabilities"], remote::darwin_capabilities(), "corrected at hello");
    let reason = running["reason"].as_str().unwrap();
    assert!(reason.ends_with("memory declared only, not limited; CPU declared only, not limited; macOS holds no CPU or RAM limit (it has no cgroup): they are reserved for this Core's admission and recorded only"), "{reason}");
    assert_eq!(remote::pause_refusal(&running).unwrap(),
        "Pause is not available for jobs on lab box: it is a Mac, where an attempt has no scope of its own (macOS has no cgroup), and pause freezes only an attempt's own scope; nothing was changed");
    let done = until(&lab, &mac, &submitted, |j| j["reserved"] == false).await;
    assert_eq!(done["status"], "succeeded", "{done}");
    assert_eq!(done["capabilities"]["platform"], "macOS");
    assert_eq!(starts(&lab), 1);
    // A later submit is told what the machine was when it last answered.
    assert_eq!(lab.ws.store.machine_platform("m1").unwrap().as_deref(), Some("Darwin"));
    // The Machines page's too, by the address it answered at (YN-104).
    let at_lab_box = ("m1".to_owned(), "lab-box".to_owned());
    assert_eq!(lab.ws.store.attempt_platforms().unwrap(), std::collections::HashMap::from([(at_lab_box.clone(), "Darwin".to_owned())]));
    // The same machine answering as Linux again: its next attempt says Linux.
    let linux = submit(&lab, "on-linux", "echo once >> runs.txt");
    let ended = until(&lab, &lab.ssh, &linux, |j| j["reserved"] == false).await;
    assert_eq!((ended["status"].as_str(), ended["remote"]["platform"].as_str()), (Some("succeeded"), Some("Linux")), "{ended}");
    assert_eq!(ended["capabilities"], remote::capabilities());
    assert_eq!(lab.ws.store.machine_platform("m1").unwrap().as_deref(), Some("Linux"));
    assert_eq!(lab.ws.store.attempt_platforms().unwrap(), std::collections::HashMap::from([(at_lab_box, "Linux".to_owned())]));
}

/// A stand-in Mac: the real helper on this host, saying "Darwin" at hello.
fn mac(lab: &Lab) -> String {
    let path = |name: &str| lab.dir.path().join(name);
    let at = format!("HOME={} YUZUNO_JOBS_MACHINE_ID_FILE={} YUZUNO_JOBS_CAPABILITIES_FILE={}",
        path("home").display(), path("machine-a").display(), path("capabilities.json").display());
    script(path("ssh-mac"), format!(
        "#!/bin/sh\n{ARGS}request=$(cat)\nreply=$(printf '%s' \"$request\" | {at} /bin/sh -c \"$1\")\ncode=$?\nprintf '%s\\n' \"$reply\" | sed 's/\"platform\": \"Linux\"/\"platform\": \"Darwin\"/'\nexit $code\n"))
}

fn save_mode(lab: &Lab, mode: Option<&str>) {
    let machine = RemoteMachine { limit_mode: mode.map(str::to_owned), ..lab.ws.store.machine("m1").unwrap() };
    lab.ws.store.update_machine(&machine).unwrap();
}

/// On a Mac every attempt runs in the limited mode, whatever its machine
/// saved (YN-104): macOS holds no limit, so strict would refuse every start
/// there. Decided at the attempt's hello, before anything is sent, for an
/// attempt pinned at its start and one bound at submit alike; the machine's
/// setting stays as saved, and the attempt keeps the mode it was bound with
/// beside the one it runs in. The same machine answering as Linux is refused
/// in strict as before.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_mac_runs_every_attempt_limited_whatever_its_machine_saved() {
    let lab = lab();
    let mac = mac(&lab);
    save_mode(&lab, Some("strict"));
    let plain = submit(&lab, "plain", "sleep 2; echo once >> runs.txt");
    let running = until(&lab, &mac, &plain, |j| j["status"] == "running").await;
    assert_eq!((running["executor"]["limitMode"].as_str(), running["executor"]["limitModeSaved"].as_str()), (Some("limited"), Some("strict")), "{running}");
    let reason = running["reason"].as_str().unwrap();
    assert!(reason.ends_with("they are reserved for this Core's admission and recorded only; it runs in the limited mode, as every attempt on macOS does: lab box's saved mode (strict) applies on Linux only"), "{reason}");
    let ended = until(&lab, &mac, &plain, |j| j["reserved"] == false).await;
    assert_eq!(ended["status"], "succeeded", "{ended}");
    assert_eq!(ended["result"]["evidence"]["result"]["limits"]["mode"], "limited", "{ended}");
    assert_eq!(ended["remote"]["digest"].as_str(), Some(remote::digest(&remote::spec(&ended)).as_str()));
    assert_eq!(starts(&lab), 1);
    // Bound strict at submit: bound again as limited before anything was sent.
    let artifacts = json!({"artifacts": [{"path": "out.json", "format": "json"}]});
    let bound = create(&lab, input(&lab, "bound", "echo once >> runs.txt; printf '[1]' > out.json", artifacts.clone()));
    assert_eq!(bound["executor"]["limitMode"], "strict", "{bound}");
    let ended = until(&lab, &mac, &bound, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(ended["status"], "succeeded", "{ended}");
    assert_eq!((ended["executor"]["limitMode"].as_str(), ended["executor"]["limitModeSaved"].as_str()), (Some("limited"), Some("strict")), "{ended}");
    assert_ne!(ended["remote"]["digest"], bound["remote"]["digest"]);
    assert_eq!(ended["remote"]["digest"].as_str(), Some(remote::digest(&remote::spec(&ended)).as_str()));
    assert_eq!(ended["result"]["artifacts"][0]["ok"], true, "{ended}");
    assert_eq!(starts(&lab), 2);
    // A Core that stopped between the hello and the start compares the
    // machine's setting with the one the attempt was bound with, and starts
    // it as bound again.
    let waiting = create(&lab, input(&lab, "restarted", "echo once >> runs.txt; printf '[1]' > out.json", artifacts));
    let id = waiting["id"].as_str().unwrap();
    lab.ws.store.reserve_remote(id).unwrap().unwrap();
    let pinned = lab.ws.store.remote_note(id, &waiting["attempt"],
        json!({"hostId": host_a(), "platform": "Darwin", "digest": waiting["remote"]["digest"]}), None).unwrap().unwrap();
    assert_eq!((pinned["executor"]["limitMode"].as_str(), pinned["executor"]["limitModeSaved"].as_str()), (Some("limited"), Some("strict")), "{pinned}");
    let ended = until(&lab, &mac, &waiting, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!((ended["status"].as_str(), ended["remote"]["digest"].as_str()), (Some("succeeded"), pinned["remote"]["digest"].as_str()), "{ended}");
    assert_eq!(starts(&lab), 3);
    // Saved record-only, it runs limited too.
    save_mode(&lab, None);
    let record_only = submit(&lab, "record-only", "echo once >> runs.txt");
    let ended = until(&lab, &mac, &record_only, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!((ended["status"].as_str(), ended["executor"]["limitMode"].as_str(), ended["executor"]["limitModeSaved"].as_str()),
        (Some("succeeded"), Some("limited"), Some("legacy")), "{ended}");
    // The machine keeps what it saved; answering as Linux, strict refuses as before.
    save_mode(&lab, Some("strict"));
    assert_eq!(lab.ws.store.machine("m1").unwrap().limit_mode.as_deref(), Some("strict"));
    let linux = submit(&lab, "linux", "touch ran-linux");
    let ended = until(&lab, &lab.ssh, &linux, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!((ended["status"].as_str(), ended["executor"]["limitMode"].as_str()), (Some("rejected"), Some("strict")), "{ended}");
    assert!(ended["executor"]["limitModeSaved"].is_null(), "{ended}");
    assert!(ended["reason"].as_str().unwrap().starts_with("Not started on lab box: This machine cannot hold strict limits"), "{ended}");
    assert!(!lab.work.join("ran-linux").exists());
}

/// Bound again on a Mac only for its mode (YN-104, Lead seq 12202): a job
/// bound at submit whose request changed since keeps the digest it was bound
/// with and the mode, and is not started, as on any machine.
#[tokio::test]
async fn a_request_changed_since_it_was_bound_is_not_started_on_a_mac_either() {
    let lab = lab();
    let mac = mac(&lab);
    save_mode(&lab, Some("strict"));
    let bound = create(&lab, input(&lab, "bound", "touch ran", json!({"artifacts": [{"path": "out.json", "format": "json"}]})));
    let id = bound["id"].as_str().unwrap();
    lab.ws.store.db.write().unwrap()
        .execute("UPDATE local_jobs SET data=json_set(data,'$.argv[2]','touch changed') WHERE id=?1", [id]).unwrap();
    let ended = until(&lab, &mac, &bound, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(ended["status"], "rejected", "{ended}");
    assert_eq!(ended["reason"], "Not started on lab box: its request no longer matches the one bound when it was submitted; nothing was sent there");
    assert_eq!((ended["remote"]["platform"].as_str(), ended["executor"]["limitMode"].as_str()), (Some("Darwin"), Some("strict")), "{ended}");
    assert!(ended["executor"]["limitModeSaved"].is_null(), "{ended}");
    assert_eq!(ended["remote"]["digest"], bound["remote"]["digest"]);
    assert!(ended["remote"]["startSentAt"].is_null(), "{ended}");
    assert!(!lab.work.join("ran").exists() && !lab.work.join("changed").exists());
}

/// What a Mac's attempt can be told it gets: the Linux statement's inputs,
/// artifacts and processes, with its own limits and no pause; nothing held
/// promised when the platform is not known (T-186).
#[test]
fn a_mac_is_described_as_holding_no_limits_and_no_pause() {
    let (linux, mac) = (remote::capabilities(), remote::darwin_capabilities());
    assert_eq!(remote::capabilities_for(None), remote::unknown_capabilities());
    assert_eq!(remote::capabilities_for(Some("Linux")), linux);
    assert_eq!(remote::capabilities_for(Some("Darwin")), mac);
    assert_eq!(mac["platform"], "macOS");
    assert!(mac["limits"].as_str().unwrap().contains("macOS holds none of them: it has no cgroup"));
    assert!(mac["pause"].as_str().unwrap().starts_with("unavailable"));
    // A Mac has no NVIDIA GPU; an SSH Linux machine's GPUs are admitted there (YN-83 S2 PR6).
    assert_eq!(mac["gpu"], "unavailable: macOS has no NVIDIA GPU");
    assert!(linux["gpu"].as_str().unwrap().starts_with("By device UUID on that machine"));
    for same in ["executor", "slots", "admission", "inputs", "artifacts", "outputs", "processes", "bootId"] {
        assert_eq!(mac[same], linux[same], "{same}");
    }
}

/// A Mac without the Command Line Tools has Apple's stand-in for python3,
/// which only asks for them: unusable, so the job is not started rather than
/// waiting for an answer that never comes (T-186; the messages are Apple's
/// xcode-select and xcrun ones, not measured on such a Mac).
#[test]
fn apples_stand_in_for_python3_is_not_a_python3() {
    for stderr in [
        "xcode-select: note: No developer tools were found, requesting install.\nIf developer tools are located at a non-default location on disk, use `sudo xcode-select --switch path`",
        "xcrun: error: invalid active developer path (/Library/Developer/CommandLineTools), missing xcrun at: /Library/Developer/CommandLineTools/usr/bin/xcrun",
    ] {
        match remote::parse_reply(Some(1), b"", stderr, "n") {
            remote::Reply::Unusable(why) => assert!(why.starts_with("its python3 is Apple's stand-in, which runs nothing until the Command Line Tools are installed (xcode-select --install)"), "{why}"),
            other => panic!("{stderr}: {other:?}"),
        }
    }
    // Any other failure there is not this: it may pass.
    assert!(matches!(remote::parse_reply(Some(1), b"", "Traceback: KeyError", "n"), remote::Reply::Broken(_)));
}

/// The first job a machine gets, before Core has reached it, is not told the
/// machine is Linux: what can be held there is not known yet, so no limit is
/// promised (T-186, Lead 9134). Through job_submit itself: a machine never
/// reached is unknown, one whose last attempt answered as a Mac is a Mac.
#[tokio::test]
async fn a_first_submit_to_a_machine_not_reached_yet_promises_no_limits() {
    let lab = lab();
    let path = |name: &str| lab.dir.path().join(name);
    let at = format!("HOME={} YUZUNO_JOBS_MACHINE_ID_FILE={} YUZUNO_JOBS_CAPABILITIES_FILE={}",
        path("home").display(), path("machine-a").display(), path("capabilities.json").display());
    let mac = script(path("ssh-mac"), format!(
        "#!/bin/sh\n{ARGS}request=$(cat)\nreply=$(printf '%s' \"$request\" | {at} /bin/sh -c \"$1\")\ncode=$?\nprintf '%s\\n' \"$reply\" | sed 's/\"platform\": \"Linux\"/\"platform\": \"Darwin\"/'\nexit $code\n"));
    // m1 answers once as a Mac (driven here, before job_submit starts the executor's own loop).
    let earlier = submit(&lab, "earlier", "true");
    let done = until(&lab, &mac, &earlier, |j| j["reserved"] == false).await;
    assert_eq!((done["status"].as_str(), done["remote"]["platform"].as_str()), (Some("succeeded"), Some("Darwin")), "{done}");
    // m2 was never reached.
    lab.ws.store.add_machine(&RemoteMachine {
        id: "m2".into(), name: "new box".into(), target: "new-box".into(), codex: "codex".into(),
        default_cwd: lab.work.to_string_lossy().into_owned(), limit_mode: Some("limited".into()), ..Default::default()
    }).unwrap();
    let request = |id: &str, machine: &str| json!({"requestId":id,"taskId":"T-1","name":id,"cwd":lab.work,"argv":["/bin/sh","-c","true"],
        "env":{"PATH":"/usr/bin:/bin"},"resources":{"cpuMillis":500,"memoryMiB":128,"swapMiB":0},"timeoutSeconds":120,
        "guardGit":false,"machineId":machine});
    let first = super::call(lab.ws.clone(), Some("a".into()), "job_submit".into(), request("first-on-new", "m2")).await.unwrap();
    assert_eq!(first["capabilities"], remote::unknown_capabilities(), "{first}");
    let limits = first["capabilities"]["limits"].as_str().unwrap();
    assert!(limits.starts_with("Not known yet") && limits.contains("not as held"), "{limits}");
    let on_mac = super::call(lab.ws.clone(), Some("a".into()), "job_submit".into(), request("next-on-mac", "m1")).await.unwrap();
    assert_eq!(on_mac["capabilities"], remote::darwin_capabilities(), "{on_mac}");
}

/// A stand-in for OpenSSH on the lab machine that logs each request first.
fn counting(lab: &Lab) -> String {
    let path = |name: &str| lab.dir.path().join(name);
    let a = format!("HOME={} YUZUNO_JOBS_MACHINE_ID_FILE={} YUZUNO_JOBS_CAPABILITIES_FILE={}",
        path("home").display(), path("machine-a").display(), path("capabilities.json").display());
    script(path("ssh-counting"), format!(
        "#!/bin/sh\n{ARGS}request=$(cat)\nprintf '%s\\n' \"$request\" >> '{}'\nprintf '%s' \"$request\" | {a} exec /bin/sh -c \"$1\"\n",
        path("calls.log").display()))
}

/// The helper calls made so far about this job.
fn calls(lab: &Lab, of: &Value) -> usize {
    let id = of["id"].as_str().unwrap();
    std::fs::read_to_string(lab.dir.path().join("calls.log")).unwrap_or_default().lines().filter(|line| line.contains(id)).count()
}

/// As if this job was last checked `ago`.
fn checked_ago(lab: &Lab, of: &Value, ago: Duration) {
    let at = Instant::now().checked_sub(ago).unwrap();
    lab.ws.jobs.remote_seen.lock().unwrap().insert(of["id"].as_str().unwrap().to_owned(), at);
}

/// The loop's own pass, with the remote sessions.
async fn live_pass(lab: &Lab, program: &str) {
    let programs = remote::Programs { ssh: program, windows: None, mux: None, mac: remote::MAC_TOOLS };
    remote::pass(&lab.ws, &programs, true).await.unwrap();
}

/// YN-83 S2 PR4: what the machine's session says decides only when an
/// attempt is checked; its state still comes from the helper alone.
#[tokio::test]
async fn a_session_that_covers_an_attempt_spaces_its_checks_and_a_change_or_cancel_brings_one_at_once() {
    let lab = lab();
    let ssh = counting(&lab);
    let first = submit(&lab, "covered", "sleep 60");
    tick(&lab, &ssh).await;
    let running = job(&lab, &first);
    assert_eq!(running["status"], "running", "{running}");
    let attempt = crate::remote_service::Attempt::new(first["id"].as_str().unwrap(), first["attempt"].as_str().unwrap()).unwrap();
    let fake = lab.ws.machine_live.fake_session(&lab.ws.store.machine("m1").unwrap(), running["remote"]["hostId"].as_str());
    // The pass asks the session for the attempt; with no scan yet, 10 s.
    checked_ago(&lab, &first, Duration::from_secs(11));
    let before = calls(&lab, &first);
    live_pass(&lab, &ssh).await;
    let (set, held) = fake.asked().expect("asked for the set");
    assert_eq!(held, vec![attempt.clone()]);
    assert_eq!(calls(&lab, &first), before + 1);
    // Covered: a fresh, answered scan of that set. Checked after 60 s, not 10 s.
    let covered = |changed: BTreeMap<crate::remote_service::Attempt, Instant>| fake.scan(set, true, changed, Instant::now());
    let count = calls(&lab, &first);
    for ago in [11, 30, 59] {
        covered(BTreeMap::new());
        checked_ago(&lab, &first, Duration::from_secs(ago));
        live_pass(&lab, &ssh).await;
        assert_eq!(calls(&lab, &first), count, "covered, checked {ago} s ago");
    }
    covered(BTreeMap::new());
    checked_ago(&lab, &first, Duration::from_secs(61));
    live_pass(&lab, &ssh).await;
    assert_eq!(calls(&lab, &first), count + 1);
    // It says the attempt changed after that check: checked at the next pass,
    // once; what the helper says stays the state.
    covered(BTreeMap::from([(attempt.clone(), Instant::now())]));
    live_pass(&lab, &ssh).await;
    assert_eq!(calls(&lab, &first), count + 2);
    live_pass(&lab, &ssh).await;
    assert_eq!(calls(&lab, &first), count + 2, "the same change brings one check");
    assert_eq!(job(&lab, &first)["status"], "running");
    // The scan is of another set, unanswered, or stale, or the session runs
    // on another host: back to every 10 s.
    let count = calls(&lab, &first);
    let stale = Instant::now().checked_sub(Duration::from_secs(7)).unwrap();
    for (n, (of, answered, at)) in [(set + 1, true, Instant::now()), (set, false, Instant::now()), (set, true, stale)].into_iter().enumerate() {
        fake.scan(of, answered, BTreeMap::new(), at);
        checked_ago(&lab, &first, Duration::from_secs(11));
        live_pass(&lab, &ssh).await;
        assert_eq!(calls(&lab, &first), count + n + 1, "not covered ({n})");
    }
    let elsewhere = lab.ws.machine_live.fake_session(&lab.ws.store.machine("m1").unwrap(), Some(&"e".repeat(32)));
    live_pass(&lab, &ssh).await;
    let (set, _) = elsewhere.asked().unwrap();
    elsewhere.scan(set, true, BTreeMap::new(), Instant::now());
    let count = calls(&lab, &first);
    checked_ago(&lab, &first, Duration::from_secs(11));
    live_pass(&lab, &ssh).await;
    assert_eq!(calls(&lab, &first), count + 1, "a session on another host covers nothing");
    // Covered again, and cancelled: checked at once.
    let fake = lab.ws.machine_live.fake_session(&lab.ws.store.machine("m1").unwrap(), running["remote"]["hostId"].as_str());
    live_pass(&lab, &ssh).await;
    let (set, _) = fake.asked().unwrap();
    fake.scan(set, true, BTreeMap::new(), Instant::now());
    checked_ago(&lab, &first, Duration::from_secs(1));
    let count = calls(&lab, &first);
    cancel(&lab, &first);
    live_pass(&lab, &ssh).await;
    assert!(calls(&lab, &first) > count, "a cancel is acted on at once");
    let done = until(&lab, &ssh, &first, |j| j["reserved"] == false).await;
    assert_eq!(done["status"], "cancelled", "{done}");
    // Nothing held now: the session is asked for no attempts.
    live_pass(&lab, &ssh).await;
    assert_eq!(fake.asked().unwrap().1, vec![]);
}

#[test]
fn a_check_is_due_by_the_cancel_the_change_or_the_cadence_and_roots_match_by_their_text() {
    use crate::remote_service::Notice;
    let now = Instant::now();
    let ago = |seconds: u64| Some(now.checked_sub(Duration::from_secs(seconds)).unwrap());
    let covered = Notice { covered: true, changed: None };
    let plain = Notice::default();
    assert!(remote::check_now(now, None, false, covered));
    assert!(!remote::check_now(now, ago(9), false, plain));
    assert!(remote::check_now(now, ago(10), false, plain));
    assert!(!remote::check_now(now, ago(59), false, covered));
    assert!(remote::check_now(now, ago(60), false, covered));
    assert!(remote::check_now(now, ago(1), true, covered));
    // A change counts only when said after the last check began.
    assert!(remote::check_now(now, ago(5), false, Notice { covered: true, changed: ago(4) }));
    assert!(!remote::check_now(now, ago(5), false, Notice { covered: true, changed: ago(5) }));
    assert!(!remote::check_now(now, ago(5), false, Notice { covered: true, changed: ago(6) }));
    for (sent, watched, same) in [
        ("/srv/yuzuno", "/srv/yuzuno", true),
        ("/home/a/.yuzuno-data", "~/.yuzuno-data", true),
        ("~/.yuzuno", "~/.yuzuno", true),
        ("/home/a/x.yuzuno-data", "~/.yuzuno-data", false),
        ("/home/a/.yuzuno-data", "~/other", false),
        ("/srv/a", "/srv/b", false),
        ("~/.yuzuno", "/home/a/.yuzuno", false),
        ("", "~/.yuzuno", false),
    ] {
        assert_eq!(remote::same_root(sent, watched), same, "{sent} {watched}");
    }
}

/// What goes to an SSH machine as one argument of `python3 -c` is the boot
/// (jobs_boot.py), not the helper, which outgrew Linux's MAX_ARG_STRLEN (32
/// pages, 131,072 bytes with 4 KiB pages, include/uapi/linux/binfmts.h; YN-83
/// S2 design §3.8) and is installed there by its digest instead (YN-280). The
/// boot names that digest, leaves its docstring here, and takes a helper of
/// at most 1 MiB; This Mac still runs the helper itself, as one argument.
#[test]
fn the_jobs_boot_command_fits_one_argument_and_names_the_helper() {
    use sha2::Digest;
    let helper = include_str!("remote_job.py");
    let command = remote::boot_command();
    assert!(command.len() <= 8 * 1024, "the boot's command is {} bytes", command.len());
    let sha = format!("{:x}", sha2::Sha256::digest(helper.as_bytes()));
    assert_eq!(remote::helper_sha256(), sha);
    assert!(command.contains(&format!("SHA = \"{sha}\"")), "{command}");
    assert!(!command.contains("@SHA256@") && !command.contains("What Core runs"), "{command}");
    assert!(helper.len() <= 1024 * 1024, "the boot takes a helper of at most 1 MiB: {}", helper.len());
}

/// The helper is installed on an SSH machine once, by its digest, under the
/// data root a call names (jobs_boot.py), and checked at each call: the first
/// call is answered need_helper, installs it and is made again (three SSH
/// runs); the next runs it as installed (one). A copy changed there, or a
/// link in its place, is not run: it is installed again, and the link's
/// target is left as it was. A copy of another digest unused for more than
/// 7 days is removed with an install; a newer one stays.
#[tokio::test]
async fn the_jobs_helper_is_installed_once_by_its_digest_and_checked_at_each_call() {
    use std::io::Write;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let lab = lab();
    let runs = lab.dir.path().join("runs.txt");
    let counting = script(lab.dir.path().join("ssh-counting"),
        format!("#!/bin/sh
echo run >> {}
exec {} \"$@\"
", runs.display(), lab.ssh));
    let count = || std::fs::read_to_string(&runs).map_or(0, |text| text.lines().count());
    let machine = lab.ws.store.machine("m1").unwrap();
    let hello = || json!({"action": "hello", "root": "~/.yuzuno-boot"});
    let helpers = in_home(&lab, "~/.yuzuno-boot").join("helpers");
    std::fs::create_dir_all(&helpers).unwrap();
    std::fs::set_permissions(in_home(&lab, "~/.yuzuno-boot"), std::fs::Permissions::from_mode(0o700)).unwrap();
    std::fs::set_permissions(&helpers, std::fs::Permissions::from_mode(0o700)).unwrap();
    let (stale, recent) = (helpers.join(format!("jobs-{}.py", "a".repeat(64))), helpers.join(format!("jobs-{}.py", "b".repeat(64))));
    std::fs::write(&stale, "old").unwrap();
    std::fs::write(&recent, "newer").unwrap();
    let eight_days = std::time::SystemTime::now() - std::time::Duration::from_secs(8 * 24 * 3600);
    std::fs::File::options().write(true).open(&stale).unwrap().set_modified(eight_days).unwrap();
    let installed = helpers.join(format!("jobs-{}.py", remote::helper_sha256()));
    let answered = |reply: remote::Reply| match reply {
        remote::Reply::Answer(reply) => assert_eq!(reply["status"], "hello", "{reply}"),
        other => panic!("{other:?}"),
    };

    answered(remote::invoke(&counting, &machine, hello()).await);
    assert_eq!(count(), 3, "need_helper, the install, the call again");
    let meta = std::fs::symlink_metadata(&installed).unwrap();
    assert_eq!((meta.is_file(), meta.mode() & 0o777, meta.len()), (true, 0o600, include_str!("remote_job.py").len() as u64));
    assert!(!stale.exists() && recent.exists(), "only the copy unused for 7 days is removed");
    answered(remote::invoke(&counting, &machine, hello()).await);
    assert_eq!(count(), 4, "installed: one run");
    assert_eq!(std::fs::symlink_metadata(&installed).unwrap().ino(), meta.ino(), "not installed again");

    // Changed there: not run, installed again.
    std::fs::OpenOptions::new().append(true).open(&installed).unwrap().write_all(b"\nraise SystemExit(9)\n").unwrap();
    answered(remote::invoke(&counting, &machine, hello()).await);
    assert_eq!(count(), 7);
    assert_eq!(std::fs::read(&installed).unwrap(), include_str!("remote_job.py").as_bytes());
    // A link in its place, to a file with the right bytes: not followed.
    let elsewhere = lab.dir.path().join("elsewhere.py");
    std::fs::write(&elsewhere, include_str!("remote_job.py")).unwrap();
    std::fs::remove_file(&installed).unwrap();
    std::os::unix::fs::symlink(&elsewhere, &installed).unwrap();
    answered(remote::invoke(&counting, &machine, hello()).await);
    assert_eq!(count(), 10);
    assert!(std::fs::symlink_metadata(&installed).unwrap().is_file(), "the link was replaced, not written through");
    assert_eq!(std::fs::read(&elsewhere).unwrap(), include_str!("remote_job.py").as_bytes());
    // A root the helper would refuse installs nothing and is refused.
    match remote::invoke(&counting, &machine, json!({"action": "hello", "root": "~/../x"})).await {
        remote::Reply::Refused(why) => assert!(why.contains("root must"), "{why}"),
        other => panic!("{other:?}"),
    }
}

/// v4 (YN-83 S2) binds the Git state guardGit froze there and its
/// exclusions, and names the fields later slices fill; v1 to v3 stay what
/// they were (above). The same vectors as the helper's own test
/// (acceptance/remote-jobs/helper_test.py).
#[test]
fn the_digest_v4_binds_the_git_guard_and_matches_the_helper() {
    let base = json!({"argv":["true"],"cwd":"/w","env":{},"timeoutSeconds":5});
    let mut whole = base.clone();
    whole["git"] = json!({"frozen":{"root":"/w","head":"c".repeat(40),"statusSha256":"d".repeat(64)},"guardExclude":[]});
    assert_eq!(remote::digest(&whole), "75a0d895d5548a9b1efd3e39fbca89118b0ebe5e81483a0f53c6938af8b1bd81");
    let mut scoped = base.clone();
    scoped["limits"] = json!({"mode":"strict","cpuMillis":500,"memoryMiB":64,"swapMiB":0});
    scoped["inputs"] = json!([{"path":"/w/gone.txt","absolutePath":"/w/gone.txt","sha256":null}]);
    scoped["git"] = json!({"frozen":{"root":"/w","head":"c".repeat(40),"statusSha256":"d".repeat(64),
        "guardPaths":[{"path":"src","object":"e".repeat(40),"type":"tree"},{"path":"new","object":null,"type":null}]},
        "guardExclude":["/w/out.txt"]});
    assert_eq!(remote::digest(&scoped), "9b038eba01d76781000a299fca6a281f7113be243dd01b24aeb55c51d9bfe58c");
    let mut no_tree = base.clone();
    no_tree["git"] = json!({"frozen":null,"guardExclude":[]});
    assert_eq!(remote::digest(&no_tree), "a4824b22996bd6066dff00a43359796b584755cf040b4d41ee511e26810e0a99");
    // No git, or a null one, is v1 byte for byte.
    let mut null = base.clone();
    null["git"] = Value::Null;
    assert_eq!(remote::digest(&null), "9fd6c28e5279171ad00e05426404968e28d63227503f7d147a3a41a5c78ad84b");
    for (key, value) in [("head", json!("f".repeat(40))), ("statusSha256", json!("0".repeat(64))), ("root", json!("/v"))] {
        let mut moved = whole.clone();
        moved["git"]["frozen"][key] = value;
        assert_ne!(remote::digest(&moved), remote::digest(&whole), "{key}");
    }
    let mut excluded = whole.clone();
    excluded["git"]["guardExclude"] = json!(["/w/out.txt"]);
    assert_ne!(remote::digest(&excluded), remote::digest(&whole));
    // A job without guardGit, as every job before it, sends no git: its
    // request and digest are as before. Windows never carries it.
    for (kind, guard) in [("ssh", json!(false)), ("mac", json!(false)), ("ssh", Value::Null), ("windows", json!(true))] {
        let job = json!({"argv":["true"],"cwd":"/w","env":{},"timeoutSeconds":5,"guardGit":guard,
            "executor":{"kind":kind,"limitMode":"legacy"},"snapshot":{"cwd":"/w","remote":true}});
        assert!(remote::spec(&job).get("git").is_none(), "{kind} {guard}");
    }
}

/// `git` in the lab's work tree, as a person with a synthetic identity and
/// no configuration of their own runs it.
fn git(lab: &Lab, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(&lab.work)
        .args(args)
        .env("HOME", lab.dir.path().join("home"))
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .envs([("GIT_AUTHOR_NAME", "Lab"), ("GIT_COMMITTER_NAME", "Lab")])
        .envs([("GIT_AUTHOR_EMAIL", "lab@example.invalid"), ("GIT_COMMITTER_EMAIL", "lab@example.invalid")])
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

/// The lab's work folder as a Git work tree with a.txt, b.txt and src/x.txt
/// committed; HEAD.
fn repo(lab: &Lab) -> String {
    std::fs::create_dir_all(lab.work.join("src")).unwrap();
    for (name, text) in [("a.txt", "v1\n"), ("b.txt", "b\n"), ("src/x.txt", "x\n")] {
        std::fs::write(lab.work.join(name), text).unwrap();
    }
    git(lab, &["init", "-q"]);
    git(lab, &["add", "."]);
    git(lab, &["commit", "-qm", "first"]);
    git(lab, &["rev-parse", "HEAD"])
}

/// As job_submit with guardGit: what the machine froze there.
async fn guarded(lab: &Lab, program: &str, paths: &[&str]) -> anyhow::Result<Value> {
    let paths: Vec<String> = paths.iter().map(|p| p.to_string()).collect();
    let programs = remote::Programs { ssh: program, windows: None, mux: None, mac: remote::MAC_TOOLS };
    remote::remote_snapshot_with(&lab.ws, &programs, "m1", &lab.work.to_string_lossy(), &[], Some((&paths, &[]))).await
}

/// guardGit on an SSH machine (YN-83 S2): its helper freezes cwd's work tree
/// there at submit, as host.py does here, and the job records it with the
/// machine that answered and binds it (v4). A tracked file changed while
/// queued, frozen or not, rejects the start in this host's words, releases
/// the slot and is told once; unchanged, the command runs.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn guard_git_freezes_the_work_tree_on_the_machine_and_a_change_while_queued_rejects_the_start() {
    let lab = lab();
    let head = repo(&lab);
    std::fs::write(lab.work.join("a.txt"), "v2\n").unwrap();
    let snapshot = guarded(&lab, &lab.ssh, &[]).await.unwrap();
    let root = lab.work.canonicalize().unwrap();
    let a = root.join("a.txt").to_string_lossy().into_owned();
    assert_eq!((snapshot["git"]["root"].as_str(), snapshot["git"]["head"].as_str()), (root.to_str(), Some(head.as_str())), "{snapshot}");
    assert_eq!((snapshot["git"]["hostId"].clone(), snapshot["hostId"].clone()), (json!(host_a()), json!(host_a())));
    assert!(snapshot["git"]["statusSha256"].as_str().is_some_and(|sha| sha.len() == 64));
    let files = snapshot["files"].as_array().unwrap();
    assert_eq!(files.len(), 1, "only the changed tracked file: {snapshot}");
    assert_eq!((files[0]["path"].as_str(), files[0]["tracked"].as_bool()), (Some(a.as_str()), Some(true)));
    assert_eq!(files[0]["sha256"], json!(sha("v2\n")));
    let changed = create_frozen(&lab, input(&lab, "changed", "touch ran", json!({"guardGit":true})), snapshot.clone());
    assert_eq!(changed["remote"]["prebound"]["request"], "v4", "{changed}");
    let spec = remote::spec(&changed);
    assert_eq!(spec["git"]["frozen"]["head"], json!(head));
    assert!(spec["git"]["frozen"].get("hostId").is_none(), "the machine is in the request's binding, not its Git state");
    assert_eq!(changed["remote"]["digest"], json!(remote::digest(&spec)));
    std::fs::write(lab.work.join("a.txt"), "v3\n").unwrap();
    let ended = until(&lab, &lab.ssh, &changed, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(ended["status"], "rejected", "{ended}");
    assert_eq!(ended["reason"], format!("Guarded inputs changed while queued ({a} (its content changed)); command was not started."));
    assert!(!lab.work.join("ran").exists(), "the command never ran");
    let told = ended["notifications"].clone();
    assert!(told["rejected"].is_string() && told.as_object().unwrap().len() == 1, "{told}");
    tick(&lab, &lab.ssh).await;
    assert_eq!(job(&lab, &changed)["notifications"], told, "told once");
    // A tracked file that was unchanged at submit is named too.
    let snapshot = guarded(&lab, &lab.ssh, &[]).await.unwrap();
    let other = create_frozen(&lab, input(&lab, "other", "touch ran", json!({"guardGit":true})), snapshot);
    std::fs::write(lab.work.join("b.txt"), "changed\n").unwrap();
    let ended = until(&lab, &lab.ssh, &other, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(ended["reason"], format!("Guarded inputs changed while queued ({}); command was not started.", root.join("b.txt").display()));
    // Unchanged, it runs; untracked files (its own output) are not frozen.
    git(&lab, &["checkout", "--", "b.txt"]);
    let snapshot = guarded(&lab, &lab.ssh, &[]).await.unwrap();
    let runs = create_frozen(&lab, input(&lab, "runs", "cat a.txt > out.txt", json!({"guardGit":true})), snapshot);
    let ended = until(&lab, &lab.ssh, &runs, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!((ended["status"].as_str(), ended["reason"].as_str()), (Some("succeeded"), Some("success")), "{ended}");
    assert_eq!(std::fs::read_to_string(lab.work.join("out.txt")).unwrap(), "v3\n");
    // Outside any work tree no Git state is frozen, and the job still binds it.
    let outside = lab.dir.path().join("plain");
    std::fs::create_dir_all(&outside).unwrap();
    let programs = remote::Programs { ssh: &lab.ssh, windows: None, mux: None, mac: remote::MAC_TOOLS };
    let none: &[String] = &[];
    let snapshot = remote::remote_snapshot_with(&lab.ws, &programs, "m1", &outside.to_string_lossy(), &[], Some((none, none))).await.unwrap();
    assert!(snapshot["git"].is_null() && snapshot["files"] == json!([]), "{snapshot}");
}

/// With guardPaths HEAD may move while queued: a commit elsewhere leaves the
/// guarded paths as they were and the command runs, with what its start
/// found recorded as local jobs record it; a commit under a guarded path
/// rejects it, naming the path as this host does.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn guard_paths_on_the_machine_let_head_move_but_not_the_guarded_content() {
    let lab = lab();
    let head = repo(&lab);
    let snapshot = guarded(&lab, &lab.ssh, &["src"]).await.unwrap();
    let objects = snapshot["git"]["guardPaths"].as_array().unwrap();
    assert_eq!((objects[0]["path"].as_str(), objects[0]["type"].as_str()), (Some("src"), Some("tree")), "{snapshot}");
    let first = create_frozen(&lab, input(&lab, "elsewhere", "true", json!({"guardGit":true,"guardPaths":["src"]})), snapshot);
    std::fs::write(lab.work.join("b.txt"), "moved on\n").unwrap();
    git(&lab, &["commit", "-qam", "elsewhere"]);
    let ended = until(&lab, &lab.ssh, &first, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(ended["status"], "succeeded", "{ended}");
    let guard = &ended["result"]["guard"];
    assert_eq!((guard["headAtSubmit"].as_str(), guard["guardedUnchanged"].as_bool()), (Some(head.as_str()), Some(true)), "{ended}");
    assert_eq!(guard["headAtStart"], json!(git(&lab, &["rev-parse", "HEAD"])));
    let snapshot = guarded(&lab, &lab.ssh, &["src"]).await.unwrap();
    let second = create_frozen(&lab, input(&lab, "under", "touch ran", json!({"guardGit":true,"guardPaths":["src"]})), snapshot);
    std::fs::write(lab.work.join("src/x.txt"), "y\n").unwrap();
    git(&lab, &["commit", "-qam", "under src"]);
    let ended = until(&lab, &lab.ssh, &second, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(ended["status"], "rejected", "{ended}");
    assert_eq!(ended["reason"], "Guarded inputs changed while queued (the committed content of guarded path src); command was not started.");
    assert!(!lab.work.join("ran").exists());
    // guardPaths outside the work tree, or without one, refuse the submit.
    let error = guarded(&lab, &lab.ssh, &["../elsewhere"]).await.unwrap_err().to_string();
    assert!(error.starts_with("Inputs on lab box cannot be frozen, so nothing was submitted: guardPaths must be inside the Git work tree of cwd"), "{error}");
}

/// YN-194 (P6b): with guardGit the helper checks the work tree again on the
/// machine once the command exits, as host.py's worker does here: a tracked
/// file the command changed is named in result.guardAtExit and its exit
/// status stays its own; its own declared tracked artifact is left out; a
/// job without guardGit is not checked.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn guard_git_is_checked_again_on_the_machine_when_the_command_exits() {
    let lab = lab();
    repo(&lab);
    let root = lab.work.canonicalize().unwrap();
    let settled = |j: &Value| j["reserved"] == false && j["status"] != "queued";
    let snapshot = guarded(&lab, &lab.ssh, &[]).await.unwrap();
    let writes = create_frozen(&lab, input(&lab, "writes", "echo v2 > a.txt; exit 3", json!({"guardGit":true})), snapshot);
    let ended = until(&lab, &lab.ssh, &writes, settled).await;
    assert_eq!((ended["status"].as_str(), ended["reason"].as_str()), (Some("failed"), Some("exit-code 3")), "{ended}");
    let exit = &ended["result"]["guardAtExit"];
    assert_eq!((exit["unchanged"].as_bool(), &exit["changed"]), (Some(false), &json!([root.join("a.txt")])), "{ended}");
    assert_eq!(exit["attempt"], ended["attempt"]);
    assert!(exit["reason"].as_str().unwrap().contains("changed while the command ran"), "{exit}");
    git(&lab, &["checkout", "--", "a.txt"]);
    let snapshot = guarded(&lab, &lab.ssh, &[]).await.unwrap();
    let own = create_frozen(&lab, input(&lab, "own", "echo out > b.txt",
        json!({"guardGit":true,"artifacts":[{"path":"b.txt","format":"bytes"}]})), snapshot);
    let ended = until(&lab, &lab.ssh, &own, settled).await;
    assert_eq!(ended["status"], "succeeded", "{ended}");
    assert_eq!(ended["result"]["guardAtExit"]["unchanged"], true, "its own artifact is left out: {ended}");
    let plain = create(&lab, input(&lab, "plain", "echo v3 > a.txt", json!({})));
    let ended = until(&lab, &lab.ssh, &plain, settled).await;
    assert!(ended["status"] == "succeeded" && ended["result"].get("guardAtExit").is_none(), "{ended}");
    // A cancelled attempt never claims its tree was unchanged: the check runs
    // only once the command ended by itself and its group was stopped.
    git(&lab, &["checkout", "--", "a.txt"]);
    let snapshot = guarded(&lab, &lab.ssh, &[]).await.unwrap();
    let stopped = create_frozen(&lab, input(&lab, "stopped", "sleep 60", json!({"guardGit":true})), snapshot);
    until(&lab, &lab.ssh, &stopped, |j| j["status"] == "running").await;
    cancel(&lab, &stopped);
    let ended = until(&lab, &lab.ssh, &stopped, settled).await;
    assert_eq!(ended["status"], "cancelled", "{ended}");
    assert!(ended["result"].get("guardAtExit").is_none(), "{ended}");
}

/// The Git there is the account's own, on its PATH, as python3 is: none, or
/// Apple's stand-in on a Mac without the Command Line Tools, refuses the
/// submit with why, and nothing is frozen.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn guard_git_needs_a_git_on_the_accounts_path_there() {
    let lab = lab();
    repo(&lab);
    let python = std::process::Command::new("sh").args(["-c", "command -v python3"]).output().unwrap();
    let python = String::from_utf8(python.stdout).unwrap().trim().to_owned();
    let a = format!("HOME={} YUZUNO_JOBS_MACHINE_ID_FILE={} YUZUNO_JOBS_CAPABILITIES_FILE={} GIT_CEILING_DIRECTORIES={}",
        lab.dir.path().join("home").display(), lab.dir.path().join("machine-a").display(), lab.dir.path().join("capabilities.json").display(),
        lab.dir.path().display());
    let account = |name: &str, git: Option<&str>| {
        let bin = lab.dir.path().join(name);
        std::fs::create_dir_all(&bin).unwrap();
        std::os::unix::fs::symlink(&python, bin.join("python3")).unwrap();
        if let Some(body) = git {
            script(bin.join("git"), body.to_owned());
        }
        script(lab.dir.path().join(format!("ssh-{name}")), format!("#!/bin/sh\n{ARGS}{a} PATH={} exec /bin/sh -c \"$1\"\n", bin.display()))
    };
    let none = account("no-git", None);
    let error = guarded(&lab, &none, &[]).await.unwrap_err().to_string();
    assert_eq!(error, "Inputs on lab box cannot be frozen, so nothing was submitted: `git` is not on this account's PATH there");
    // Apple's /usr/bin/git without the tools: it only asks for them.
    let apple = account("apple-git", Some("#!/bin/sh\necho 'xcode-select: note: No developer tools were found, requesting install.' >&2\nexit 1\n"));
    let error = guarded(&lab, &apple, &[]).await.unwrap_err().to_string();
    assert_eq!(error, "Inputs on lab box cannot be frozen, so nothing was submitted: its git is Apple's stand-in, which runs nothing until the Command Line Tools are installed (xcode-select --install)");
}

/// guard_rules_tests.py: the rules host.py and remote_job.py now carry from
/// one source (core/src/jobs/guard_rules.py) answer as each helper answered
/// before it shared them, field for field, on the same frozen facts; both
/// copies answer alike; the snapshot keeps the shape older records read.
#[cfg(target_os = "linux")]
#[test]
fn the_shared_guard_rules_answer_as_each_helper_did() {
    let temp = tempfile::tempdir().unwrap();
    let source = |name: &str| std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/jobs").join(name);
    let output = std::process::Command::new("/usr/bin/python3")
        .args(["-I", "-B"])
        .args([source("guard_rules_tests.py"), source("host.py"), source("remote_job.py"),
                source("guard_rules.py")])
        .env("HOME", temp.path())
        .env("TMPDIR", temp.path())
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "guard_rules_tests.py failed:\n{stderr}");
    let ran = stderr.lines().find_map(|line| line.strip_prefix("Ran ")?.split_whitespace().next()?.parse::<usize>().ok());
    assert!(ran >= Some(30), "guard_rules_tests.py ran {ran:?} tests:\n{stderr}");
}

/// remote_git_parity_tests.py: guardGit on a machine (remote_job.py
/// git_snapshot) answers as guardGit on this host (host.py snapshot) on the
/// same work trees: the same state, files and refusals (YN-83 S2).
#[cfg(target_os = "linux")]
#[test]
fn guard_git_on_a_machine_answers_as_on_this_host() {
    let temp = tempfile::tempdir().unwrap();
    let source = |name: &str| std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/jobs").join(name);
    let output = std::process::Command::new("/usr/bin/python3")
        .args(["-I", "-B"])
        .args([source("remote_git_parity_tests.py"), source("host.py"), source("remote_job.py")])
        .env("HOME", temp.path())
        .env("TMPDIR", temp.path())
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "remote_git_parity_tests.py failed:\n{stderr}");
    let ran = stderr.lines().find_map(|line| line.strip_prefix("Ran ")?.split_whitespace().next()?.parse::<usize>().ok());
    assert!(ran >= Some(10), "remote_git_parity_tests.py ran {ran:?} tests:\n{stderr}");
}

/// YN-83 S2 PR5: an SSH machine's session reads its GPUs while a Job there
/// asks for one, queued or holding its slot; its attempts are scanned only
/// once their start was sent.
#[test]
fn a_machines_hold_names_its_sent_attempts_and_whether_a_job_there_asks_for_a_gpu() {
    let id = |n: u32| format!("{n:08x}-0000-4000-8000-000000000000");
    let job = |n: u32, machine: &str, status: &str, reserved: bool, sent: bool, gpu: bool| {
        let mut job = json!({"id": id(n), "attempt": id(100 + n), "status": status, "reserved": reserved,
            "executor": {"kind": "ssh", "machineId": machine}, "remote": {}});
        if sent {
            job["remote"]["startSentAt"] = json!("2026-11-16T07:00:00Z");
        }
        if gpu {
            job["gpu"] = json!({"memoryMiB": 1024});
        }
        job
    };
    let attempt = |n: u32| crate::remote_service::Attempt::new(&id(n), &id(100 + n)).unwrap();
    let mut windows = job(9, "windows", "running", true, true, true);
    windows["executor"]["kind"] = json!("windows");
    let holds = remote::holds(&[
        job(1, "m1", "running", true, true, false),
        job(2, "m1", "queued", false, false, true),
        job(3, "m1", "starting", true, false, false),
        job(4, "m2", "running", true, true, false),
        job(5, "m3", "unknown", true, true, true),
        job(6, "m4", "queued", false, false, false),
        windows,
    ]);
    assert_eq!(holds.keys().cloned().collect::<Vec<_>>(), vec!["m1", "m2", "m3"]);
    assert_eq!((holds["m1"].attempts.clone(), holds["m1"].gpu), (vec![attempt(1)], true));
    assert_eq!((holds["m2"].attempts.clone(), holds["m2"].gpu), (vec![attempt(4)], false));
    assert_eq!((holds["m3"].attempts.clone(), holds["m3"].gpu), (vec![attempt(5)], true));
}

/// v4 binds a stage's needs (YN-83 S2 PR3), its upstream records not: they
/// are what its upstream succeeded with, checked again there. A git-only v4
/// start keeps its digest. The same vectors as helper_test.py.
#[test]
fn the_digest_v4_binds_a_stages_needs_and_keeps_a_git_only_start_as_it_was() {
    let base = json!({"argv":["true"],"cwd":"/w","env":{},"timeoutSeconds":5});
    let mut root = base.clone();
    root["needs"] = json!([]);
    root["upstream"] = json!([{"stage":"x","cwd":"/w"}]);
    root["guardChecks"] = json!([]);
    assert_eq!(remote::digest(&root), "be30acc1923cb324a6a179750534a352a447cd7be499761853053cccd1c9e75e");
    root["upstream"] = json!([]);
    assert_eq!(remote::digest(&root), "be30acc1923cb324a6a179750534a352a447cd7be499761853053cccd1c9e75e", "upstream is not bound");
    let mut needs = base.clone();
    needs["needs"] = json!(["prep", "train"]);
    assert_eq!(remote::digest(&needs), "0a051faf789cd2f61f28a3bbd83510c5bcadaf7fb9ce8f1a11ad05121bc91e1c");
    let mut whole = base;
    whole["git"] = json!({"frozen":{"root":"/w","head":"c".repeat(40),"statusSha256":"d".repeat(64)},"guardExclude":[]});
    assert_eq!(remote::digest(&whole), "75a0d895d5548a9b1efd3e39fbca89118b0ebe5e81483a0f53c6938af8b1bd81");
}

/// v4 binds declared outputs too (YN-83 S2 PR2); a v4 start of PR1's shape
/// (git, no outputs) keeps its digest. The same vectors as helper_test.py.
#[test]
fn the_digest_v4_binds_outputs_and_keeps_a_git_only_start_as_it_was() {
    let base = json!({"argv":["true"],"cwd":"/w","env":{},"timeoutSeconds":5});
    let mut outputs = base.clone();
    outputs["outputs"] = json!(["out/report.txt", "log.txt"]);
    assert_eq!(remote::digest(&outputs), "b747ee11539f0f6dd4118a903ae3078c0f828be7770839838abd209c4e7bf62c");
    let mut whole = base.clone();
    whole["git"] = json!({"frozen":{"root":"/w","head":"c".repeat(40),"statusSha256":"d".repeat(64)},"guardExclude":[]});
    assert_eq!(remote::digest(&whole), "75a0d895d5548a9b1efd3e39fbca89118b0ebe5e81483a0f53c6938af8b1bd81");
    whole["outputs"] = json!(["out/report.txt"]);
    assert_eq!(remote::digest(&whole), "e1e454342aa4147a5f9de15f279217d27d9a4cb7ad5cdb14f65e029912897140");
}

/// The environment the lab's stand-ins give the machine `machine` there.
fn account(lab: &Lab, machine: &str) -> String {
    let path = |name: &str| lab.dir.path().join(name).display().to_string();
    format!("HOME={} YUZUNO_JOBS_MACHINE_ID_FILE={} YUZUNO_JOBS_CAPABILITIES_FILE={} GIT_CEILING_DIRECTORIES={}",
        path("home"), path(machine), path("capabilities.json"), lab.dir.path().display())
}

fn over<'a>(program: &'a str) -> remote::Programs<'a> {
    remote::Programs { ssh: program, windows: None, mux: None, mac: remote::MAC_TOOLS }
}

/// A run whose stages run on `machine`, prepared as job_run_submit prepares
/// it (YN-83 S2 PR3): each stage frozen there through `program`, its Git
/// guard leaving out the artifacts its earlier stages declare.
async fn remote_run(lab: &Lab, program: &str, machine: &str, request: &str, stages: Value) -> anyhow::Result<Value> {
    let mut stages = stages;
    for stage in stages.as_array_mut().unwrap() {
        stage["machineId"] = json!(machine);
        stage["resources"] = json!({"cpuMillis":200,"memoryMiB":64,"swapMiB":0});
        stage["env"] = json!({"PATH":"/usr/bin:/bin"});
        stage["cwd"] = json!(lab.work);
        if stage.get("guardGit").is_none() {
            stage["guardGit"] = json!(false);
        }
    }
    let input: runs::RunSubmit = serde_json::from_value(json!({"requestId":request,"taskId":"T-1","name":request,"stages":stages}))?;
    input.validate()?;
    let mut produced: std::collections::HashMap<String, Vec<String>> = Default::default();
    let mut prepared = Vec::new();
    for stage in &input.stages {
        let submit = input.submit(stage);
        let mut exclude: Vec<String> = stage.needs().iter().flat_map(|need| produced[need].clone()).collect();
        exclude.sort();
        exclude.dedup();
        let git = submit.guard_git.then_some((submit.guard_paths.as_slice(), exclude.as_slice()));
        let snapshot = remote::remote_snapshot_with(&lab.ws, &over(program), machine, &submit.cwd, &submit.inputs, git).await?;
        let mut own = exclude.clone();
        own.extend(submit.artifacts.iter().map(|a| format!("{}/{}", submit.cwd.trim_end_matches('/'), a.path)));
        produced.insert(stage.key().to_owned(), own);
        let identity = runs::spec_identity(&submit, &snapshot, stage.needs());
        let reuse = if stage.reuses() {
            Some(runs::check_reuse(&lab.ws, std::path::Path::new("/nonexistent"), &Value::Null, &over(program), stage, &submit,
                &identity, &Default::default()).await?)
        } else {
            None
        };
        prepared.push(runs::Prepared { submit, snapshot, identity, reuse, guard_exclude: exclude, remote_capability: Some(remote::capabilities()) });
    }
    lab.ws.store.create_run(Some("a"), input, prepared, json!({"id":"local-test","name":"test"}), json!({"bootId":"boot"}))
}

/// The latest attempt of a run's stage.
fn stage_job(lab: &Lab, run: &Value, key: &str) -> Value {
    let id: String = lab.ws.store.db.read().unwrap().query_row(
        "SELECT job_id FROM local_job_run_attempts WHERE run_id=?1 AND stage=?2 ORDER BY attempt DESC LIMIT 1",
        rusqlite::params![run["id"].as_str().unwrap(), key], |r| r.get(0)).unwrap();
    lab.ws.store.job(&id).unwrap()
}

/// Ticks the machine and releases waiting stages, as Core's own passes do,
/// until the stage `key` has ended.
async fn until_stage(lab: &Lab, program: &str, run: &Value, key: &str) -> Value {
    for _ in 0..150 {
        lab.ws.store.advance_runs().unwrap();
        tick(lab, program).await;
        let now = stage_job(lab, run, key);
        if now["reserved"] == false && !matches!(now["status"].as_str(), Some("queued" | "waiting")) {
            return now;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("stage {key} did not end: {}", stage_job(lab, run, key));
}

/// Stages of a run on one SSH machine (YN-83 S2 PR3): each is bound at
/// submit (v4) with the stages it needs, the next is released with what its
/// upstream succeeded with, and its supervisor checks those artifacts there
/// again before the command runs. Unchanged, it reads them in place; changed
/// in between, it is rejected in this host's words and never runs.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn stages_on_one_machine_hand_their_artifacts_on_and_a_changed_one_stops_the_next() {
    let lab = lab();
    let stages = json!([
        {"key":"a","argv":["/bin/sh","-c","printf A > a.out"],"artifacts":[{"path":"a.out"}]},
        {"key":"b","needs":["a"],"argv":["/bin/sh","-c","cat a.out > b.out"],"artifacts":[{"path":"b.out"}]}]);
    let run = remote_run(&lab, &lab.ssh, "m1", "chained", stages.clone()).await.unwrap();
    let (a, b) = (stage_job(&lab, &run, "a"), stage_job(&lab, &run, "b"));
    assert_eq!((a["status"].as_str(), b["status"].as_str()), (Some("queued"), Some("waiting")));
    for (job, needs) in [(&a, json!([])), (&b, json!(["a"]))] {
        assert_eq!(job["executor"]["machineId"], "m1", "{job}");
        assert_eq!(job["remote"]["prebound"]["request"], "v4", "{job}");
        let spec = remote::spec(job);
        assert_eq!(spec["needs"], needs);
        assert_eq!(job["remote"]["digest"], json!(remote::digest(&spec)), "bound with its needs");
    }
    let done = until_stage(&lab, &lab.ssh, &run, "b").await;
    assert_eq!((done["status"].as_str(), done["reason"].as_str()), (Some("succeeded"), Some("success")), "{done}");
    assert_eq!(std::fs::read_to_string(lab.work.join("b.out")).unwrap(), "A");
    let upstream = &done["upstream"][0];
    assert_eq!((upstream["stage"].as_str(), upstream["artifacts"][0]["sha256"].as_str()), (Some("a"), Some(sha("A").as_str())), "{done}");
    let kept = read(folder(&lab, &done).join("spec.json"));
    assert_eq!((kept["needs"].clone(), kept["upstream"][0]["stage"].clone()), (json!(["a"]), json!("a")));
    assert_eq!(lab.ws.store.run(run["id"].as_str().unwrap()).unwrap()["status"], "succeeded");
    // a's artifact rewritten after it succeeded, before b starts: b never runs.
    let run = remote_run(&lab, &lab.ssh, "m1", "changed", stages).await.unwrap();
    let a = until_stage(&lab, &lab.ssh, &run, "a").await;
    assert_eq!(a["status"], "succeeded", "{a}");
    std::fs::remove_file(lab.work.join("b.out")).unwrap();
    std::fs::write(lab.work.join("a.out"), "B").unwrap();
    let b = until_stage(&lab, &lab.ssh, &run, "b").await;
    assert_eq!(b["status"], "rejected", "{b}");
    assert_eq!(b["reason"], "Upstream stage a artifact a.out is no longer the one it succeeded with (its content changed); command was not started");
    assert!(!lab.work.join("b.out").exists(), "b never ran");
}

/// A later stage's Git guard leaves out what its earlier stages declare: a
/// tracked file an earlier stage writes as its artifact does not reject the
/// later one, which still checks it by SHA-256; a stage that writes a
/// tracked file it did not declare does, with this host's hint.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_later_stages_git_guard_leaves_out_its_upstream_artifacts_on_the_machine() {
    let lab = lab();
    repo(&lab);
    let stages = json!([
        {"key":"a","guardGit":true,"argv":["/bin/sh","-c","printf written > a.txt"],"artifacts":[{"path":"a.txt"}]},
        {"key":"b","needs":["a"],"guardGit":true,"argv":["/bin/sh","-c","cat a.txt > out.log"]}]);
    let run = remote_run(&lab, &lab.ssh, "m1", "declared", stages).await.unwrap();
    let a_path = lab.work.join("a.txt").to_string_lossy().into_owned();
    assert_eq!(stage_job(&lab, &run, "b")["guardExclude"], json!([a_path]));
    let b = until_stage(&lab, &lab.ssh, &run, "b").await;
    assert_eq!(b["status"], "succeeded", "{b}");
    git(&lab, &["checkout", "--", "a.txt"]);
    // Undeclared, the same write rejects b, naming the file.
    let stages = json!([
        {"key":"a","guardGit":true,"argv":["/bin/sh","-c","printf written > a.txt; printf x > made.txt"],"artifacts":[{"path":"made.txt"}]},
        {"key":"b","needs":["a"],"guardGit":true,"argv":["/bin/sh","-c","touch ran"]}]);
    let run = remote_run(&lab, &lab.ssh, "m1", "undeclared", stages).await.unwrap();
    let b = until_stage(&lab, &lab.ssh, &run, "b").await;
    assert_eq!(b["status"], "rejected", "{b}");
    let root = lab.work.canonicalize().unwrap();
    assert_eq!(b["reason"], format!("Guarded inputs changed while queued ({}); command was not started. If an earlier stage writes a tracked file, declare it as that stage's artifact.",
        root.join("a.txt").display()));
    assert!(!lab.work.join("ran").exists());
}

/// A stage that reuses an earlier attempt names one of the same machine,
/// whose artifacts that machine's helper checks again; one of another
/// machine is refused. A stage retried by its exit code is a new attempt
/// there, bound as the first was.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_stage_reuses_an_attempt_of_its_machine_and_is_retried_there() {
    let lab = lab();
    std::fs::write(lab.work.join("in.txt"), "config\n").unwrap();
    let make = json!({"key":"a","inputs":["in.txt"],"argv":["/bin/sh","-c","cat in.txt > a.out"],"artifacts":[{"path":"a.out"}]});
    let first = remote_run(&lab, &lab.ssh, "m1", "first", json!([make])).await.unwrap();
    let earlier = until_stage(&lab, &lab.ssh, &first, "a").await;
    assert_eq!(earlier["status"], "succeeded", "{earlier}");
    let mut reused = make.clone();
    reused["reuse"] = earlier["id"].clone();
    let again = remote_run(&lab, &lab.ssh, "m1", "reused", json!([reused.clone()])).await.unwrap();
    assert_eq!(again["stages"][0]["reusedFrom"]["jobId"], earlier["id"], "{again}");
    lab.ws.store.add_machine(&RemoteMachine { id: "m2".into(), name: "spare box".into(), target: "spare-box".into(),
        codex: "codex".into(), default_cwd: lab.work.to_string_lossy().into_owned(), limit_mode: Some("limited".into()),
        ..Default::default() }).unwrap();
    let error = remote_run(&lab, &lab.ssh, "m2", "elsewhere", json!([reused.clone()])).await.unwrap_err().to_string();
    assert_eq!(error, format!("Stage a: job {} ran on a different machine", earlier["id"].as_str().unwrap()));
    // Changed there since: not the verified artifact any more.
    std::fs::write(lab.work.join("a.out"), "other\n").unwrap();
    let error = remote_run(&lab, &lab.ssh, "m1", "stale", json!([reused])).await.unwrap_err().to_string();
    assert!(error.starts_with("Stage a: artifact a.out of job"), "{error}");
    // Retried by its exit code on the machine: attempt 2 is pinned and sent afresh.
    let flaky = json!([{"key":"f","argv":["/bin/sh","-c","test -e once || { touch once; exit 75; }"],"retry":{"attempts":2,"exitCodes":[75]}}]);
    let run = remote_run(&lab, &lab.ssh, "m1", "flaky", flaky).await.unwrap();
    let first_try = stage_job(&lab, &run, "f");
    let retried = until_stage(&lab, &lab.ssh, &run, "f").await;
    let done = if retried["run"]["attempt"] == 2 { retried } else { until_stage(&lab, &lab.ssh, &run, "f").await };
    assert_eq!((done["run"]["attempt"].as_i64(), done["status"].as_str()), (Some(2), Some("succeeded")), "{done}");
    assert_eq!(done["remote"]["digest"], first_try["remote"]["digest"], "the same request as bound at submit");
    assert_ne!(done["attempt"], first_try["attempt"]);
    assert_eq!(lab.ws.store.run(run["id"].as_str().unwrap()).unwrap()["status"], "succeeded");
}

/// A download as the job panel's link gets it: status, Content-Length and
/// Content-Disposition, and the body, or why it was cut off.
async fn download(lab: &Lab, program: &str, job: &Value, artifact: bool, index: usize)
    -> (u16, Option<String>, Option<String>, std::result::Result<Vec<u8>, String>) {
    let response = super::download_response(remote::fetch(&lab.ws, job, artifact, index, &over(program)).await);
    let header = |name: &str| response.headers().get(name).map(|v| v.to_str().unwrap().to_owned());
    let (status, length, disposition) = (response.status().as_u16(), header("content-length"), header("content-disposition"));
    let body = axum::body::to_bytes(response.into_body(), usize::MAX).await.map(|b| b.to_vec()).map_err(|e| e.to_string());
    (status, length, disposition, body)
}

/// The error a refused download answers with.
fn said(body: &std::result::Result<Vec<u8>, String>) -> String {
    serde_json::from_slice::<Value>(body.as_ref().unwrap()).unwrap()["error"].as_str().unwrap().to_owned()
}

/// A job on m1 that left two artifacts and one of its two outputs there.
async fn with_files(lab: &Lab) -> Value {
    let job = create(lab, input(lab, "files", "printf 'artifact bytes' > a.bin; printf '{\"n\":1}' > m.json; printf output > o.txt",
        json!({"artifacts":[{"path":"a.bin"},{"path":"m.json","format":"json"}],"outputs":["o.txt","none.txt"]})));
    assert_eq!(job["remote"]["prebound"]["request"], "v4", "outputs are bound at submit: {job}");
    let ended = until(lab, &lab.ssh, &job, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(ended["status"], "succeeded", "{ended}");
    ended
}

/// Artifacts and outputs of a remote job download from its machine as they
/// are there, streamed by its helper from the path the attempt's own records
/// name (YN-83 S2). A file that is gone answers 404, one that is no longer
/// the file checked, resolves outside cwd, or is another attempt's record is
/// refused before any byte (409), and one rewritten with the same size after
/// its check is cut off before its last byte.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn remote_artifacts_and_outputs_download_from_the_machine_and_only_as_checked() {
    let lab = lab();
    let job = with_files(&lab).await;
    let (status, length, disposition, body) = download(&lab, &lab.ssh, &job, true, 0).await;
    assert_eq!((status, length.as_deref(), disposition.as_deref()), (200, Some("14"), Some("attachment")));
    assert_eq!(body.unwrap(), b"artifact bytes");
    assert_eq!(download(&lab, &lab.ssh, &job, true, 1).await.3.unwrap(), b"{\"n\":1}");
    let (status, length, _, body) = download(&lab, &lab.ssh, &job, false, 0).await;
    assert_eq!((status, length.as_deref(), body.unwrap()), (200, Some("6"), b"output".to_vec()));
    // No such file of this attempt.
    let (status, _, _, body) = download(&lab, &lab.ssh, &job, false, 1).await;
    assert_eq!((status, said(&body)), (404, "none.txt is not there".to_owned()));
    assert_eq!(download(&lab, &lab.ssh, &job, true, 2).await.0, 404);
    assert_eq!(download(&lab, &lab.ssh, &job, false, 2).await.0, 404);
    // Rewritten with the same size after its check: every byte but the
    // last comes, and then the response is cut off.
    std::fs::write(lab.work.join("a.bin"), "ARTIFACT BYTES").unwrap();
    let (status, length, _, body) = download(&lab, &lab.ssh, &job, true, 0).await;
    assert_eq!((status, length.as_deref()), (200, Some("14")));
    assert!(body.is_err(), "a changed file is never served whole: {body:?}");
    // Another size: refused before any byte.
    std::fs::write(lab.work.join("a.bin"), "longer artifact bytes").unwrap();
    let (status, _, _, body) = download(&lab, &lab.ssh, &job, true, 0).await;
    assert_eq!(status, 409);
    assert!(said(&body).starts_with("a.bin is no longer the file this attempt produced"), "{}", said(&body));
    // An output that now leads outside cwd is refused, however it got there.
    std::fs::write(lab.dir.path().join("secret.txt"), "not the job's").unwrap();
    std::fs::remove_file(lab.work.join("o.txt")).unwrap();
    std::os::unix::fs::symlink(lab.dir.path().join("secret.txt"), lab.work.join("o.txt")).unwrap();
    let (status, _, _, body) = download(&lab, &lab.ssh, &job, false, 0).await;
    assert_eq!((status, said(&body)), (409, "o.txt resolves outside the working directory".to_owned()));
    // The path comes from this attempt's own record there, which must be its own.
    let record = folder(&lab, &job).join("artifacts.json");
    let mut forged = read(record.clone());
    forged["attempt"] = json!(uuid::Uuid::new_v4().to_string());
    std::fs::write(&record, forged.to_string()).unwrap();
    let (status, _, _, body) = download(&lab, &lab.ssh, &job, true, 1).await;
    assert_eq!((status, said(&body)), (409, "This attempt has no verified artifact at that position".to_owned()));
    // An artifact that failed its check is not served.
    let failed = create(&lab, input(&lab, "failed", "printf x > made.txt", json!({"artifacts":[{"path":"made.txt"},{"path":"never.txt"}]})));
    let failed = until(&lab, &lab.ssh, &failed, |j| j["reserved"] == false && j["status"] != "queued").await;
    let (status, _, _, body) = download(&lab, &lab.ssh, &failed, true, 1).await;
    assert_eq!((status, said(&body)), (409, "never.txt did not pass its check (missing), so it is not served".to_owned()));
    assert_eq!(download(&lab, &lab.ssh, &failed, true, 0).await.3.unwrap(), b"x");
    // On Windows nothing is served; a queued job has nothing yet.
    let queued = submit(&lab, "queued", "true");
    assert_eq!(download(&lab, &lab.ssh, &queued, false, 0).await.0, 404);
    let error = super::remote_download(&lab.ws, &json!({"executor":{"kind":"windows"}}), true, 0).await.err().unwrap();
    use axum::response::IntoResponse;
    let body = axum::body::to_bytes(error.into_response().into_body(), usize::MAX).await.unwrap();
    assert!(String::from_utf8_lossy(&body).contains("This file is on Windows on this PC"), "{}", String::from_utf8_lossy(&body));
}

/// What the account's login scripts print before the helper is skipped, a
/// line with another call's mark never passes for its answer, and more than
/// 256 KiB before its first line is no answer.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_download_skips_what_login_scripts_print_and_takes_no_forged_line() {
    let lab = lab();
    let job = with_files(&lab).await;
    let (status, _, _, body) = download(&lab, &lab.banner, &job, true, 0).await;
    assert_eq!((status, body.unwrap()), (200, b"artifact bytes".to_vec()));
    let (status, _, _, body) = download(&lab, &lab.forged, &job, true, 0).await;
    assert_eq!(status, 409, "{body:?}");
    let noisy = script(lab.dir.path().join("ssh-noisy"),
        format!("#!/bin/sh\n{ARGS}head -c 300000 /dev/zero | tr '\\0' x\necho\n{} exec /bin/sh -c \"$1\"\n", account(&lab, "machine-a")));
    let (status, _, _, body) = download(&lab, &noisy, &job, true, 0).await;
    assert_eq!(status, 409);
    assert!(said(&body).ends_with("more than 256 KiB came before its first line"), "{}", said(&body));
}

/// A download that stops sending is cut off once no byte came for the
/// limit, and its process is ended. Meanwhile another download from that
/// machine waits for it and then answers 503, while one from another
/// machine goes on.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_stalled_download_is_cut_off_and_a_machine_serves_one_at_a_time() {
    let lab = lab();
    let job = with_files(&lab).await;
    lab.ws.store.add_machine(&RemoteMachine { id: "m2".into(), name: "spare box".into(), target: "spare-box".into(),
        codex: "codex".into(), default_cwd: lab.work.to_string_lossy().into_owned(), limit_mode: Some("limited".into()),
        ..Default::default() }).unwrap();
    let elsewhere = create_as(&lab, "a", input(&lab, "elsewhere", "printf there > e.txt", json!({"machineId":"m2","outputs":["e.txt"]}))).unwrap();
    let elsewhere = until(&lab, &lab.ssh, &elsewhere, |j| j["reserved"] == false && j["status"] != "queued").await;
    // Sends its first line and three of ten bytes, then nothing.
    let pid = lab.dir.path().join("stalled.pid");
    let source = lab.dir.path().join("stalled.py");
    std::fs::write(&source, format!(r#"
import json, os, sys, time
request = json.load(sys.stdin)
open({pid:?}, "w").write(str(os.getpid()))
out = sys.stdout.buffer
out.write(("YUZUNO-JOBS-REPLY %s " % request["replyNonce"] + json.dumps({{"status": "fetch", "bytes": 10, "sha256": None,
    "hostId": {host:?}}}) + "\n").encode())
out.write(b"abc")
out.flush()
time.sleep(60)
"#, pid = pid.display().to_string(), host = host_a())).unwrap();
    let stalled = script(lab.dir.path().join("ssh-stalled"), format!("#!/bin/sh\nexec /usr/bin/python3 {}\n", source.display()));
    let first = remote::fetch(&lab.ws, &job, false, 0, &over(&stalled)).await.unwrap();
    assert_eq!(first.bytes, 10);
    let waited = std::time::Instant::now();
    let (status, _, _, body) = download(&lab, &lab.ssh, &job, true, 0).await;
    assert_eq!(status, 503);
    assert!(said(&body).starts_with("Another download from lab box is still running"), "{}", said(&body));
    assert!(waited.elapsed() >= remote::FETCH_WAIT, "it waited its turn first");
    assert_eq!(download(&lab, &lab.ssh, &elsewhere, false, 0).await.3.unwrap(), b"there", "another machine's goes on");
    let started = std::time::Instant::now();
    let body = axum::body::to_bytes(first.body, usize::MAX).await;
    assert!(body.is_err(), "cut off, never served whole");
    assert!(started.elapsed() >= remote::FETCH_WAIT && started.elapsed() < remote::FETCH_WAIT * 4, "{:?}", started.elapsed());
    let pid: i32 = std::fs::read_to_string(&pid).unwrap().trim().parse().unwrap();
    assert!(!crate::test_platform::running(pid as i64), "its process was ended");
    // Its turn freed, the machine serves the next.
    assert_eq!(download(&lab, &lab.ssh, &job, true, 0).await.3.unwrap(), b"artifact bytes");
}

/// A 64 MiB artifact over a real sshd on 127.0.0.1 (ssh_mux_tests' Sshd,
/// with its own keys and configuration): the download is the file, by
/// SHA-256, and the one recorded (YN-83 S2 §5 PR2 8). The account is this
/// one, with its attempts in a data root of the test's own. Opt-in: a
/// managed Job runs it.
#[cfg(target_os = "linux")]
#[ignore = "a managed Job's: a real sshd and a 64 MiB file"]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_64_mib_artifact_downloads_over_a_real_sshd_as_the_file_it_is() {
    let sshd = super::ssh_mux_tests::Sshd::start();
    let lab = lab();
    let root = lab.dir.path().join("real-root");
    lab.ws.store.add_machine(&RemoteMachine { id: "real".into(), name: "real sshd".into(), target: "box-b".into(),
        codex: "codex".into(), default_cwd: lab.work.to_string_lossy().into_owned(), limit_mode: Some("limited".into()),
        data_root: Some(root.to_string_lossy().into_owned()), ..Default::default() }).unwrap();
    let big = create_as(&lab, "a", input(&lab, "big", "head -c 67108864 /dev/urandom > big.bin",
        json!({"machineId":"real","artifacts":[{"path":"big.bin"}]}))).unwrap();
    let ended = until(&lab, &sshd.wrapper, &big, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(ended["status"], "succeeded", "{ended}");
    let started = std::time::Instant::now();
    let (status, length, _, body) = download(&lab, &sshd.wrapper, &ended, true, 0).await;
    let body = body.unwrap();
    assert_eq!((status, length.as_deref(), body.len()), (200, Some("67108864"), 64 << 20));
    let digest = |bytes: &[u8]| format!("{:x}", <sha2::Sha256 as sha2::Digest>::digest(bytes));
    assert_eq!(digest(&body), digest(&std::fs::read(lab.work.join("big.bin")).unwrap()));
    assert_eq!(ended["result"]["artifacts"][0]["sha256"], json!(digest(&body)));
    println!("YN-187 PR2: 64 MiB over a real sshd in {:?}, SHA-256 {}", started.elapsed(), digest(&body));
}

/// A GPU reading of m1 as its remote session brings it (remote.rs
/// gpu_sample's shape), `age` seconds old: one 23 GB card.
const GPU_A: &str = "GPU-0a0a0a0a-1111-2222-3333-444444444444";
fn gpu_reading(lab: &Lab, free_mib: u64, age: i64) {
    let observed = (chrono::Utc::now() - chrono::TimeDelta::seconds(age)).to_rfc3339();
    lab.ws.store.record_remote_gpu_sample("m1", json!({"observedAt": observed, "why": null, "source": "remote session",
        "devices": [{"index": 0, "uuid": GPU_A, "name": "NVIDIA L4", "memoryTotalMiB": 23034, "memoryFreeMiB": free_mib,
            "memoryUsedMiB": 23034 - free_mib, "utilizationPercent": 0}]})).unwrap();
}

/// v4 binds a GPU request and, once reserved, its devices (YN-83 S2 PR6);
/// every earlier v4 shape keeps its digest. The same vectors as helper_test.py.
#[test]
fn the_digest_v4_binds_a_gpu_request_and_its_devices() {
    let base = json!({"argv":["true"],"cwd":"/w","env":{},"timeoutSeconds":5});
    let mut gpu = base.clone();
    gpu["gpu"] = json!({"count":1,"memoryMiB":4096,"mode":"exclusive","devices":[],"reserved":null});
    assert_eq!(remote::digest(&gpu), "a2921e796f0605909717e2de6b5d807acf273d1f23e41ec7c4e114e6749f2606");
    gpu["gpu"]["reserved"] = json!(["GPU-11111111-2222-3333-4444-555555555555"]);
    assert_eq!(remote::digest(&gpu), "7e8303630f048580e0974ccb216b499125a2fa3de37253f7a58f56bd3c4ac632");
    let mut named = base.clone();
    named["gpu"] = json!({"count":2,"memoryMiB":4096,"mode":"shared","devices":["GPU-a","GPU-b"],"reserved":["GPU-a","GPU-b"]});
    assert_eq!(remote::digest(&named), "afb6a0a826f758024cf07407445ee3a043740f9339eb4a93a71f52bfad010175");
    let mut whole = base.clone();
    whole["git"] = json!({"frozen":{"root":"/w","head":"c".repeat(40),"statusSha256":"d".repeat(64)},"guardExclude":[]});
    assert_eq!(remote::digest(&whole), "75a0d895d5548a9b1efd3e39fbca89118b0ebe5e81483a0f53c6938af8b1bd81");
    whole["outputs"] = json!(["out/report.txt"]);
    assert_eq!(remote::digest(&whole), "e1e454342aa4147a5f9de15f279217d27d9a4cb7ad5cdb14f65e029912897140");
    assert_eq!(remote::digest(&base), "9fd6c28e5279171ad00e05426404968e28d63227503f7d147a3a41a5c78ad84b");
}

/// A GPU Job on an SSH machine (YN-83 S2 PR6) is admitted on a reading of
/// that machine's GPUs at most 60 s old, fitted as this host's are: it gets
/// the device reserved, by UUID, in its digest and in its command's
/// CUDA_VISIBLE_DEVICES and YUZUNO_JOB_GPUS. Without a current reading, or
/// while the card is held, it waits with why; one that can never fit is
/// refused at submit.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_gpu_job_on_a_machine_starts_on_a_current_reading_there_with_its_devices() {
    let lab = lab();
    let gpu_job = |id: &str, command: &str, memory: u64| {
        create(&lab, input(&lab, id, command, json!({"gpu":{"memoryMiB":memory}})))
    };
    // No reading yet: it waits, and says from where.
    let first = gpu_job("first", "printf '%s|%s' \"$CUDA_VISIBLE_DEVICES\" \"$YUZUNO_JOB_GPUS\" > gpus.txt; sleep 3", 4096);
    assert_eq!(first["remote"]["prebound"]["request"], "v4", "bound at submit with its request: {first}");
    tick(&lab, &lab.ssh).await;
    let waiting = job(&lab, &first);
    assert_eq!(waiting["status"], "queued", "{waiting}");
    assert_eq!(waiting["reason"], "Waiting for a current GPU sample from lab box: no GPU sample has been taken yet. GPU Jobs start there only on a reading at most 60 s old");
    // A reading older than 60 s is not used.
    gpu_reading(&lab, 20000, 120);
    tick(&lab, &lab.ssh).await;
    assert!(job(&lab, &first)["reason"].as_str().unwrap().contains("the last GPU sample is older than 60 s"), "{}", job(&lab, &first));
    // A session that finds no tool says so.
    lab.ws.store.record_remote_gpu_sample("m1", json!({"observedAt": chrono::Utc::now().to_rfc3339(), "devices": null, "why": "no_tool"})).unwrap();
    tick(&lab, &lab.ssh).await;
    assert!(job(&lab, &first)["reason"].as_str().unwrap().contains("its session there finds no NVIDIA GPU tool"), "{}", job(&lab, &first));
    // A current reading: admitted with that device.
    gpu_reading(&lab, 20000, 0);
    let running = until(&lab, &lab.ssh, &first, |j| j["status"] == "running").await;
    assert_eq!(running["gpuReservation"][0]["uuid"], GPU_A, "{running}");
    let spec = remote::spec(&running);
    assert_eq!(spec["gpu"]["reserved"], json!([GPU_A]));
    assert_eq!(running["remote"]["digest"], json!(remote::digest(&spec)), "bound with its devices before the start");
    // The card is held by it (exclusive): the next GPU Job there waits.
    let second = gpu_job("second", "true", 4096);
    tick(&lab, &lab.ssh).await;
    let held = job(&lab, &second);
    assert!(held["reason"].as_str().unwrap().contains("is in use by managed job"), "{held}");
    assert!(held["reason"].as_str().unwrap().ends_with("(GPUs of lab box)"), "{held}");
    let done = until(&lab, &lab.ssh, &first, |j| j["reserved"] == false && j["status"] != "running").await;
    assert_eq!(done["status"], "succeeded", "{done}");
    assert_eq!(std::fs::read_to_string(lab.work.join("gpus.txt")).unwrap(), format!("{GPU_A}|{GPU_A}"));
    // More than the card can ever give one job is refused at submit.
    let too_big = input(&lab, "too-big", "true", json!({"gpu":{"memoryMiB":30000}}));
    let machine = lab.ws.store.machine("m1").unwrap();
    let error = lab.ws.store.create_job(Some("a"), too_big, json!({"cwd":lab.work,"remote":true}), remote::machine_snapshot(&machine),
        remote::capabilities()).unwrap_err().to_string();
    assert!(error.starts_with("This job can never fit: it needs 30000 MiB on 1 GPU(s)"), "{error}");
    // This host's GPU view is not another machine's.
    assert!(lab.ws.store.gpu_devices().unwrap()["devices"].as_array().unwrap().iter()
        .all(|d| d["machineId"] == "m1" && d["machineName"] == "lab box"), "remote devices are named with their machine");
}

/// No GPU Job for a machine whose cards this Core would admit twice or that
/// has none (YN-83 S2 PR6): Windows, This Mac and a macOS machine are
/// refused, as is one machine-live names the same as this host or as
/// another record; a machine that turns out to be this Core's own host
/// (its machine-id) is never started there.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_gpu_job_is_refused_where_its_cards_would_be_admitted_twice_or_are_none() {
    let lab = lab();
    for (extra, refusal) in [
        (json!({"machineId":"windows","cwd":"C:\\work","gpu":{"memoryMiB":1000}}), "GPU admission is not available on Windows on this PC"),
        (json!({"machineId":"mac","gpu":{"memoryMiB":1000}}), "GPU admission is not available on This Mac"),
    ] {
        let error = input(&lab, "refused", "true", extra).validate().unwrap_err().to_string();
        assert!(error.starts_with(refusal), "{error}");
    }
    // A machine last seen as a Mac.
    let earlier = submit(&lab, "earlier", "true");
    lab.ws.store.db.write().unwrap().execute(
        "UPDATE local_jobs SET data=json_set(data,'$.remote.platform','Darwin') WHERE id=?1", [earlier["id"].as_str().unwrap()]).unwrap();
    let error = super::gpu_machine_refusal(&lab.ws, "m1").await.unwrap_err().to_string();
    assert_eq!(error, "GPU admission is not available on lab box: it runs macOS, which has no NVIDIA GPU; omit gpu");
    // machine-live's sameAs, while that session is online.
    assert_eq!(super::same_machine_refusal("lab box", Some("local"), None).unwrap(),
        "lab box is this Core's own host (machine-live: sameAs local), whose GPUs this Core admits itself: submit the GPU Job without machineId");
    assert_eq!(super::same_machine_refusal("lab box", Some("m2"), Some("spare box")).unwrap(),
        "lab box is the same machine as spare box (machine-live: sameAs m2): submit the GPU Job with machineId m2");
    assert!(super::same_machine_refusal("lab box", None, None).is_none());
    // The machine behind the name is this host (its own machine-id): not started.
    let Ok(machine_id) = std::fs::read_to_string("/etc/machine-id") else { return };
    if crate::remote_service::local_host_id(&lab.ws).is_none() {
        return;
    }
    let here = self::lab();
    std::fs::write(here.dir.path().join("machine-local"), machine_id).unwrap();
    let ssh = script(here.dir.path().join("ssh-here"), format!("#!/bin/sh\n{ARGS}{} exec /bin/sh -c \"$1\"\n",
        account(&here, "machine-local")));
    let gpu = create(&here, input(&here, "here", "touch ran", json!({"gpu":{"memoryMiB":1000}})));
    here.ws.store.record_remote_gpu_sample("m1", json!({"observedAt": chrono::Utc::now().to_rfc3339(), "why": null,
        "devices": [{"index": 0, "uuid": GPU_A, "name": "NVIDIA L4", "memoryTotalMiB": 23034, "memoryFreeMiB": 20000}]})).unwrap();
    let ended = until(&here, &ssh, &gpu, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(ended["status"], "rejected", "{ended}");
    assert!(ended["reason"].as_str().unwrap().contains("it is this Core's own host"), "{ended}");
    assert!(!here.work.join("ran").exists());
}


/// v5 binds a checkpoint and the checkpoint a resumed attempt continues
/// from (YN-280); every earlier shape keeps its digest. The same vectors as
/// helper_test.py.
#[test]
fn the_digest_v5_binds_a_checkpoint_and_the_one_it_resumes_from() {
    let base = json!({"argv":["true"],"cwd":"/w","env":{},"timeoutSeconds":60});
    assert_eq!(remote::digest(&base), "58ef9e68061c38c94195aed4c9bbc35d279242c5d5232805bf9c5a70bc1a3425");
    let mut saved = base.clone();
    saved["checkpoint"] = json!({"signal":"SIGTERM","graceSeconds":30,"stoppedExitCode":75});
    assert_eq!(remote::digest(&saved), "57611ce9ad84ab33438d883b5c8e4bd28f4bc53d46f84c0da42d0ac891445a5b");
    let from = json!({"jobId":"11111111-2222-3333-4444-555555555555","attempt":"66666666-7777-8888-9999-000000000000",
        "dir":"/w/.yuzuno-checkpoints/66666666-7777-8888-9999-000000000000","manifestSha256":"a".repeat(64),
        "files":[{"path":"state.bin","sha256":"b".repeat(64)}]});
    let mut resumed = saved.clone();
    resumed["checkpointFrom"] = from.clone();
    assert_eq!(remote::digest(&resumed), "16f439c22d9c7a6b443d5501730d9fe0207a8ad9996b1541aa797b484be74fe4");
    let mut only_from = base.clone();
    only_from["checkpointFrom"] = from;
    assert_eq!(remote::digest(&only_from), "a35b25bf445e8a90b9803d765bbd3e03c8fcd6654148b85ad2dbe23a4e0f88a0");
    let mut gpu = saved.clone();
    gpu["gpu"] = json!({"count":1,"memoryMiB":4096,"mode":"exclusive","devices":[],"reserved":null});
    assert_eq!(remote::digest(&gpu), "f783d82617f34c7634e5d95efa227b218199dfa1ab68b217742ac44b8b90d33f");
}

/// A command that saves on SIGTERM: the files, then manifest.json last with
/// this attempt and the stop request's nonce, then exit 75. A resumed attempt
/// copies the manifest it continues from and ends.
const SAVER: &str = concat!(
    "if [ -n \"$YUZUNO_RESUME_FROM\" ]; then cp \"$YUZUNO_RESUME_FROM\" resumed.json; ",
    "cp \"$(dirname \"$YUZUNO_RESUME_FROM\")/state.bin\" resumed.bin; exit 0; fi; ",
    "trap 'printf saved-state > \"$YUZUNO_CHECKPOINT_DIR/state.bin\"; ",
    "nonce=$(sed \"s/.*\\\"nonce\\\": *\\\"\\([0-9a-f]*\\)\\\".*/\\1/\" \"$YUZUNO_CHECKPOINT_REQUEST\"); ",
    "printf \"{\\\"attempt\\\": \\\"%s\\\", \\\"nonce\\\": \\\"%s\\\", \\\"files\\\": [{\\\"path\\\": \\\"state.bin\\\"}]}\" ",
    "\"$YUZUNO_JOB_ATTEMPT\" \"$nonce\" > \"$YUZUNO_CHECKPOINT_DIR/manifest.json\"; exit 75' TERM; ",
    "touch saving-ready; while :; do sleep 0.1; done");

/// Stop at a checkpoint on an SSH machine (YN-280), through the helper there:
/// the stop reaches the attempt's supervisor, which sends SIGTERM to the
/// command; the files the command left are checked there and the job ends
/// resumable. The resume is a new Job of the same submission on the same
/// machine, bound (v5) with the verified checkpoint, which its supervisor
/// checks again before the command runs; a file changed since is refused,
/// and the command never runs.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_checkpoint_on_a_machine_is_saved_there_and_resumed_there_once() {
    let lab = lab();
    let checkpoint = json!({"checkpoint":{"graceSeconds":20,"stoppedExitCode":75}});
    let first = create(&lab, input(&lab, "saver", SAVER, checkpoint.clone()));
    assert_eq!(first["remote"]["prebound"]["request"], "v5", "bound at submit with its checkpoint: {first}");
    let running = until(&lab, &lab.ssh, &first, |j| j["status"] == "running").await;
    for _ in 0..50 {
        if lab.work.join("saving-ready").exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let id = first["id"].as_str().unwrap();
    // The machine is not reached: not delivered, and nothing was saved there.
    let (asked, act) = lab.ws.store.request_checkpoint_stop(id).unwrap();
    assert!(act);
    let lost = remote::checkpoint_stop_with(&lab.ws, &asked, &over(&lab.down)).await;
    assert_eq!(lost["delivered"], false, "{lost}");
    assert!(lost["request"].is_null(), "{lost}");
    let failed = lab.ws.store.record_checkpoint_stop(id, &running["attempt"], &lost).unwrap();
    assert_eq!(failed["checkpointStop"]["state"], "failed", "{failed}");
    // Asked again, it reaches the supervisor, which sends the signal.
    let (asked, act) = lab.ws.store.request_checkpoint_stop(id).unwrap();
    assert!(act);
    let answer = remote::checkpoint_stop_with(&lab.ws, &asked, &over(&lab.ssh)).await;
    assert_eq!((answer["delivered"].as_bool(), answer["forward"]["signal"].as_str()), (Some(true), Some("SIGTERM")), "{answer}");
    let signalled = lab.ws.store.record_checkpoint_stop(id, &running["attempt"], &answer).unwrap();
    assert_eq!(signalled["checkpointStop"]["state"], "signalled", "{signalled}");
    let mail = lab.ws.store.collaboration_call(Some("a"), "peer_read", json!({})).unwrap()["messages"].clone();
    assert!(mail.as_array().unwrap().iter().any(|m| m["body"].as_str().unwrap_or_default()
        .starts_with(&format!("Job saver ({id}) on lab box is being stopped at a checkpoint by the user"))), "{mail}");
    // A repeated stop does nothing more.
    assert!(!lab.ws.store.request_checkpoint_stop(id).unwrap().1);
    let stopped = until(&lab, &lab.ssh, &first, |j| j["reserved"] == false).await;
    assert_eq!((stopped["status"].as_str(), stopped["checkpointStop"]["state"].as_str()), (Some("cancelled"), Some("checkpointed")), "{stopped}");
    let checked = &stopped["result"]["checkpoint"];
    assert_eq!((checked["ok"].as_bool(), checked["files"][0]["path"].as_str()), (Some(true), Some("state.bin")), "{checked}");
    assert_eq!(checked["dir"], json!(format!("{}/.yuzuno-checkpoints/{}", lab.work.display(), running["attempt"].as_str().unwrap())));
    assert_eq!(stopped["result"]["checkpointOn"]["machineId"], "m1");
    assert_eq!(stopped["reason"], "Stopped at the user's request at a verified checkpoint; only the user resumes it");
    // The resume: the same submission, on the same machine, with the checkpoint.
    let from = checkpoint::resumable(&stopped).unwrap();
    let mut again = checkpoint::submission(&stopped).unwrap();
    assert_eq!(again.machine_id.as_deref(), Some("m1"));
    again.checkpoint_from = Some(from.clone());
    let next = create(&lab, again.clone());
    assert_eq!(next["remote"]["prebound"]["request"], "v5", "{next}");
    assert_eq!(remote::spec(&next)["checkpointFrom"]["manifestSha256"], from["manifestSha256"]);
    let linked = lab.ws.store.link_resumed(id, next["id"].as_str().unwrap()).unwrap();
    assert_eq!(linked["id"], next["id"]);
    // A repeated resume finds the same Job (its request id is the stopped job's).
    assert_eq!(lab.ws.store.previous_job(Some("a"), &again).unwrap().unwrap()["id"], next["id"]);
    let done = until(&lab, &lab.ssh, &next, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(done["status"], "succeeded", "{done}");
    assert_eq!(std::fs::read_to_string(lab.work.join("resumed.bin")).unwrap(), "saved-state");
    let manifest: Value = serde_json::from_str(&std::fs::read_to_string(lab.work.join("resumed.json")).unwrap()).unwrap();
    assert_eq!(manifest["attempt"], running["attempt"]);
    // A file changed since it was verified: the resumed attempt never runs.
    std::fs::write(PathBuf::from(from["dir"].as_str().unwrap()).join("state.bin"), "tampered").unwrap();
    std::fs::remove_file(lab.work.join("resumed.bin")).unwrap();
    let mut changed = checkpoint::submission(&stopped).unwrap();
    changed.request_id = "tampered".into();
    changed.checkpoint_from = Some(from);
    let refused = create(&lab, changed);
    let ended = until(&lab, &lab.ssh, &refused, |j| j["reserved"] == false && j["status"] != "queued").await;
    assert_eq!(ended["status"], "rejected", "{ended}");
    assert!(ended["reason"].as_str().unwrap().contains("a checkpoint file it resumes from has changed since it was verified"), "{ended}");
    assert!(!lab.work.join("resumed.bin").exists(), "the command never ran");
}

/// A GPU stage on an SSH machine (YN-280): each attempt waits for a current
/// reading of that machine's GPUs and is fitted there as a GPU Job is, with
/// its device in its request and its command's CUDA_VISIBLE_DEVICES. A GPU
/// Job holding the card keeps the stage waiting, with why; the stage after it
/// starts only once it succeeded.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_gpu_stage_on_a_machine_is_admitted_on_a_current_reading_there() {
    let lab = lab();
    let holder = create(&lab, input(&lab, "holder", "sleep 2", json!({"gpu":{"memoryMiB":4096}})));
    let run = remote_run(&lab, &lab.ssh, "m1", "gpu-run", json!([
        {"key":"train","argv":["/bin/sh","-c","printf %s \"$CUDA_VISIBLE_DEVICES\" > stage-gpus.txt"],"gpu":{"memoryMiB":4096},
         "artifacts":[{"path":"stage-gpus.txt"}]},
        {"key":"eval","needs":["train"],"argv":["/bin/sh","-c","cat stage-gpus.txt > eval.txt"]},
    ])).await.unwrap();
    lab.ws.store.advance_runs().unwrap();
    tick(&lab, &lab.ssh).await;
    let waiting = stage_job(&lab, &run, "train");
    assert_eq!(waiting["status"], "queued", "{waiting}");
    assert!(waiting["reason"].as_str().unwrap().starts_with("Waiting for a current GPU sample from lab box"), "{waiting}");
    gpu_reading(&lab, 20000, 0);
    until(&lab, &lab.ssh, &holder, |j| j["status"] == "running").await;
    lab.ws.store.advance_runs().unwrap();
    tick(&lab, &lab.ssh).await;
    let held = stage_job(&lab, &run, "train");
    assert!(held["reason"].as_str().unwrap().contains("is in use by managed job"), "{held}");
    let train = until_stage(&lab, &lab.ssh, &run, "train").await;
    assert_eq!(train["status"], "succeeded", "{train}");
    assert_eq!(train["gpuReservation"][0]["uuid"], GPU_A, "{train}");
    assert_eq!(std::fs::read_to_string(lab.work.join("stage-gpus.txt")).unwrap(), GPU_A);
    let eval = until_stage(&lab, &lab.ssh, &run, "eval").await;
    assert_eq!(eval["status"], "succeeded", "{eval}");
    assert_eq!(std::fs::read_to_string(lab.work.join("eval.txt")).unwrap(), GPU_A);
}

// ---- YN-280: acceptance over a real sshd on 127.0.0.1 -------------------
//
// The machine is this account behind a real sshd (ssh_mux_tests' Sshd, with
// its own keys and configuration), reached as `box-a` so that the network
// can be cut and restored. It is made another machine by what sshd sets for
// its sessions: a synthetic machine-id, a capabilities file (no systemd user
// manager: the limited mode records limits only) and a stand-in nvidia-smi
// for its machine session (one synthetic card). Its data root is in the
// lab's home, so that the lab's Drop ends what a failed test leaves. No GPU
// of this host is read or used: the card is the stand-in's.

/// The stand-in's card, as link_tests' stand-in tool reports it.
const LOOPBACK_GPU: &str = "GPU-0f8fad5b-d9cb-469f-a165-70867728950e";
const LOOPBACK_TOOL: &str = "#!/usr/bin/python3 -I\nimport sys, time\nwhile True:\n    sys.stdout.write('1, 0, GPU-0f8fad5b-d9cb-469f-a165-70867728950e, Stub GPU, 24576, 20000, 4576, 7\\n')\n    sys.stdout.flush()\n    time.sleep(0.2)\n";

/// The machine `real` behind a real sshd, its sessions started as Core's
/// own are (machine_live) with a backoff of at most 4 s (60 s in
/// production) so that a restored network is found within the test.
#[cfg(target_os = "linux")]
fn loopback(lab: &Lab) -> (super::ssh_mux_tests::Sshd, PathBuf) {
    let dir = lab.dir.path();
    let tool = script(dir.join("nvidia-smi-stand-in"), LOOPBACK_TOOL.into());
    std::fs::write(dir.join("machine-r"), "5ca1ab1e5ca1ab1e5ca1ab1e5ca1ab1e\n").unwrap();
    let sshd = super::ssh_mux_tests::Sshd::start_with(&format!(
        "SetEnv YUZUNO_NVIDIA_SMI={tool} YUZUNO_JOBS_MACHINE_ID_FILE={} YUZUNO_JOBS_CAPABILITIES_FILE={} GIT_CEILING_DIRECTORIES={}\n",
        dir.join("machine-r").display(), dir.join("capabilities.json").display(), dir.display()));
    let seen = std::process::Command::new(&sshd.wrapper).args(["box-a", "printenv", "YUZUNO_JOBS_MACHINE_ID_FILE"]).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&seen.stdout).trim(), dir.join("machine-r").to_string_lossy(),
        "sshd did not pass the synthetic identity; nothing was started");
    let root = dir.join("home").join("real-root");
    lab.ws.store.add_machine(&RemoteMachine { id: "real".into(), name: "real sshd".into(), target: "box-a".into(),
        codex: "codex".into(), default_cwd: lab.work.to_string_lossy().into_owned(), limit_mode: Some("limited".into()),
        data_root: Some(root.to_string_lossy().into_owned()), ..Default::default() }).unwrap();
    lab.ws.machine_live.configure(&sshd.wrapper, loopback_timing());
    (sshd, root)
}

fn loopback_timing() -> crate::remote_service::Timing {
    crate::remote_service::Timing { backoff_max: Duration::from_secs(4), ..crate::remote_service::Timing::PRODUCTION }
}

fn create_on(ws: &Workspace, machine: &str, input: Submit) -> Value {
    input.validate().unwrap();
    let machine = ws.store.machine(machine).unwrap();
    let cwd = input.cwd.clone();
    ws.store.create_job(Some("a"), input, json!({"cwd":cwd,"remote":true}), remote::machine_snapshot(&machine), remote::capabilities())
        .unwrap()
}

/// One of Core's own passes: the machine sessions held for the attempts
/// and the GPU Jobs waiting there, their readings, and the calls through
/// the shared connection; every attempt checked now.
async fn loop_pass(ws: &Arc<Workspace>, ssh: &str) {
    ws.jobs.remote_seen.lock().unwrap().clear();
    ws.store.advance_runs().unwrap();
    let programs = remote::Programs { ssh, windows: None, mux: Some(super::ssh_mux::shared()), mac: remote::MAC_TOOLS };
    remote::pass(ws, &programs, true).await.unwrap();
}

async fn loop_until(ws: &Arc<Workspace>, ssh: &str, of: &Value, within: Duration, done: impl Fn(&Value) -> bool) -> Value {
    let end = Instant::now() + within;
    loop {
        loop_pass(ws, ssh).await;
        let now = ws.store.job(of["id"].as_str().unwrap()).unwrap();
        if done(&now) {
            return now;
        }
        assert!(Instant::now() < end, "no settled state within {within:?}: {now}");
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

fn ended(job: &Value) -> bool {
    job["reserved"] == false && !matches!(job["status"].as_str(), Some("queued" | "waiting" | "starting" | "running" | "unknown"))
}

/// The attempts of `job` the machine has: each start makes one folder.
fn attempts_on(root: &std::path::Path, job: &Value) -> usize {
    std::fs::read_dir(root.join("jobs").join(job["id"].as_str().unwrap()))
        .map(|entries| entries.flatten().filter(|entry| entry.path().is_dir()).count())
        .unwrap_or(0)
}

fn stage_now(ws: &Workspace, run: &Value, key: &str) -> Option<Value> {
    let id: String = ws.store.db.read().unwrap().query_row(
        "SELECT job_id FROM local_job_run_attempts WHERE run_id=?1 AND stage=?2 ORDER BY attempt DESC LIMIT 1",
        rusqlite::params![run["id"].as_str().unwrap(), key], |r| r.get(0)).ok()?;
    ws.store.job(&id).ok()
}

async fn loop_stage(ws: &Arc<Workspace>, ssh: &str, run: &Value, key: &str, within: Duration) -> Value {
    let end = Instant::now() + within;
    loop {
        loop_pass(ws, ssh).await;
        if let Some(now) = stage_now(ws, run, key).filter(ended) {
            return now;
        }
        assert!(Instant::now() < end, "stage {key} did not end within {within:?}: {:?}", stage_now(ws, run, key));
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

/// YN-280 over a real sshd: a GPU Job and a run whose second stage needs a
/// GPU wait for a current reading from the machine's own session and start
/// on its card; a network cut while an attempt runs leaves it that attempt,
/// never ended, failed or started again here, while a GPU Job submitted once
/// the last reading is older than 60 s waits; restored, the same attempt is
/// found ended there and the waiting GPU Job starts on a new reading. With
/// YUZUNO_OLD_JOBS_HELPER (the Jobs helper of a Core before YN-280, sent
/// whole as that Core sent it), an attempt it started is read and another
/// cancelled through the new boot, and one the new helper started is read
/// by it. Prints `YN280-LOOPBACK` with what each part saw.
#[cfg(target_os = "linux")]
#[ignore = "a managed Job's: a real sshd on 127.0.0.1, about 3 minutes"]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn yn280_loopback_gpu_jobs_a_cut_network_and_an_older_helper() {
    let lab = lab();
    let (sshd, root) = loopback(&lab);
    let ssh = sshd.wrapper.clone();
    let ws = lab.ws.clone();
    let mut report = serde_json::Map::new();
    let on_real = |id: &str, command: &str, extra: Value| {
        let mut extra = extra;
        extra["machineId"] = json!("real");
        create_on(&ws, "real", input(&lab, id, command, extra))
    };
    let read = |name: &str| std::fs::read_to_string(lab.work.join(name)).unwrap_or_default();

    // A GPU Job: it waits for its machine's session to read the card there.
    let started = Instant::now();
    let gpu = on_real("gpu", "printf %s \"$CUDA_VISIBLE_DEVICES\" > gpu.txt", json!({"gpu":{"memoryMiB":4096}}));
    loop_pass(&ws, &ssh).await;
    let first = job(&lab, &gpu);
    assert_eq!(first["status"], "queued", "{first}");
    let running = loop_until(&ws, &ssh, &gpu, Duration::from_secs(90), |j| j["status"] == "running" || ended(j)).await;
    let done = loop_until(&ws, &ssh, &gpu, Duration::from_secs(60), ended).await;
    assert_eq!(done["status"], "succeeded", "{done}");
    assert_eq!(read("gpu.txt"), LOOPBACK_GPU);
    assert_eq!(attempts_on(&root, &gpu), 1);
    let sample = ws.store.gpu_devices().unwrap();
    report.insert("gpuJob".into(), json!({"firstReason": first["reason"], "reservation": running["gpuReservation"],
        "cudaVisibleDevices": read("gpu.txt"), "secondsToEnd": started.elapsed().as_secs_f64(), "devicesSeen": sample["devices"]}));

    // A run of two stages through the normal entry: the second needs a GPU.
    let run = remote_run(&lab, &ssh, "real", "loopback-run", json!([
        {"key":"prepare","argv":["/bin/sh","-c","echo prepared > prepared.txt"],"artifacts":[{"path":"prepared.txt"}]},
        {"key":"train","needs":["prepare"],"gpu":{"memoryMiB":4096},
         "argv":["/bin/sh","-c","cat prepared.txt > trained.txt; printf %s \"$CUDA_VISIBLE_DEVICES\" >> trained.txt"]},
    ])).await.unwrap();
    let prepare = loop_stage(&ws, &ssh, &run, "prepare", Duration::from_secs(60)).await;
    assert_eq!(prepare["status"], "succeeded", "{prepare}");
    let train = loop_stage(&ws, &ssh, &run, "train", Duration::from_secs(60)).await;
    assert_eq!(train["status"], "succeeded", "{train}");
    assert_eq!(read("trained.txt"), format!("prepared\n{LOOPBACK_GPU}"));
    report.insert("run".into(), json!({"prepare": prepare["status"], "train": train["status"], "trained": read("trained.txt")}));

    // The network is cut while an attempt runs.
    let long = on_real("through-cut", "sleep 25; echo finished > through-cut.txt", json!({}));
    let running = loop_until(&ws, &ssh, &long, Duration::from_secs(30), |j| j["status"] == "running").await;
    let attempt = running["attempt"].clone();
    let (port, closed) = sshd.ports();
    sshd.point_box_a(closed);
    let cut = sshd.drop_connections();
    assert!(cut >= 1, "nothing to cut");
    let cut_at = Instant::now();
    let mut statuses = std::collections::BTreeSet::new();
    let mut waiting_gpu: Option<Value> = None;
    let mut reasons = std::collections::BTreeSet::new();
    while cut_at.elapsed() < Duration::from_secs(75) {
        loop_pass(&ws, &ssh).await;
        let now = job(&lab, &long);
        assert_eq!(now["attempt"], attempt, "{now}");
        assert!(!ended(&now), "ended while the machine could not be reached: {now}");
        statuses.insert(now["status"].as_str().unwrap_or_default().to_owned());
        // Once the last reading is older than 60 s, a new GPU Job waits.
        if waiting_gpu.is_none() && cut_at.elapsed() >= Duration::from_secs(62) {
            waiting_gpu = Some(on_real("gpu-after-cut", "printf %s \"$CUDA_VISIBLE_DEVICES\" > gpu-after-cut.txt", json!({"gpu":{"memoryMiB":4096}})));
        }
        if let Some(waiting) = &waiting_gpu {
            let now = job(&lab, waiting);
            assert_eq!(now["status"], "queued", "a GPU Job started without a current reading: {now}");
            reasons.insert(now["reason"].as_str().unwrap_or_default().to_owned());
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
    let waiting_gpu = waiting_gpu.unwrap();
    // What a remote Job says from its submit until admission first reads it
    // (store.rs), then why admission holds it: no current reading.
    let submitted = "Waiting for a slot on real sshd";
    let stale = "Waiting for a current GPU sample from real sshd";
    assert!(reasons.iter().all(|r| r == submitted || r.starts_with(stale)), "{reasons:?}");
    assert!(reasons.iter().any(|r| r.starts_with(stale)), "{reasons:?}");
    assert_eq!(attempts_on(&root, &waiting_gpu), 0, "nothing of it reached the machine");
    sshd.point_box_a(port);
    let restored = Instant::now();
    let after = loop_until(&ws, &ssh, &long, Duration::from_secs(60), ended).await;
    let found_in = restored.elapsed().as_secs_f64();
    assert_eq!((after["status"].as_str(), &after["attempt"]), (Some("succeeded"), &attempt), "{after}");
    assert_eq!(read("through-cut.txt"), "finished\n");
    assert_eq!(attempts_on(&root, &long), 1, "started once");
    let gpu_after = loop_until(&ws, &ssh, &waiting_gpu, Duration::from_secs(90), ended).await;
    assert_eq!(gpu_after["status"], "succeeded", "{gpu_after}");
    assert_eq!(read("gpu-after-cut.txt"), LOOPBACK_GPU);
    report.insert("networkCut".into(), json!({"connectionsCut": cut, "statusesWhileCut": statuses,
        "gpuJobReasonsWhileCut": reasons, "secondsToFindTheAttemptAfterRestore": found_in,
        "gpuJobAfterRestore": gpu_after["status"], "startsOfTheAttempt": attempts_on(&root, &long)}));

    // An older Core's helper, sent whole in the boot's place.
    if let Ok(old) = std::env::var("YUZUNO_OLD_JOBS_HELPER") {
        let older = script(lab.dir.path().join("ssh-older"), r#"#!/usr/bin/python3 -I
# The ssh of a Core before YN-280: its Jobs helper sent whole in the boot's place.
import os, sys
args = sys.argv[1:]
if args and args[-1].startswith("python3 -c "):
    with open("@OLD@") as f:
        old = f.read()
    args[-1] = "python3 -c '" + old.replace("'", "'\"'\"'") + "'"
os.execv("@SSH@", ["@SSH@"] + args)
"#.replace("@OLD@", &old).replace("@SSH@", &ssh));
        let o1 = on_real("older-started", "sleep 4; echo done > older-started.txt", json!({}));
        let by_older = until(&lab, &older, &o1, |j| j["status"] == "running" || ended(j)).await;
        let read_new = until(&lab, &ssh, &o1, ended).await;
        assert_eq!((read_new["status"].as_str(), &read_new["attempt"]), (Some("succeeded"), &by_older["attempt"]), "{read_new}");
        assert_eq!(attempts_on(&root, &o1), 1);
        let o2 = on_real("older-cancelled", "echo $$ > older-cancelled.pid; exec sleep 120", json!({}));
        until(&lab, &older, &o2, |j| j["status"] == "running").await;
        let pid = pid_in(&lab, "older-cancelled.pid").await;
        cancel(&lab, &o2);
        let cancelled = until(&lab, &ssh, &o2, ended).await;
        assert_eq!(cancelled["status"], "cancelled", "{cancelled}");
        let mut gone = false;
        for _ in 0..50 {
            if !std::path::Path::new(&format!("/proc/{pid}")).exists() {
                gone = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(gone, "the older attempt's command outlived its cancel");
        let n1 = on_real("newer-started", "sleep 4; echo done > newer-started.txt", json!({}));
        until(&lab, &ssh, &n1, |j| j["status"] == "running").await;
        let read_old = until(&lab, &older, &n1, ended).await;
        report.insert("olderHelper".into(), json!({"startedByOlderReadByNew": read_new["status"], "cancelledByNew": cancelled["status"],
            "startedByNewReadByOlder": read_old["status"], "readByOlderReason": read_old["reason"]}));
        assert_eq!(read_old["status"], "succeeded", "{read_old}");
    } else {
        report.insert("olderHelper".into(), json!("not run: YUZUNO_OLD_JOBS_HELPER is not set"));
    }
    // Whether the calls above could share a connection here at all: its
    // sockets need a short private directory ($XDG_RUNTIME_DIR). The cut
    // pointed the name at another port for a while: a destination of its own.
    report.insert("sharedConnection".into(), json!({"socketDir": super::ssh_mux::shared().socket_dir(),
        "mastersStartedForReal": super::ssh_mux::shared().starts_anywhere(&ws.store.machine("real").unwrap())}));
    ws.close_remote_sessions().await;
    println!("YN280-LOOPBACK {}", Value::Object(report));
}

/// YN-280 over a real sshd: Core stops (its machine sessions closed, as at
/// shutdown) while a GPU Job runs there, and a new Core on the same data
/// finds the same attempt, its card still held, and sees it end: it is
/// started there once. Prints `YN280-RESTART`.
#[cfg(target_os = "linux")]
#[ignore = "a managed Job's: a real sshd on 127.0.0.1, about a minute"]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn yn280_loopback_a_core_restart_finds_the_same_attempt() {
    let mut lab = lab();
    let (sshd, root) = loopback(&lab);
    let ssh = sshd.wrapper.clone();
    let mut extra = json!({"gpu":{"memoryMiB":4096}});
    extra["machineId"] = json!("real");
    let k = create_on(&lab.ws, "real", input(&lab, "through-restart", "sleep 12; echo finished > through-restart.txt", extra));
    let running = loop_until(&lab.ws, &ssh, &k, Duration::from_secs(90), |j| j["status"] == "running").await;
    assert_eq!(running["gpuReservation"][0]["uuid"], LOOPBACK_GPU, "{running}");
    // Core stops: its machine sessions closed, the Workspace gone and its
    // exclusive lock with it (a stand-in on other data holds the field).
    let data = lab.ws.data_dir.clone();
    lab.ws.close_remote_sessions().await;
    let standin = Workspace::new(lab.dir.path().join("between"), lab.work.to_string_lossy().into_owned(), "unused".into()).unwrap();
    let gone = Arc::downgrade(&std::mem::replace(&mut lab.ws, standin));
    let stopped = Instant::now();
    while gone.strong_count() > 0 {
        assert!(stopped.elapsed() < Duration::from_secs(30), "the stopped Workspace is still held");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let restarted = Workspace::new(data, lab.work.to_string_lossy().into_owned(), "unused".into()).unwrap();
    restarted.machine_live.configure(&ssh, loopback_timing());
    let first = restarted.store.job(k["id"].as_str().unwrap()).unwrap();
    let mut seen = std::collections::BTreeSet::new();
    seen.insert(first["status"].as_str().unwrap_or_default().to_owned());
    let done = loop_until(&restarted, &ssh, &k, Duration::from_secs(60), |j| {
        assert_eq!(j["attempt"], running["attempt"], "{j}");
        ended(j)
    }).await;
    assert_eq!(done["status"], "succeeded", "{done}");
    assert_eq!(std::fs::read_to_string(lab.work.join("through-restart.txt")).unwrap(), "finished\n");
    assert_eq!(attempts_on(&root, &k), 1, "started once");
    restarted.close_remote_sessions().await;
    println!("YN280-RESTART {}", json!({"statusAfterRestart": first["status"], "reasonAfterRestart": first["reason"],
        "reservationAfterRestart": first["gpuReservation"], "ended": done["status"], "starts": attempts_on(&root, &k)}));
}
