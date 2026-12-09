//! The first-run check of an SSH machine (YN-280; the R-93 report's section
//! 7), kept with each machine check: what the check found, item by item, with
//! where each problem is fixed (this host's SSH, the machine itself, or this
//! machine's entry in Settings → Machines), what needs it (every use, Jobs,
//! strict limits, GPU Jobs, Agents, Jobs with guardGit), and whether it was
//! confirmed at all. Only facts: the page says them in its own language.
//!
//! The facts come from the check's own probe (remote_helper.py: SSH, Node,
//! the data root) and from the Jobs helper's `preflight` (remote_job.py), run
//! as a start there would run: this account's systemd user manager, its
//! delegated controllers and linger, logind's KillUserProcesses, git on the
//! PATH SSH gives, python3 and the machine-id. GPUs come from the machine
//! session's newest kept reading: its one GPU reader there is the only thing
//! that talks to the NVIDIA tools (T-58), so the check itself reads none.
use crate::remote::{RemoteInfo, RemoteMachine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FirstRunItem {
    /// ssh, python, machineId, jobsHelper, linger, killUserProcesses,
    /// controllers, limits, gpu, git, node or socketPath.
    pub key: String,
    /// ok; problem (something to fix before what needs it works); notice (it
    /// works, with a limit worth knowing); unconfirmed (the check could not
    /// tell, so nothing is claimed either way).
    pub state: String,
    /// Where it is fixed: thisHost (this Core's host and its SSH), machine
    /// (that machine or its account), settings (this machine's entry here).
    pub place: String,
    /// What needs it: all, jobs, strict, gpu, agents or guardGit.
    pub needed_for: String,
    /// What was found, for the page to say: small and free of secrets.
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub found: Value,
    /// The machine's, the shell's or Core's own words where it could not
    /// tell or failed, as written.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// What the Jobs helper's preflight answered there.
#[derive(Clone, Debug)]
pub enum Preflight {
    Answered(Value),
    /// python3 there cannot run it at all (missing, older than 3.6, Apple's
    /// stand-in): the shell's words.
    Unusable(String),
    /// No answer to use: why.
    Failed(String),
}

/// The longest socket an Agent there opens under the data root, past the root
/// itself: remote_helper.py's `<root>/claude/<24 hex>/claude.sock` (Codex's
/// `<root>/runtimes/<24 hex>/rpc.sock` is one byte shorter). The helper
/// refuses a path of SOCKET_LIMIT bytes or more on every platform: Darwin's
/// sockaddr_un.sun_path is 104 bytes with its NUL, Linux's 108.
pub const SOCKET_TAIL: usize = "/claude/".len() + 24 + "/claude.sock".len();
pub const SOCKET_LIMIT: usize = 104;

/// Claude's bridge there needs Node 20 or newer (remote_helper.py).
pub const NODE_MAJOR: u64 = 20;

fn item(key: &str, state: &str, place: &str, needed_for: &str, found: Value, detail: Option<String>) -> FirstRunItem {
    FirstRunItem {
        key: key.into(),
        state: state.into(),
        place: place.into(),
        needed_for: needed_for.into(),
        found,
        detail: detail.map(|text| text.chars().take(600).collect()),
    }
}

/// A check that did not reach the machine: its one item, SSH, with where the
/// error points. Only OpenSSH's own words are read for that; anything else is
/// unconfirmed, fixed from this host first.
pub fn unreachable(error: &str) -> Vec<FirstRunItem> {
    let has = |words: &[&str]| words.iter().any(|word| error.contains(word));
    let (cause, place, state) = if has(&["Host key verification failed", "REMOTE HOST IDENTIFICATION HAS CHANGED", "No ED25519 host key", "host key for"]) {
        ("hostKey", "thisHost", "problem")
    } else if has(&["Permission denied", "Too many authentication failures"]) {
        ("auth", "thisHost", "problem")
    } else if has(&["Could not resolve hostname", "Name or service not known"]) {
        ("resolve", "thisHost", "problem")
    } else if has(&["Connection refused", "Connection timed out", "No route to host", "Network is unreachable", "Operation timed out"]) {
        ("network", "machine", "problem")
    } else if has(&["python3: not found", "python3: command not found", "No such file or directory: 'python3'"]) {
        ("python", "machine", "problem")
    } else {
        ("other", "thisHost", "unconfirmed")
    };
    vec![item("ssh", state, place, "all", json!({"cause": cause}), Some(error.to_owned()))]
}

fn version_major(text: &str) -> Option<u64> {
    text.trim().trim_start_matches('v').split('.').next()?.parse().ok()
}

/// The items of a check that reached the machine. `gpu`: the machine
/// session's newest GPU reading Core kept (Store::remote_gpu_sample), if any.
pub fn items(machine: &RemoteMachine, info: &RemoteInfo, preflight: &Preflight, gpu: Option<&Value>) -> Vec<FirstRunItem> {
    let darwin = info.platform == "Darwin";
    let mut items = vec![item("ssh", "ok", "thisHost", "all", json!({"batchMode": true}), None)];
    match preflight {
        Preflight::Unusable(why) => items.push(item("python", "problem", "machine", "jobs", Value::Null, Some(why.clone()))),
        Preflight::Failed(why) => items.push(item("jobsHelper", "unconfirmed", "machine", "jobs", Value::Null, Some(why.clone()))),
        Preflight::Answered(reply) => helper_items(&mut items, machine, reply, darwin, gpu),
    }
    // Claude's bridge there.
    items.push(match info.node_version.as_deref().map(|version| (version, version_major(version))) {
        Some((version, Some(major))) if major >= NODE_MAJOR => item("node", "ok", "machine", "agents", json!({"version": version}), None),
        Some((version, _)) => item("node", "problem", "machine", "agents", json!({"version": version, "needs": NODE_MAJOR}), None),
        None => item("node", "notice", "machine", "agents", json!({"needs": NODE_MAJOR}), info.node_error.clone()),
    });
    items.push(match &info.data_root {
        Some(root) => {
            let length = root.len() + SOCKET_TAIL;
            let state = if length < SOCKET_LIMIT { "ok" } else { "problem" };
            item("socketPath", state, "settings", "agents", json!({"root": root, "length": length, "limit": SOCKET_LIMIT}), None)
        }
        None => item("socketPath", "unconfirmed", "settings", "agents", json!({"limit": SOCKET_LIMIT}), info.data_root_error.clone()),
    });
    items
}

fn helper_items(items: &mut Vec<FirstRunItem>, machine: &RemoteMachine, reply: &Value, darwin: bool, gpu: Option<&Value>) {
    items.push(item("python", "ok", "machine", "jobs", json!({"version": reply["python"]}), None));
    items.push(if reply["machineId"] == true {
        item("machineId", "ok", "machine", "jobs", Value::Null, None)
    } else {
        item("machineId", "problem", "machine", "jobs", Value::Null, None)
    });
    let resources = &reply["resources"];
    let manager = resources["manager"] == true;
    let busctl = resources["busctl"] == true;
    let linger = resources["linger"] == true;
    let delegated: Vec<&str> = resources["delegated"].as_array().map_or_else(Vec::new, |all| all.iter().filter_map(Value::as_str).collect());
    let missing: Vec<&str> = ["cpu", "memory"].into_iter().filter(|name| !delegated.contains(name)).collect();
    let controllers = manager && busctl && missing.is_empty();
    if !darwin {
        items.push(item("linger", if linger { "ok" } else { "problem" }, "machine", "strict", json!({"linger": linger}), None));
        items.push(match reply["killUserProcesses"].as_bool() {
            Some(false) => item("killUserProcesses", "ok", "machine", "jobs", json!({"kill": false}), None),
            Some(true) => item("killUserProcesses", "problem", "machine", "jobs", json!({"kill": true}), None),
            None => item("killUserProcesses", "unconfirmed", "machine", "jobs", Value::Null, None),
        });
        items.push(item("controllers", if controllers { "ok" } else { "problem" }, "machine", "strict",
            json!({"manager": manager, "busctl": busctl, "delegated": delegated, "missing": missing}), None));
    }
    // What the saved mode does with that, as the helper's limit_plan does.
    let holds = !darwin && controllers && linger;
    let saved = machine.limit_mode.as_deref();
    items.push(match (darwin, saved) {
        (true, _) => item("limits", "notice", "machine", "jobs", json!({"mode": "limited", "saved": saved, "platform": "Darwin"}), None),
        (false, None) => item("limits", "notice", "settings", "jobs", json!({"mode": "legacy", "holds": false}), None),
        (false, Some("strict")) if holds => item("limits", "ok", "machine", "jobs", json!({"mode": "strict", "holds": true}), None),
        (false, Some("strict")) => item("limits", "problem", "machine", "jobs", json!({"mode": "strict", "holds": false}), None),
        (false, Some(mode)) if holds => item("limits", "ok", "machine", "jobs", json!({"mode": mode, "holds": true}), None),
        (false, Some(mode)) => item("limits", "notice", "machine", "jobs", json!({"mode": mode, "holds": false, "lingers": linger}), None),
    });
    if !darwin {
        items.push(gpu_item(gpu));
    }
    items.push(match reply["git"].as_str() {
        Some(version) => item("git", "ok", "machine", "guardGit", json!({"version": version}), None),
        None => item("git", "notice", "machine", "guardGit", Value::Null, None),
    });
}

/// GPUs as the machine session last read them (jobs::remote's gpu_sample):
/// it reads them while a GPU Job there waits or runs, and such a Job starts
/// only on a fresh reading. Before any reading, nothing is claimed but that.
fn gpu_item(reading: Option<&Value>) -> FirstRunItem {
    let Some(reading) = reading else {
        return item("gpu", "notice", "machine", "gpu", json!({"read": false}), None);
    };
    let at = &reading["observedAt"];
    let devices: Vec<Value> = reading["devices"].as_array().into_iter().flatten()
        .map(|device| json!({"name": device["name"], "memoryMiB": device["memoryTotalMiB"]}))
        .collect();
    match reading["why"].as_str() {
        _ if !devices.is_empty() =>
            item("gpu", "ok", "machine", "gpu", json!({"read": true, "found": true, "devices": devices, "observedAt": at}), None),
        None if reading["devices"].is_array() =>
            item("gpu", "notice", "machine", "gpu", json!({"read": true, "found": true, "devices": [], "observedAt": at}), None),
        Some("no_tool") => item("gpu", "notice", "machine", "gpu", json!({"read": true, "found": false, "observedAt": at}), None),
        Some(why @ ("failed" | "unavailable")) =>
            item("gpu", "problem", "machine", "gpu", json!({"read": true, "found": true, "why": why, "observedAt": at}), None),
        // Starting, or a reading with neither devices nor why.
        _ => item("gpu", "notice", "machine", "gpu", json!({"read": false}), None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info(platform: &str) -> RemoteInfo {
        serde_json::from_value(json!({"hostname": "lab-a", "platform": platform, "home": "/home/u",
            "dataRoot": "/home/u/.yuzuno", "nodeVersion": "v22.3.0"})).unwrap()
    }

    fn machine(mode: Option<&str>) -> RemoteMachine {
        RemoteMachine { id: "m1".into(), name: "lab".into(), target: "lab".into(), limit_mode: mode.map(Into::into), ..Default::default() }
    }

    fn ready() -> Value {
        json!({"status": "preflight", "python": "3.12.3", "machineId": true, "killUserProcesses": false, "git": "git version 2.43.0",
            "resources": {"manager": true, "busctl": true, "delegated": ["cpu", "memory", "pids"], "linger": true}})
    }

    /// The machine session's GPU reading as jobs::remote keeps it.
    fn reading(devices: Value, why: Value) -> Value {
        json!({"observedAt": "2026-12-09T10:00:00+00:00", "devices": devices, "why": why, "source": "remote session"})
    }

    fn synthetic_gpu() -> Value {
        reading(json!([{"index": 0, "uuid": "GPU-00000000-0000-0000-0000-000000000001", "name": "Synthetic GPU",
            "memoryTotalMiB": 24576, "memoryFreeMiB": 24000, "memoryUsedMiB": 576, "utilizationPercent": 0}]), Value::Null)
    }

    /// The items with a kept reading of one synthetic GPU.
    fn items(machine: &RemoteMachine, info: &RemoteInfo, preflight: &Preflight) -> Vec<FirstRunItem> {
        super::items(machine, info, preflight, Some(&synthetic_gpu()))
    }

    fn state<'a>(items: &'a [FirstRunItem], key: &str) -> (&'a str, &'a str, &'a str) {
        let found = items.iter().find(|item| item.key == key).unwrap_or_else(|| panic!("{key}: {items:?}"));
        (found.state.as_str(), found.place.as_str(), found.needed_for.as_str())
    }

    /// A machine ready for strict limits, GPU Jobs and Agents: every item ok.
    #[test]
    fn a_ready_machine_is_ok_in_every_item() {
        let items = items(&machine(Some("strict")), &info("Linux"), &Preflight::Answered(ready()));
        let keys: Vec<&str> = items.iter().map(|item| item.key.as_str()).collect();
        assert_eq!(keys, ["ssh", "python", "machineId", "linger", "killUserProcesses", "controllers", "limits", "gpu", "git", "node", "socketPath"]);
        assert!(items.iter().all(|item| item.state == "ok"), "{items:?}");
        assert_eq!(state(&items, "socketPath"), ("ok", "settings", "agents"));
    }

    /// Each problem says where it is fixed and what needs it; strict without
    /// what it needs is a problem, limited a notice; an unread logind is
    /// unconfirmed, never ok.
    #[test]
    fn each_problem_names_where_it_is_fixed_and_what_needs_it() {
        let mut reply = ready();
        reply["resources"] = json!({"manager": true, "busctl": true, "delegated": ["pids"], "linger": false});
        reply["killUserProcesses"] = Value::Null;
        reply["machineId"] = json!(false);
        reply["git"] = Value::Null;
        let failed = reading(Value::Null, json!("failed"));
        let strict = super::items(&machine(Some("strict")), &info("Linux"), &Preflight::Answered(reply.clone()), Some(&failed));
        assert_eq!(state(&strict, "linger"), ("problem", "machine", "strict"));
        assert_eq!(state(&strict, "controllers"), ("problem", "machine", "strict"));
        assert_eq!(strict.iter().find(|i| i.key == "controllers").unwrap().found["missing"], json!(["cpu", "memory"]));
        assert_eq!(state(&strict, "limits"), ("problem", "machine", "jobs"));
        assert_eq!(state(&strict, "killUserProcesses"), ("unconfirmed", "machine", "jobs"));
        assert_eq!(state(&strict, "machineId"), ("problem", "machine", "jobs"));
        assert_eq!(state(&strict, "git"), ("notice", "machine", "guardGit"));
        assert_eq!(state(&strict, "gpu"), ("problem", "machine", "gpu"));
        let limited = items(&machine(Some("limited")), &info("Linux"), &Preflight::Answered(reply.clone()));
        assert_eq!(state(&limited, "limits"), ("notice", "machine", "jobs"));
        let legacy = items(&machine(None), &info("Linux"), &Preflight::Answered(reply));
        assert_eq!(state(&legacy, "limits"), ("notice", "settings", "jobs"));
    }

    /// GPUs are the machine session's kept reading, never read by the check:
    /// none kept yet, or no NVIDIA tool there, is said, not taken for a failure.
    #[test]
    fn gpus_come_from_the_machine_sessions_reading() {
        let gpu = |reading: Option<&Value>| {
            let found = super::items(&machine(Some("strict")), &info("Linux"), &Preflight::Answered(ready()), reading);
            found.into_iter().find(|item| item.key == "gpu").unwrap()
        };
        let ok = gpu(Some(&synthetic_gpu()));
        assert_eq!((ok.state.as_str(), ok.place.as_str(), ok.needed_for.as_str()), ("ok", "machine", "gpu"));
        assert_eq!(ok.found, json!({"read": true, "found": true, "devices": [{"name": "Synthetic GPU", "memoryMiB": 24576}],
            "observedAt": "2026-12-09T10:00:00+00:00"}));
        let unread = gpu(None);
        assert_eq!((unread.state.as_str(), &unread.found), ("notice", &json!({"read": false})));
        assert_eq!(gpu(Some(&reading(Value::Null, json!("starting")))).found, json!({"read": false}));
        let absent = gpu(Some(&reading(Value::Null, json!("no_tool"))));
        assert_eq!((absent.state.as_str(), &absent.found["found"]), ("notice", &json!(false)));
        let none = gpu(Some(&reading(json!([]), Value::Null)));
        assert_eq!((none.state.as_str(), &none.found["devices"]), ("notice", &json!([])));
        for why in ["failed", "unavailable"] {
            let broken = gpu(Some(&reading(Value::Null, json!(why))));
            assert_eq!((broken.state.as_str(), &broken.found["why"]), ("problem", &json!(why)));
        }
    }

    /// The socket length counts the whole path under the data root, not the
    /// home's characters: a root of 60 bytes is one too many.
    #[test]
    fn the_socket_path_counts_the_whole_path_in_bytes() {
        assert_eq!(SOCKET_TAIL, 44);
        let mut long = info("Linux");
        long.data_root = Some(format!("/{}", "r".repeat(59)));
        let found = items(&machine(Some("strict")), &long, &Preflight::Answered(ready()));
        assert_eq!(state(&found, "socketPath"), ("problem", "settings", "agents"));
        long.data_root = Some(format!("/{}", "r".repeat(58)));
        assert_eq!(state(&items(&machine(Some("strict")), &long, &Preflight::Answered(ready())), "socketPath").0, "ok");
        long.data_root = Some(format!("/home/{}", "é".repeat(27)));
        assert_eq!(state(&items(&machine(Some("strict")), &long, &Preflight::Answered(ready())), "socketPath").0, "problem", "bytes, not characters");
        long.data_root = None;
        long.data_root_error = Some("its parent does not exist".into());
        assert_eq!(state(&items(&machine(Some("strict")), &long, &Preflight::Answered(ready())), "socketPath").0, "unconfirmed");
    }

    /// A Mac: limited whatever is saved, and nothing of systemd or GPUs asked.
    #[test]
    fn a_mac_runs_limited_and_is_asked_nothing_of_systemd_or_gpus() {
        let found = items(&machine(Some("strict")), &info("Darwin"), &Preflight::Answered(ready()));
        assert_eq!(state(&found, "limits"), ("notice", "machine", "jobs"));
        for key in ["linger", "killUserProcesses", "controllers", "gpu"] {
            assert!(found.iter().all(|item| item.key != key), "{key}: {found:?}");
        }
    }

    /// No helper answer: python3 that cannot run is a problem there; anything
    /// else is unconfirmed, with its words.
    #[test]
    fn a_helper_that_cannot_answer_claims_nothing() {
        let unusable = items(&machine(Some("strict")), &info("Linux"), &Preflight::Unusable("SyntaxError".into()));
        assert_eq!(state(&unusable, "python"), ("problem", "machine", "jobs"));
        let failed = items(&machine(Some("strict")), &info("Linux"), &Preflight::Failed("timed out".into()));
        assert_eq!(state(&failed, "jobsHelper"), ("unconfirmed", "machine", "jobs"));
        assert!(failed.iter().all(|item| !["linger", "limits", "gpu"].contains(&item.key.as_str())));
        let mut old = info("Linux");
        old.node_version = Some("v18.19.0".into());
        assert_eq!(state(&items(&machine(Some("strict")), &old, &Preflight::Failed("x".into())), "node").0, "problem");
    }

    /// An unreached machine: OpenSSH's words say where to look.
    #[test]
    fn an_unreached_machine_says_where_ssh_failed() {
        for (error, cause, place) in [
            ("Host key verification failed.", "hostKey", "thisHost"),
            ("user@lab: Permission denied (publickey).", "auth", "thisHost"),
            ("ssh: Could not resolve hostname lab: Name or service not known", "resolve", "thisHost"),
            ("ssh: connect to host lab port 22: Connection refused", "network", "machine"),
            ("something else", "other", "thisHost"),
        ] {
            let found = unreachable(error);
            assert_eq!((found[0].found["cause"].as_str(), found[0].place.as_str()), (Some(cause), place), "{error}");
        }
        assert_eq!(unreachable("odd")[0].state, "unconfirmed");
    }
}
