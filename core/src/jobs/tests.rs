use super::*;
use crate::{model::AgentDetail, store::Store};
use std::sync::Barrier;

fn setup() -> (tempfile::TempDir, Arc<Store>) {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(Store::open(&dir.path().join("workspace.sqlite")).unwrap());
    for id in ["a", "b"] {
        let agent:AgentDetail=serde_json::from_value(json!({"agent":{"id":id,"name":id,"cwd":"/workspace","model":"test","color":"sage","status":"idle","createdAt":"now","updatedAt":"now","unreadCount":0,"pendingCount":0,"lastSeq":0,"reviewedSeq":0},"turns":[],"pending":[],"artifacts":[]})).unwrap();
        store.insert(&agent).unwrap();
    }
    store
        .collaboration_call(
            None,
            "task_create",
            json!({"requestId":"task","title":"Existing training outcome","status":"doing"}),
        )
        .unwrap();
    (dir, store)
}
fn input(id: &str) -> Submit {
    serde_json::from_value(json!({"requestId":id,"taskId":"T-1","name":"Small job","cwd":"/workspace","argv":["/usr/bin/true"],"resources":{"cpuMillis":500,"memoryMiB":128,"swapMiB":0}})).unwrap()
}
fn machine() -> Value {
    json!({"id":"local-test","name":"test","suggestedBudget":{"cpuMillis":600,"memoryMiB":192,"swapMiB":0}})
}
fn submit(s: &Store, id: &str) -> Value {
    s.create_job(
        Some("a"),
        input(id),
        json!({"cwd":"/workspace"}),
        machine(),
        json!({"bootId":"boot"}),
    )
    .unwrap()
}
fn evidence(job: &Value, status: &str) -> Value {
    json!({"jobId":job["id"],"attempt":job["attempt"],"status":status,"reason":"test OS evidence","evidence":{"InvocationID":"one"}})
}

#[test]
fn a_budget_may_hold_the_whole_host_and_the_default_stays_conservative() {
    // T-160: the budget is the user's, not a share of the host. This host
    // (32 CPU, 40107 MiB RAM, 16384 MiB swap) may be budgeted whole, or more.
    let (default, headroom) = host::budget_defaults(32, 40107);
    assert_eq!(
        default,
        Resources {
            cpu_millis: 4000,
            memory_mi_b: 8192,
            swap_mi_b: 0
        }
    );
    assert_eq!(headroom, 2048);
    for budget in [
        Resources { cpu_millis: 32000, memory_mi_b: 40107, swap_mi_b: 16384 },
        Resources { cpu_millis: 64000, memory_mi_b: 80214, swap_mi_b: 0 },
        BUDGET_MIN,
        BUDGET_MAX,
    ] {
        assert!(validate_budget(&budget).is_ok(), "{budget:?}");
    }
    for budget in [
        Resources { cpu_millis: 199, ..BUDGET_MIN },
        Resources { memory_mi_b: 127, ..BUDGET_MIN },
        Resources { cpu_millis: BUDGET_MAX.cpu_millis + 1, ..BUDGET_MIN },
        Resources { memory_mi_b: BUDGET_MAX.memory_mi_b + 1, ..BUDGET_MIN },
        Resources { swap_mi_b: BUDGET_MAX.swap_mi_b + 1, ..BUDGET_MIN },
    ] {
        let error = validate_budget(&budget).unwrap_err().to_string();
        assert!(error.contains("Budget must be 200–4096000 mCPU, 128–67108864 MiB RAM"), "{error}");
    }
    // The default leaves the headroom on any host.
    for cpus in [1, 2, 4] {
        for total in [256, 512, 2048, 8192] {
            let (default, headroom) = host::budget_defaults(cpus, total);
            assert!((200..=4000).contains(&default.cpu_millis));
            assert!(default.memory_mi_b + headroom <= total);
            assert_eq!(default.swap_mi_b, 0);
        }
    }
}

#[test]
fn a_whole_host_budget_admits_more_than_the_old_shares_and_waits_only_for_free_memory() {
    let (_dir, s) = setup();
    let (default, headroom) = host::budget_defaults(32, 40107);
    let machine = json!({"id":"local-test","suggestedBudget":default,"hostHeadroomMiB":headroom});
    // Above the 24000 mCPU / 20053 MiB an older Core allowed on this host.
    s.set_job_budget(Resources { cpu_millis: 32000, memory_mi_b: 40107, swap_mi_b: 0 }).unwrap();
    let mut request = input("whole-host");
    request.resources = Requested { cpu_millis: 30000, memory_mi_b: 30000, swap_mi_b: 0, ..Requested::default() };
    let job = s
        .create_job(Some("a"), request, json!({"cwd":"/workspace"}), machine.clone(), json!({}))
        .unwrap();
    assert_eq!(job["reservation"], json!({"cpuMillis":30100,"memoryMiB":30064,"swapMiB":0}));
    let view = s.job_budget_view(machine).unwrap();
    assert_eq!(view["budget"], json!({"cpuMillis":32000,"memoryMiB":40107,"swapMiB":0}));
    assert_eq!(
        view["requestCapacity"]["submission"]["maxRequest"],
        json!({"cpuMillis":31900,"memoryMiB":40043,"swapMiB":0})
    );
    assert_eq!(view["budgetBounds"], json!({"minimum":BUDGET_MIN,"maximum":BUDGET_MAX}));
    // Too little RAM free on the host now: it stays queued and says why.
    assert!(s.reserve_next_job(Some(20000), None, None).unwrap().is_none());
    let reason = s.job(job["id"].as_str().unwrap()).unwrap()["reason"].clone();
    assert!(reason.as_str().unwrap().starts_with("Waiting for host memory"), "{reason}");
    assert!(reason.as_str().unwrap().contains("short 10064 MiB"), "{reason}");
    // Once it is free, the same job starts without being submitted again.
    assert_eq!(
        s.reserve_next_job(Some(31000), None, None).unwrap().unwrap()["id"],
        job["id"]
    );
}

#[test]
fn two_development_jobs_need_collector_capacity_and_budget_edits_resume_same_queue() {
    let (dir, s) = setup();
    let (default, _) = host::budget_defaults(32, 40107);
    let machine = json!({"id":"local-test","suggestedBudget":default});
    let jobs: Vec<_> = (0..3)
        .map(|i| {
            let mut request = input(&format!("development-{i}"));
            request.resources = Requested {
                cpu_millis: 2000,
                memory_mi_b: 4096,
                swap_mi_b: 0,
                ..Requested::default()
            };
            s.create_job(
                Some("a"),
                request,
                json!({"cwd":"/workspace"}),
                machine.clone(),
                json!({}),
            )
            .unwrap()
        })
        .collect();
    assert_eq!(
        jobs[0]["reservation"],
        json!({"cpuMillis":2100,"memoryMiB":4160,"swapMiB":0})
    );
    let first = s.reserve_next_job(Some(30000), None, None).unwrap().unwrap();
    assert!(s.reserve_next_job(Some(30000), None, None).unwrap().is_none());
    let second_id = jobs[1]["id"].as_str().unwrap();
    assert!(s.job(second_id).unwrap()["reason"]
        .as_str()
        .unwrap()
        .contains("short 200 mCPU"));
    s.set_job_budget(Resources {
        cpu_millis: 4200,
        memory_mi_b: 8192,
        swap_mi_b: 0,
    })
    .unwrap();
    assert!(s.reserve_next_job(Some(30000), None, None).unwrap().is_none());
    assert!(s.job(second_id).unwrap()["reason"]
        .as_str()
        .unwrap()
        .contains("short 128 MiB"));
    s.set_job_budget(Resources {
        cpu_millis: 6000,
        memory_mi_b: 10240,
        swap_mi_b: 0,
    })
    .unwrap();
    assert!(s.reserve_next_job(Some(4000), None, None).unwrap().is_none());
    assert!(s.job(second_id).unwrap()["reason"]
        .as_str()
        .unwrap()
        .contains("short 160 MiB"));
    assert_eq!(
        s.reserve_next_job(Some(30000), None, None).unwrap().unwrap()["id"],
        jobs[1]["id"]
    );
    assert!(s.reserve_next_job(Some(30000), None, None).unwrap().is_none());
    assert_eq!(
        s.job_budget_view(machine.clone()).unwrap()["activeCount"],
        2
    );
    let unchanged = s.job(first["id"].as_str().unwrap()).unwrap();
    for field in ["resources", "reservation", "snapshot", "attempt"] {
        assert_eq!(unchanged[field], first[field]);
    }
    // Upgrading machine policy or reopening storage must not raise a saved budget.
    s.set_job_budget(default.clone()).unwrap();
    drop(s);
    let s = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    let mut new_machine = machine.clone();
    new_machine["suggestedBudget"] = json!({"cpuMillis":6000,"memoryMiB":10240,"swapMiB":0});
    assert_eq!(
        s.job_budget_view(new_machine).unwrap()["budget"],
        json!(default)
    );
    assert!(s.reserve_next_job(Some(30000), None, None).unwrap().is_none());
    assert_eq!(s.job_budget_view(machine).unwrap()["activeCount"], 2);
}

#[test]
fn lowering_swap_below_running_reservations_blocks_even_zero_swap_jobs_until_release() {
    let (_dir, s) = setup();
    s.set_job_budget(Resources {
        cpu_millis: 1800,
        memory_mi_b: 576,
        swap_mi_b: 128,
    })
    .unwrap();
    let mut request = input("swapping");
    request.resources.swap_mi_b = 64;
    let first = s
        .create_job(Some("a"), request, json!({}), machine(), json!({}))
        .unwrap();
    let second = submit(&s, "zero-swap");
    s.reserve_next_job(None, None, None).unwrap().unwrap();
    s.set_job_budget(Resources {
        cpu_millis: 1800,
        memory_mi_b: 576,
        swap_mi_b: 0,
    })
    .unwrap();
    assert!(s.reserve_next_job(None, None, None).unwrap().is_none());
    assert_eq!(
        s.job(first["id"].as_str().unwrap()).unwrap()["resources"]["swapMiB"],
        64
    );
    assert!(s.job(second["id"].as_str().unwrap()).unwrap()["reason"]
        .as_str()
        .unwrap()
        .contains("lowered budget"));
    s.update_job_evidence(first["id"].as_str().unwrap(), evidence(&first, "succeeded"))
        .unwrap();
    assert_eq!(
        s.reserve_next_job(None, None, None).unwrap().unwrap()["id"],
        second["id"]
    );
}

fn parallel_budget(s: &Store) {
    s.set_job_budget(Resources {
        cpu_millis: 2400,
        memory_mi_b: 768,
        swap_mi_b: 0,
    })
    .unwrap();
}
fn submit_exclusive(s: &Store, id: &str) -> Value {
    let mut request = input(id);
    request.exclusive = true;
    s.create_job(
        Some("a"),
        request,
        json!({"cwd":"/workspace"}),
        machine(),
        json!({"bootId":"boot"}),
    )
    .unwrap()
}

#[test]
fn ordinary_jobs_overlap_but_fifo_exclusive_waits_for_drain_and_blocks_later_work() {
    let (_dir, s) = setup();
    parallel_budget(&s);
    let a = submit(&s, "a");
    let b = submit(&s, "b");
    let exclusive = submit_exclusive(&s, "exclusive");
    let later = submit(&s, "later");
    assert_eq!(a["exclusive"], false);
    assert_eq!(exclusive["reservation"], a["reservation"]);
    assert_eq!(
        s.reserve_next_job(None, None, None).unwrap().unwrap()["id"],
        a["id"]
    );
    assert_eq!(
        s.reserve_next_job(None, None, None).unwrap().unwrap()["id"],
        b["id"]
    );
    s.update_job_evidence(b["id"].as_str().unwrap(), evidence(&b, "unknown"))
        .unwrap();
    assert!(s.reserve_next_job(None, None, None).unwrap().is_none());
    assert!(s.job(exclusive["id"].as_str().unwrap()).unwrap()["reason"]
        .as_str()
        .unwrap()
        .contains("running jobs"));
    assert!(s.job(later["id"].as_str().unwrap()).unwrap()["reason"]
        .as_str()
        .unwrap()
        .contains("earlier exclusive job"));
    s.update_job_evidence(a["id"].as_str().unwrap(), evidence(&a, "succeeded"))
        .unwrap();
    assert!(s.reserve_next_job(None, None, None).unwrap().is_none());
    s.update_job_evidence(b["id"].as_str().unwrap(), evidence(&b, "succeeded"))
        .unwrap();
    assert_eq!(
        s.reserve_next_job(None, None, None).unwrap().unwrap()["id"],
        exclusive["id"]
    );
    let during = submit(&s, "during-exclusive");
    assert_eq!(during["status"], "queued");
    assert!(during["reason"]
        .as_str()
        .unwrap()
        .contains("exclusive job to finish"));
    assert!(s.reserve_next_job(None, None, None).unwrap().is_none());
    let live = s.list_jobs(None, None, None).unwrap()["liveJobs"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(
        live.iter().find(|j| j["id"] == exclusive["id"]).unwrap()["exclusive"],
        true
    );
    assert!(live.iter().filter(|j| j["status"] == "queued").all(|j| {
        j["reason"]
            .as_str()
            .unwrap()
            .contains("exclusive job to finish")
    }));
    s.update_job_evidence(
        exclusive["id"].as_str().unwrap(),
        evidence(&exclusive, "failed"),
    )
    .unwrap();
    assert_eq!(
        s.reserve_next_job(None, None, None).unwrap().unwrap()["id"],
        later["id"]
    );
    assert_eq!(
        s.reserve_next_job(None, None, None).unwrap().unwrap()["id"],
        during["id"]
    );
}

#[test]
fn competing_admission_transactions_cannot_overlap_an_exclusive_reservation() {
    let (_dir, s) = setup();
    parallel_budget(&s);
    let exclusive = submit_exclusive(&s, "exclusive");
    for n in 0..3 {
        submit(&s, &format!("ordinary-{n}"));
    }
    let barrier = Arc::new(Barrier::new(4));
    let threads: Vec<_> = (0..4)
        .map(|_| {
            let s = s.clone();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                s.reserve_next_job(None, None, None).unwrap()
            })
        })
        .collect();
    let admitted: Vec<_> = threads
        .into_iter()
        .filter_map(|t| t.join().unwrap())
        .collect();
    assert_eq!(admitted.len(), 1);
    assert_eq!(admitted[0]["id"], exclusive["id"]);
    assert_eq!(s.job_budget_view(machine()).unwrap()["activeCount"], 1);
}

#[test]
fn cancelling_a_queued_exclusive_removes_its_fifo_barrier_without_stopping_running_jobs() {
    let (_dir, s) = setup();
    parallel_budget(&s);
    let running = submit(&s, "running");
    s.reserve_next_job(None, None, None).unwrap().unwrap();
    let exclusive = submit_exclusive(&s, "queued-exclusive");
    let later = submit(&s, "later");
    assert!(s.reserve_next_job(None, None, None).unwrap().is_none());
    let cancelled = s
        .request_job_cancel(Some("a"), exclusive["id"].as_str().unwrap())
        .unwrap();
    assert_eq!(cancelled["status"], "cancelled");
    assert_eq!(cancelled["reserved"], false);
    assert_eq!(
        s.job(running["id"].as_str().unwrap()).unwrap()["reserved"],
        true
    );
    assert_eq!(
        s.reserve_next_job(None, None, None).unwrap().unwrap()["id"],
        later["id"]
    );
}

#[test]
fn exclusive_cancellation_and_unknown_survive_restart_until_confirmed_terminal_evidence() {
    let (dir, s) = setup();
    parallel_budget(&s);
    let exclusive = submit_exclusive(&s, "exclusive");
    let later = submit(&s, "later");
    s.reserve_next_job(None, None, None).unwrap().unwrap();
    let id = exclusive["id"].as_str().unwrap();
    s.request_job_cancel(Some("a"), id).unwrap();
    assert!(s
        .update_job_evidence(id, evidence(&exclusive, "settling"))
        .is_err());
    assert!(s.reserve_next_job(None, None, None).unwrap().is_none());
    s.update_job_evidence(id, evidence(&exclusive, "unknown"))
        .unwrap();
    drop(s);
    let s = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    let restored = s.job(id).unwrap();
    assert_eq!(restored["exclusive"], true);
    assert_eq!(restored["reserved"], true);
    assert!(restored["cancelRequestedAt"].is_string());
    assert!(s.reserve_next_job(None, None, None).unwrap().is_none());
    let mut stale = evidence(&exclusive, "cancelled");
    stale["attempt"] = json!("wrong-attempt");
    assert!(s.update_job_evidence(id, stale).is_err());
    let terminal = evidence(&exclusive, "cancelled");
    assert!(s.update_job_evidence(id, terminal.clone()).unwrap());
    assert!(!s.update_job_evidence(id, terminal).unwrap());
    assert_eq!(
        s.reserve_next_job(None, None, None).unwrap().unwrap()["id"],
        later["id"]
    );
    let mail = s
        .collaboration_call(Some("a"), "peer_read", json!({}))
        .unwrap();
    let terminal_mail: Vec<_> = mail["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["jobId"] == exclusive["id"] && m["metadata"]["status"] == "cancelled")
        .collect();
    assert_eq!(terminal_mail.len(), 1);
}

#[test]
fn legacy_jobs_and_lost_reply_retries_default_to_ordinary_without_idempotency_conflicts() {
    let (dir, s) = setup();
    let old = submit(&s, "legacy");
    {
        let db = s.db.write().unwrap();
        db.execute(
            "UPDATE local_jobs SET data=json_remove(data,'$.exclusive')",
            [],
        )
        .unwrap();
        db.execute("UPDATE collaboration_requests SET input_json=json_remove(input_json,'$.exclusive') WHERE operation='job_submit'", []).unwrap();
    }
    drop(s);
    let s = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    assert_eq!(
        s.job(old["id"].as_str().unwrap()).unwrap()["exclusive"],
        false
    );
    let retry = submit(&s, "legacy");
    assert_eq!(retry["id"], old["id"]);
    let mut changed = input("legacy");
    changed.exclusive = true;
    assert!(s
        .create_job(Some("a"), changed, json!({}), machine(), json!({}))
        .unwrap_err()
        .to_string()
        .contains("idempotency_conflict"));
    assert_eq!(
        s.reserve_next_job(None, None, None).unwrap().unwrap()["id"],
        old["id"]
    );
}

#[test]
fn concurrent_submissions_reserve_only_one_machine_budget() {
    let (_dir, s) = setup();
    let barrier = Arc::new(Barrier::new(5));
    let threads: Vec<_> = (0..4)
        .map(|n| {
            let s = s.clone();
            let b = barrier.clone();
            std::thread::spawn(move || {
                b.wait();
                submit(&s, &format!("r{n}"));
                s.reserve_next_job(None, None, None).unwrap()
            })
        })
        .collect();
    barrier.wait();
    let jobs: Vec<_> = threads
        .into_iter()
        .filter_map(|t| t.join().unwrap())
        .collect();
    assert_eq!(jobs.len(), 1);
    let budget = s.job_budget_view(machine()).unwrap();
    assert_eq!(budget["activeCount"], 1);
    assert_eq!(budget["queuedCount"], 3);
    assert_eq!(
        budget["reserved"],
        json!({"cpuMillis":600,"memoryMiB":192,"swapMiB":0})
    );
}
#[test]
fn duplicate_submit_returns_one_job_and_different_payload_conflicts() {
    let (_dir, s) = setup();
    let first = submit(&s, "same");
    let again = submit(&s, "same");
    assert_eq!(first["id"], again["id"]);
    let mut different = input("same");
    different.argv = vec!["/usr/bin/false".into()];
    assert!(s
        .create_job(Some("a"), different, json!({}), machine(), json!({}))
        .unwrap_err()
        .to_string()
        .contains("idempotency_conflict"));
    assert_eq!(
        s.list_jobs(None, None, None).unwrap()["jobs"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}
#[test]
fn unknown_keeps_reservation_and_duplicate_observations_do_not_duplicate_mail() {
    let (_dir, s) = setup();
    let job = submit(&s, "first");
    submit(&s, "second");
    s.reserve_next_job(None, None, None).unwrap();
    let id = job["id"].as_str().unwrap();
    assert!(s
        .update_job_evidence(id, evidence(&job, "unknown"))
        .unwrap());
    assert!(!s
        .update_job_evidence(id, evidence(&job, "unknown"))
        .unwrap());
    assert!(s.reserve_next_job(None, None, None).unwrap().is_none());
    assert_eq!(
        s.collaboration_call(Some("a"), "peer_read", json!({}))
            .unwrap()["messages"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let mut failure = evidence(&job, "failed");
    failure["evidence"]["systemd"] = json!({"Result":"oom-kill"});
    s.update_job_evidence(id, failure.clone()).unwrap();
    assert!(!s.update_job_evidence(id, failure).unwrap());
    assert!(s.reserve_next_job(None, None, None).unwrap().is_some());
    let mail = s
        .collaboration_call(Some("a"), "peer_read", json!({}))
        .unwrap();
    assert_eq!(mail["messages"].as_array().unwrap().len(), 2);
    assert_eq!(mail["messages"][0]["metadata"]["status"], "unknown");
    assert_eq!(
        mail["messages"][1]["metadata"],
        json!({"kind":"job","status":"failed","jobId":job["id"],"attempt":job["attempt"],"name":job["name"],"systemdResult":"oom-kill"})
    );
    assert!(mail["messages"]
        .as_array()
        .unwrap()
        .iter()
        .all(|m| m["sender"]["kind"] == "system" && m["priority"] == "normal"));
    assert_eq!(
        s.collaboration_call(None, "task_get", json!({"taskId":"T-1"}))
            .unwrap()["task"]["status"],
        "doing"
    );
}
#[test]
fn cancellation_is_intent_until_evidence_releases_capacity() {
    let (_dir, s) = setup();
    let a = submit(&s, "active");
    let b = submit(&s, "waiting");
    s.reserve_next_job(None, None, None).unwrap();
    let queued = s
        .request_job_cancel(None, b["id"].as_str().unwrap())
        .unwrap();
    assert_eq!(queued["status"], "cancelled");
    assert_eq!(queued["reserved"], false);
    assert!(s
        .request_job_cancel(Some("b"), a["id"].as_str().unwrap())
        .is_err());
    let cancelling = s
        .request_job_cancel(Some("a"), a["id"].as_str().unwrap())
        .unwrap();
    assert_eq!(cancelling["status"], "cancelling");
    assert_eq!(cancelling["reserved"], true);
    let again = s
        .request_job_cancel(Some("a"), a["id"].as_str().unwrap())
        .unwrap();
    assert_eq!(cancelling["cancelRequestedAt"], again["cancelRequestedAt"]);
    s.update_job_evidence(a["id"].as_str().unwrap(), evidence(&a, "cancelled"))
        .unwrap();
    assert_eq!(s.job_budget_view(machine()).unwrap()["activeCount"], 0);
}

#[test]
fn process_limit_evidence_and_reason_survive_restart_with_one_notification() {
    let (dir, s) = setup();
    let job = submit(&s, "process-limit");
    s.reserve_next_job(None, None, None).unwrap();
    let id = job["id"].as_str().unwrap();
    let mut failure = evidence(&job, "failed");
    failure["reason"] = json!("Process/thread limit reached (512 tasks); pids.events max increased by 1 while the command failed");
    failure["evidence"] = json!({"systemd":{"Result":"exit-code","TasksMax":"512"},
        "pids":{"before":{"max":512,"events":{"max":0}},"after":{"max":512,"peak":512,"events":{"max":1}},"source":"worker-exit"}});
    assert!(s.update_job_evidence(id, failure.clone()).unwrap());
    drop(s);
    let s = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    assert_eq!(s.job(id).unwrap()["result"], failure);
    assert!(!s.update_job_evidence(id, failure.clone()).unwrap());
    let mail = s
        .collaboration_call(Some("a"), "peer_read", json!({}))
        .unwrap();
    let messages = mail["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 1);
    assert!(messages[0]["body"]
        .as_str()
        .unwrap()
        .contains(failure["reason"].as_str().unwrap()));
    assert_eq!(messages[0]["metadata"]["systemdResult"], "exit-code");
    assert_eq!(s.job(id).unwrap()["reserved"], false);
}
#[test]
fn impossible_new_requests_rejected_but_lowered_budget_preserves_queued_jobs() {
    let (_dir, s) = setup();
    let mut too_big = input("big");
    too_big.resources.memory_mi_b = 192;
    assert!(s
        .create_job(Some("a"), too_big, json!({}), machine(), json!({}))
        .unwrap_err()
        .to_string()
        .contains("never fit"));
    let queued = submit(&s, "normal");
    s.set_job_budget(Resources {
        cpu_millis: 500,
        memory_mi_b: 128,
        swap_mi_b: 0,
    })
    .unwrap();
    assert!(s.reserve_next_job(None, None, None).unwrap().is_none());
    s.set_job_budget(Resources {
        cpu_millis: 600,
        memory_mi_b: 192,
        swap_mi_b: 0,
    })
    .unwrap();
    assert_eq!(
        s.reserve_next_job(None, None, None).unwrap().unwrap()["id"],
        queued["id"]
    );
    assert_eq!(
        s.list_jobs(None, None, None).unwrap()["jobs"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}
#[test]
fn durable_queue_and_reservation_survive_store_reopen_without_task_mutation() {
    let (dir, s) = setup();
    let a = submit(&s, "active");
    submit(&s, "waiting");
    s.reserve_next_job(None, None, None).unwrap();
    drop(s);
    let reopened = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    assert_eq!(
        reopened.job(a["id"].as_str().unwrap()).unwrap()["status"],
        "starting"
    );
    assert!(reopened.reserve_next_job(None, None, None).unwrap().is_none());
    let mut wrong = evidence(&a, "succeeded");
    wrong["attempt"] = json!("other");
    assert!(reopened
        .update_job_evidence(a["id"].as_str().unwrap(), wrong)
        .is_err());
    reopened
        .update_job_evidence(a["id"].as_str().unwrap(), evidence(&a, "succeeded"))
        .unwrap();
    assert!(reopened.reserve_next_job(None, None, None).unwrap().is_some());
}
#[test]
fn command_contract_bounds_and_tool_schemas_are_explicit() {
    let value = input("one");
    value.validate().unwrap();
    assert_eq!(
        serde_json::to_value(&value.resources).unwrap(),
        json!({"cpuMillis":500,"memoryMiB":128,"swapMiB":0})
    );
    let mut bad = value.clone();
    bad.argv = vec![];
    assert!(bad.validate().is_err());
    let mut bad = value;
    bad.env.insert("BAD=NAME".into(), "value".into());
    assert!(bad.validate().is_err());
    // 17 with job_suggestion (YN-6 S2).
    assert_eq!(tool_definitions().len(), 17);
    assert!(tool_definitions()
        .iter()
        .all(|d| d["inputSchema"]["additionalProperties"] == false));
    let definitions = tool_definitions();
    let submit = definitions
        .iter()
        .find(|d| d["name"] == "job_submit")
        .unwrap();
    assert_eq!(
        submit["inputSchema"]["properties"]["exclusive"]["default"],
        false
    );
    // A task's recorded spend (T-17) is read by task only.
    let cost = definitions.iter().find(|d| d["name"] == "job_cost").unwrap();
    assert_eq!(cost["inputSchema"]["required"], json!(["taskId"]));
    let mut request = serde_json::to_value(input("mode")).unwrap();
    request["exclusive"] = json!("yes");
    assert!(serde_json::from_value::<Submit>(request).is_err());
}

#[test]
fn queued_attempt_binds_boot_at_launch_and_does_not_move_to_a_different_machine() {
    let (_dir, s) = setup();
    let a = submit(&s, "queued-before-reboot");
    let mut host = machine();
    host["bootId"] = json!("new-boot");
    assert!(s
        .reserve_next_job(Some(32), Some(host.clone()), None)
        .unwrap()
        .is_none());
    assert!(s.job(a["id"].as_str().unwrap()).unwrap()["reason"]
        .as_str()
        .unwrap()
        .contains("host memory"));
    let active = s.reserve_next_job(Some(1024), Some(host), None).unwrap().unwrap();
    assert_eq!(active["bootId"], "new-boot");
    s.update_job_evidence(a["id"].as_str().unwrap(), evidence(&a, "succeeded"))
        .unwrap();
    let b = submit(&s, "different-host");
    let mut other = machine();
    other["id"] = json!("local-other");
    other["bootId"] = json!("third");
    assert!(s
        .reserve_next_job(Some(1024), Some(other), None)
        .unwrap()
        .is_none());
    assert_eq!(
        s.job(b["id"].as_str().unwrap()).unwrap()["status"],
        "rejected"
    );
    assert_eq!(s.job_budget_view(machine()).unwrap()["activeCount"], 0);
}

#[cfg(target_os = "linux")]
#[test]
fn host_evidence_and_git_input_guard_regressions() {
    let script = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../acceptance/local-jobs/host_test.py");
    let output = std::process::Command::new("/usr/bin/python3")
        .arg(script)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn live_jobs_remain_visible_beyond_history_pages_and_task_filter_is_canonical() {
    let (_dir, s) = setup();
    let running = submit(&s, "old-active");
    s.reserve_next_job(None, None, None).unwrap().unwrap();
    for n in 0..55 {
        submit(&s, &format!("queued-{n}"));
    }
    let list = s.list_jobs(Some("a"), Some("T-1"), None).unwrap();
    assert_eq!(list["jobs"].as_array().unwrap().len(), 50);
    assert_eq!(list["hasMore"], true);
    assert_eq!(list["liveJobs"].as_array().unwrap().len(), 56);
    assert_eq!(list["liveJobs"][0]["id"], running["id"]);
    assert_eq!(
        s.list_jobs(Some("b"), None, None).unwrap()["liveJobs"],
        json!([])
    );
}

#[test]
fn offline_completion_uses_machine_timestamps_instead_of_recovery_time() {
    let (_dir, s) = setup();
    let job = submit(&s, "offline-clock");
    s.reserve_next_job(None, None, None).unwrap().unwrap();
    let mut saved = evidence(&job, "succeeded");
    saved["started"] = json!({"at":1700000000.0});
    saved["finishedAtUnix"] = json!(1700000010.0);
    s.update_job_evidence(job["id"].as_str().unwrap(), saved)
        .unwrap();
    let job = s.job(job["id"].as_str().unwrap()).unwrap();
    let start = chrono::DateTime::parse_from_rfc3339(job["startedAt"].as_str().unwrap()).unwrap();
    let end = chrono::DateTime::parse_from_rfc3339(job["finishedAt"].as_str().unwrap()).unwrap();
    assert_eq!((end - start).num_seconds(), 10);
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn concurrent_helper_preparation_never_exposes_partial_script() {
    let dir = tempfile::tempdir().unwrap();
    let (a, b, c) = tokio::join!(
        host::helper(dir.path()),
        host::helper(dir.path()),
        host::helper(dir.path())
    );
    let a = a.unwrap();
    assert_eq!(a, b.unwrap());
    assert_eq!(a, c.unwrap());
    assert_eq!(std::fs::read(a).unwrap(), include_bytes!("host.py"));
}

#[test]
fn live_counts_follow_each_agents_unfinished_jobs_only() {
    let (_dir, s) = setup();
    let counts = |s: &Store| s.live_job_counts().unwrap()["agents"].clone();
    assert_eq!(counts(&s), json!({}));
    let first = submit(&s, "first");
    let second = submit(&s, "second");
    let other = s
        .create_job(
            Some("b"),
            input("other"),
            json!({"cwd":"/workspace"}),
            machine(),
            json!({"bootId":"boot"}),
        )
        .unwrap();
    // The oldest unfinished Job whose outcome is known names the wait (YN-51).
    assert_eq!(
        counts(&s),
        json!({"a":{"active":2,"unknown":0,"name":"Small job"},"b":{"active":1,"unknown":0,"name":"Small job"}})
    );
    // Starting, running and finishing: only the finished one drops out.
    let started = s.reserve_next_job(None, None, None).unwrap().unwrap();
    assert_eq!(started["id"], first["id"]);
    assert_eq!(counts(&s)["a"]["active"], 2);
    s.update_job_evidence(first["id"].as_str().unwrap(), evidence(&started, "running"))
        .unwrap();
    s.update_job_evidence(first["id"].as_str().unwrap(), evidence(&started, "succeeded"))
        .unwrap();
    assert_eq!(counts(&s)["a"], json!({"active":1,"unknown":0,"name":"Small job"}));
    // Cancelling a queued job ends it at once; Agent b has nothing left.
    s.request_job_cancel(Some("b"), other["id"].as_str().unwrap())
        .unwrap();
    assert_eq!(counts(&s), json!({"a":{"active":1,"unknown":0,"name":"Small job"}}));
    // An unknown outcome still holds its reservation: unfinished, counted apart.
    let started = s.reserve_next_job(None, None, None).unwrap().unwrap();
    assert_eq!(started["id"], second["id"]);
    s.job_unknown(second["id"].as_str().unwrap(), "process state could not be confirmed")
        .unwrap();
    // Its only Job's outcome is unknown: nothing it is waiting on to name.
    assert_eq!(counts(&s), json!({"a":{"active":1,"unknown":1}}));
    // A newer Job is named only while no older one is unfinished.
    let mut later = input("later");
    later.name = "web-tests".into();
    s.create_job(Some("a"), later, json!({"cwd":"/workspace"}), machine(), json!({"bootId":"boot"})).unwrap();
    assert_eq!(counts(&s), json!({"a":{"active":2,"unknown":1,"name":"web-tests"}}));
}

// T-95: free space where jobs write, and launches that never started.

fn sample(path: &str, role: &'static str, device: u64, total_gib: u64, free_gib: u64) -> disk::Sample {
    disk::Sample {
        path: path.into(),
        role,
        device: Some(device),
        total: Some(total_gib * disk::GIB),
        available: Some(free_gib * disk::GIB),
        error: None,
        permanent: false,
    }
}

#[test]
fn the_disk_reserve_has_a_bounded_default_and_names_the_filesystem_that_is_short() {
    // 10 GiB by default, a tenth of a filesystem under 100 GiB, or the setting.
    assert_eq!(disk::reserve_bytes(1500 * disk::GIB, None), 10 * disk::GIB);
    assert_eq!(disk::reserve_bytes(50 * disk::GIB, None), 5 * disk::GIB);
    assert_eq!(disk::reserve_bytes(50 * disk::GIB, Some(30)), 30 * disk::GIB);
    let at = "2026-10-17T10:21:00Z";
    let data = sample("/data", disk::DATA, 1, 1500, 107);
    let work = sample("/work", disk::WORKDIR, 2, 500, 40);
    assert_eq!(disk::verdict(&[data.clone(), work.clone()], None, at), disk::Verdict::Start);
    // Each path on its own filesystem: a roomy data disk never stands in for a full working one.
    let full = sample("/work", disk::WORKDIR, 2, 500, 3);
    let disk::Verdict::Wait(reason) = disk::verdict(&[data.clone(), full.clone()], None, at) else { panic!("a short disk waits") };
    assert!(reason.contains("working directory /work has 3.0 GiB free; new jobs start at 10.0 GiB or more (read 2026-10-17T10:21:00Z)"), "{reason}");
    assert!(reason.contains("Running jobs are not stopped and nothing is deleted"), "{reason}");
    assert!(matches!(disk::verdict(&[data.clone(), work.clone()], Some(50), at),
        disk::Verdict::Wait(r) if r.contains("working directory /work has 40.0 GiB free; new jobs start at 50.0 GiB")));
    // A read that may work later is unknown, and the job waits for it, saying so.
    let unreadable = disk::Sample { error: Some("no answer within 5 seconds".into()), device: None, total: None, available: None, ..work.clone() };
    let disk::Verdict::Wait(reason) = disk::verdict(&[data.clone(), unreadable.clone()], None, at) else { panic!("waits") };
    assert!(reason.contains("free space of its working directory /work could not be read (no answer within 5 seconds)"), "{reason}");
    // Core's own data folder unreadable, for whatever reason: every job waits.
    let data_gone = disk::Sample { error: Some("Permission denied (os error 13)".into()), permanent: true, device: None, total: None, available: None, ..data.clone() };
    assert!(matches!(disk::verdict(&[data_gone, work.clone()], None, at), disk::Verdict::Wait(r) if r.contains("Core data and job records /data could not be read")));
    // Its own working directory missing: that job is not started, so it never holds the queue.
    let missing = disk::Sample { error: Some("No such file or directory (os error 2)".into()), permanent: true, device: None, total: None, available: None, ..work.clone() };
    assert_eq!(disk::verdict(&[data.clone(), missing], None, at), disk::Verdict::Reject(
        "Not started: its working directory /work cannot be used (No such file or directory (os error 2)). No process was created; submit again with a working directory that exists.".into()));
    // The panel shows each filesystem once, with every path read on it.
    let same = sample("/data/jobs-cwd", disk::WORKDIR, 1, 1500, 107);
    let view = disk::view(&[data, same, full, unreadable], None, at);
    let volumes = view["volumes"].as_array().unwrap();
    assert_eq!(volumes.len(), 3, "{view}");
    assert_eq!(volumes[0]["paths"].as_array().unwrap().len(), 2);
    assert_eq!((volumes[0]["low"].clone(), volumes[1]["low"].clone(), volumes[2]["low"].clone()), (json!(false), json!(true), Value::Null));
    assert_eq!(volumes[2]["error"], "no answer within 5 seconds");
    assert_eq!((view["reserveGiB"].clone(), view["observedAt"].clone()), (Value::Null, json!(at)));
    assert!(view["scope"].as_str().unwrap().contains("not a quota"));
}

#[tokio::test]
async fn real_reads_report_this_filesystem_and_a_missing_path_as_unknown() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("inner")).unwrap();
    let a = disk::sample(dir.path().to_string_lossy().into(), disk::DATA).await;
    let b = disk::sample(dir.path().join("inner").to_string_lossy().into(), disk::WORKDIR).await;
    assert!(a.error.is_none() && a.total.unwrap() > 0 && a.available.unwrap() <= a.total.unwrap(), "{a:?}");
    assert_eq!(a.device, b.device, "one filesystem, one device");
    let gone = disk::sample(dir.path().join("gone").to_string_lossy().into(), disk::WORKDIR).await;
    assert!(gone.device.is_none() && gone.permanent && gone.error.as_deref().is_some_and(|e| e.contains("No such file")), "{gone:?}");
    let file = dir.path().join("file");
    std::fs::write(&file, "").unwrap();
    let not_dir = disk::sample(file.join("x").to_string_lossy().into(), disk::WORKDIR).await;
    assert!(not_dir.permanent, "{not_dir:?}");
}

/// Review 39a920d7: a read that timed out keeps its blocking thread, so a
/// mount that stops answering must not get a new one on every pass.
#[tokio::test]
async fn a_hung_mount_is_read_once_until_it_answers() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().to_string_lossy().into_owned();
    let held = disk::Held::on(&path);
    let first = disk::sample(path.clone(), disk::WORKDIR).await;
    let mut later = Vec::new();
    for _ in 0..3 {
        later.push(disk::sample(path.clone(), disk::WORKDIR).await);
    }
    assert_eq!(held.entered(), 1, "reads started on the hung path");
    assert_eq!(first.error.as_deref(), Some("no answer within 5 seconds"));
    assert!(!first.permanent, "unknown, not unusable: the job waits");
    for again in &later {
        assert_eq!(again.error.as_deref(), Some("its last read has not answered yet"), "{again:?}");
        assert!(!again.permanent && again.device.is_none());
    }
    // Once the filesystem answers, the path is read again.
    drop(held);
    let mut back = disk::sample(path.clone(), disk::WORKDIR).await;
    for _ in 0..100 {
        if back.error.is_none() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
        back = disk::sample(path.clone(), disk::WORKDIR).await;
    }
    assert!(back.error.is_none() && back.available.is_some(), "{back:?}");
}

#[tokio::test]
async fn callers_reading_a_path_together_share_one_read() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().to_string_lossy().into_owned();
    let held = disk::Held::on(&path);
    // The queue and the Jobs panel read Core's data folder at the same time:
    // one read, one answer for both, and neither is told it is unknown.
    let (a, b, ()) = tokio::join!(
        disk::sample(path.clone(), disk::DATA),
        disk::sample(path.clone(), disk::DATA),
        async {
            tokio::time::sleep(Duration::from_millis(200)).await;
            held.release();
        },
    );
    assert_eq!(held.entered(), 1, "reads started");
    assert!(a.error.is_none() && a.available.is_some(), "{a:?}");
    assert_eq!(a, b);
}

#[tokio::test]
async fn at_most_a_fixed_number_of_unanswered_reads_are_out() {
    let reads = disk::Reads::new(2, Duration::from_millis(100));
    let dir = tempfile::tempdir().unwrap();
    let paths: Vec<String> = ["a", "b", "c"]
        .iter()
        .map(|name| {
            std::fs::create_dir(dir.path().join(name)).unwrap();
            dir.path().join(name).to_string_lossy().into_owned()
        })
        .collect();
    let held: Vec<_> = paths.iter().map(|path| disk::Held::on(path)).collect();
    for path in &paths[..2] {
        let stuck = reads.sample(path.clone(), disk::WORKDIR).await;
        assert_eq!(stuck.error.as_deref(), Some("no answer within 0.1 seconds"));
    }
    let third = reads.sample(paths[2].clone(), disk::WORKDIR).await;
    assert_eq!(third.error.as_deref(), Some("2 earlier reads have not answered yet"));
    assert!(!third.permanent, "unknown, so the job waits");
    assert_eq!(held.iter().map(disk::Held::entered).collect::<Vec<_>>(), [1, 1, 0], "threads used");
    // Once the stuck reads return, there is room again.
    drop(held);
    let mut after = reads.sample(paths[2].clone(), disk::WORKDIR).await;
    for _ in 0..100 {
        if after.error.is_none() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
        after = reads.sample(paths[2].clone(), disk::WORKDIR).await;
    }
    assert!(after.error.is_none() && after.available.is_some(), "{after:?}");
}

#[test]
fn a_low_disk_queue_head_waits_with_its_reason_and_starts_once_space_returns() {
    let (_dir, s) = setup();
    parallel_budget(&s);
    let running = submit(&s, "running");
    assert_eq!(s.reserve_next_job(None, None, None).unwrap().unwrap()["id"], running["id"]);
    s.update_job_evidence(running["id"].as_str().unwrap(), evidence(&running, "running")).unwrap();
    let next = submit(&s, "next");
    let id = next["id"].as_str().unwrap().to_owned();
    let low = super::DiskCheck { job_id: id.clone(), verdict: disk::Verdict::Wait("Waiting for disk space: test reason".into()) };
    assert!(s.reserve_next_job(None, None, Some(std::slice::from_ref(&low))).unwrap().is_none());
    let waiting = s.job(&id).unwrap();
    assert_eq!((waiting["status"].clone(), waiting["reserved"].clone(), waiting["reason"].clone()),
        (json!("queued"), json!(false), json!("Waiting for disk space: test reason")));
    // The running job is untouched.
    assert_eq!(s.job(running["id"].as_str().unwrap()).unwrap()["status"], "running");
    // A verdict read for another head changes nothing.
    let other = super::DiskCheck { job_id: "another".into(), verdict: disk::Verdict::Start };
    assert!(s.reserve_next_job(None, None, Some(std::slice::from_ref(&other))).unwrap().is_none());
    assert_eq!(s.job(&id).unwrap()["status"], "queued");
    // The panel reads the working directory of every live job.
    assert_eq!(s.live_job_cwds().unwrap(), ["/workspace"]);
    // Space is back: the same job starts, once.
    let ok = super::DiskCheck { job_id: id.clone(), verdict: disk::Verdict::Start };
    assert_eq!(s.reserve_next_job(None, None, Some(std::slice::from_ref(&ok))).unwrap().unwrap()["id"], json!(id));
    assert!(s.reserve_next_job(None, None, Some(std::slice::from_ref(&ok))).unwrap().is_none());
}

#[test]
fn the_disk_reserve_setting_is_bounded_kept_and_can_return_to_the_default() {
    let (dir, s) = setup();
    assert_eq!(s.job_disk_reserve().unwrap(), None);
    assert!(s.set_job_disk_reserve(Some(0)).unwrap_err().to_string().contains("1–1024 GiB"));
    assert!(s.set_job_disk_reserve(Some(2000)).is_err());
    assert_eq!(s.set_job_disk_reserve(Some(30)).unwrap(), Some(30));
    drop(s);
    let s = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    assert_eq!(s.job_disk_reserve().unwrap(), Some(30));
    assert_eq!(s.set_job_disk_reserve(None).unwrap(), None);
    assert_eq!(s.job_disk_reserve().unwrap(), None);
}

/// T-55: how many of this host's own Jobs run at once is the user's, 1–16,
/// kept beside the budget. A save without it leaves it, null returns it to
/// the default, and the route's body reads it that way.
#[test]
fn max_active_is_bounded_kept_and_can_return_to_the_default() {
    let (dir, s) = setup();
    let budget = Resources { cpu_millis: 600, memory_mi_b: 192, swap_mi_b: 0 };
    let slots = |s: &Store| {
        let view = s.job_budget_view(machine()).unwrap();
        (view["maxActive"].clone(), view["maxActiveSet"].clone())
    };
    assert_eq!(slots(&s), (json!(4), json!(false)), "four unless the user saved another");
    let view = s.job_budget_view(machine()).unwrap();
    assert_eq!((view["maxActiveDefault"].clone(), view["maxActiveBounds"].clone()), (json!(4), json!({"minimum":1,"maximum":16})));
    for refused in [0, 17] {
        let error = s.set_job_budget_with(budget.clone(), Some(Some(refused))).err().map(|e| e.to_string());
        assert_eq!(error.as_deref(), Some("maxActive must be 1–16, or null for the default (4)"), "{refused} is refused");
    }
    assert_eq!(slots(&s), (json!(4), json!(false)), "a refused save changes nothing");
    assert_eq!(s.set_job_budget_with(budget.clone(), Some(Some(6))).unwrap(), json!(budget), "the save answers with the budget, as before");
    drop(s);
    let s = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    assert_eq!(slots(&s), (json!(6), json!(true)), "the view says the saved number, kept across a reopen");
    s.set_job_budget(budget.clone()).unwrap();
    assert_eq!(slots(&s), (json!(6), json!(true)), "a budget save without maxActive leaves it");
    s.set_job_budget_with(budget, Some(None)).unwrap();
    assert_eq!(slots(&s), (json!(4), json!(false)), "null returns it to the default");

    // POST /api/jobs/budget's body, as the route reads it.
    let body = |extra: Value| {
        let mut value = json!({"cpuMillis":600,"memoryMiB":192,"swapMiB":0});
        value.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        serde_json::from_value::<BudgetSave>(value).map(|b| b.max_active)
    };
    assert_eq!(body(json!({})).unwrap(), None, "a body without maxActive leaves it");
    assert_eq!(body(json!({"maxActive":null})).unwrap(), Some(None), "null asks for the default");
    assert_eq!(body(json!({"maxActive":8})).unwrap(), Some(Some(8)));
    assert!(body(json!({"maxJobs":8})).is_err(), "an unknown field is refused, as before");
}

/// The 2026-10-17 incident (T-32 Job 159e79c0): the disk filled while the
/// launch record was written. Before, the job stayed "unknown", held its
/// reservation, and later read "Core stopped". Now it is not started, for
/// certain: rejected with the real error, reservation released, one notice.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_launch_record_that_hits_a_full_disk_is_not_started_and_releases_its_reservation() {
    let (dir, s) = setup();
    let data = dir.path().join("core-data");
    let job = submit(&s, "enospc");
    let id = job["id"].as_str().unwrap().to_owned();
    let reserved = s.reserve_next_job(None, None, None).unwrap().unwrap();
    host::FULL_DISK.lock().unwrap().push(data.join("jobs").join(&id));
    let error = match host::launch(&data, &reserved).await {
        Err(host::LaunchError::NotStarted(error)) => error,
        other => panic!("expected not started, got {other:?}"),
    };
    host::FULL_DISK.lock().unwrap().retain(|p| !p.starts_with(&data));
    assert!(!host::dispatched(&data, &reserved).await.unwrap(), "systemd-run was never reached");
    let reason = not_started_reason(&error);
    assert!(reason.starts_with("Not started: Could not prepare its launch record in "), "{reason}");
    assert!(reason.contains("No space left on device (os error 28). The disk holding Core's data folder is full. No process was created and the reservation is released"), "{reason}");
    assert!(s.job_not_started(&id, &reason).unwrap());
    let after = s.job(&id).unwrap();
    assert_eq!((after["status"].clone(), after["reserved"].clone()), (json!("rejected"), json!(false)));
    assert!(after["finishedAt"].is_string() && after["notifications"]["rejected"].is_string());
    assert!(!after["reason"].as_str().unwrap().contains("Core stopped"));
    // Seen twice, still one notice; the queue goes on.
    assert!(!s.job_not_started(&id, &reason).unwrap());
    let next = submit(&s, "after-enospc");
    assert_eq!(s.reserve_next_job(None, None, None).unwrap().unwrap()["id"], next["id"]);
    // An explicit retry is a new requestId; the old one still names the rejected job.
    assert_eq!(s.previous_job(Some("a"), &input("enospc")).unwrap().unwrap()["id"], json!(id));
}

/// A stand-in host helper: answers each mode with the job folder's
/// `answer-<mode>.json`.
const ANSWERING_HELPER: &str = r#"import pathlib, sys
spec = pathlib.Path(sys.argv[2])
answer = spec.parent / ('answer-' + sys.argv[1] + '.json')
print(answer.read_text() if answer.exists() else '{}')
"#;

/// Test-only host stand-ins for one data folder, removed when dropped.
struct StandIns(std::path::PathBuf);
impl Drop for StandIns {
    fn drop(&mut self) {
        host::HELPERS.lock().unwrap().retain(|(dir, _)| *dir != self.0);
        host::SYSTEMD_RUN.lock().unwrap().retain(|(dir, _)| *dir != self.0);
    }
}
fn answering_helper(dir: &std::path::Path, data: &std::path::Path) -> StandIns {
    let stub = dir.join("answering-helper.py");
    std::fs::write(&stub, ANSWERING_HELPER).unwrap();
    host::HELPERS.lock().unwrap().push((data.to_owned(), stub));
    StandIns(data.to_owned())
}

/// YN-174, the 2026-11-14 incident: every new local Job's wrapper failed
/// before its start receipt (its cgroup had lost the memory controller), and
/// each stayed unknown, holding its reservation until cancelled by hand. The
/// host now settles such an attempt as not started (host_test.py, the
/// wrapper's record bound to the ended unit); Core frees its reservation,
/// tells its Agent once, and the next Job starts. What the host cannot
/// settle stays unknown and keeps its slot.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_wrapper_that_failed_before_creating_the_command_frees_its_slot_for_the_next_job() {
    let (dir, s) = setup();
    let data = dir.path().join("core-data");
    let _stand_ins = answering_helper(dir.path(), &data);
    let job = submit(&s, "cgroup-lost");
    let id = job["id"].as_str().unwrap().to_owned();
    let reserved = s.reserve_next_job(None, None, None).unwrap().unwrap();
    assert_eq!(reserved["id"], job["id"]);
    let next = submit(&s, "after-cgroup-lost");
    assert!(s.reserve_next_job(None, None, None).unwrap().is_none(), "the budget holds one of them at a time");
    // Dispatched: its folder as host::launch leaves it for systemd-run.
    let folder = host::folder(&data, &reserved).unwrap();
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("spec.json"), reserved.to_string()).unwrap();
    std::fs::write(folder.join("dispatched.json"), "{}").unwrap();
    let answer = |value: Value| std::fs::write(folder.join("answer-reconcile.json"), value.to_string()).unwrap();

    // Nothing binds the ended unit to this attempt: unknown, its slot held.
    answer(json!({"status":"unresolved","systemd":{"ActiveState":"failed","SubState":"failed","MainPID":"0"},
        "supervisor":{"ActiveState":"inactive"},"started":null,"command":null}));
    let seen = host::observe(&data, &reserved).await.unwrap().unwrap();
    assert_eq!(seen["status"], "unknown");
    assert!(s.update_job_evidence(&id, seen).unwrap());
    let held = s.job(&id).unwrap();
    assert_eq!((held["status"].clone(), held["reserved"].clone()), (json!("unknown"), json!(true)));
    assert!(s.reserve_next_job(None, None, None).unwrap().is_none(), "an attempt that may run keeps its slot");

    // The host's outcome once the wrapper's record binds it: not started.
    let reason = "Not started: the Job's wrapper stopped at its prepare step, before creating the command: RuntimeError: This Job's \
        cgroup has no memory controller (it has: cpu pids): the slice above it no longer delegates it (cgroup.subtree_control), so its \
        limits cannot be held. No process of the command was created and the reservation is released; submit again with a new \
        requestId once the cause is fixed";
    answer(json!({"jobId":reserved["id"],"attempt":reserved["attempt"],"status":"rejected","reason":reason,"finishedAtUnix":1.8e9,
        "started":null,"evidence":{"systemd":{"Result":"exit-code","ExecMainCode":"1","ExecMainStatus":"1"},
            "notLaunched":{"attempt":reserved["attempt"],"stage":"prepare","invocationId":"invocation"}}}));
    let seen = host::observe(&data, &reserved).await.unwrap().unwrap();
    assert!(s.update_job_evidence(&id, seen.clone()).unwrap());
    let after = s.job(&id).unwrap();
    assert_eq!((after["status"].clone(), after["reserved"].clone(), after["reason"].clone()), (json!("rejected"), json!(false), json!(reason)));
    assert!(after["finishedAt"].is_string() && after["notifications"]["rejected"].is_string(), "its Agent is told");
    assert!(!s.update_job_evidence(&id, seen).unwrap(), "seen again: nothing changes, no second mail");
    assert_eq!(s.reserve_next_job(None, None, None).unwrap().unwrap()["id"], next["id"], "the next Job starts");
}

/// YN-174: a systemd-run that could not even be created asked systemd for
/// nothing, so nothing was started, for certain. One that ran and failed may
/// have started the unit: unconfirmed, as before.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn systemd_run_that_could_not_be_created_is_not_started_and_one_that_failed_is_unconfirmed() {
    let (dir, s) = setup();
    let data = dir.path().join("core-data");
    let _stand_ins = answering_helper(dir.path(), &data);
    host::SYSTEMD_RUN.lock().unwrap().push((data.clone(), dir.path().join("no-such-systemd-run")));
    let job = submit(&s, "no-systemd-run");
    let id = job["id"].as_str().unwrap().to_owned();
    let reserved = s.reserve_next_job(None, None, None).unwrap().unwrap();
    let error = match host::launch(&data, &reserved).await {
        Err(host::LaunchError::NotStarted(error)) => error,
        other => panic!("expected not started, got {other:?}"),
    };
    assert!(host::dispatched(&data, &reserved).await.unwrap(), "its launch record was written first");
    let reason = not_started_reason(&error);
    assert!(reason.starts_with("Not started: systemd-run could not be started: No such file or directory (os error 2)."), "{reason}");
    assert!(reason.contains("No process was created and the reservation is released"), "{reason}");
    assert!(s.job_not_started(&id, &reason).unwrap());
    let after = s.job(&id).unwrap();
    assert_eq!((after["status"].clone(), after["reserved"].clone()), (json!("rejected"), json!(false)));

    host::SYSTEMD_RUN.lock().unwrap().retain(|(dir, _)| *dir != data);
    host::SYSTEMD_RUN.lock().unwrap().push((data.clone(), "/usr/bin/false".into()));
    submit(&s, "systemd-run-fails");
    let reserved = s.reserve_next_job(None, None, None).unwrap().unwrap();
    assert!(matches!(host::launch(&data, &reserved).await, Err(host::LaunchError::Unconfirmed(_))), "it ran: the unit may exist");
}

#[tokio::test]
async fn an_attempt_never_dispatched_is_resolved_as_not_started_not_held_as_unknown() {
    let (dir, s) = setup();
    let data = dir.path().join("core-data");
    // Core stopped between reservation and dispatch: no launch marker.
    let job = submit(&s, "never-dispatched");
    let reserved = s.reserve_next_job(None, None, None).unwrap().unwrap();
    let seen = host::observe(&data, &reserved).await.unwrap().unwrap();
    assert_eq!(seen["status"], "rejected");
    assert!(seen["reason"].as_str().unwrap().contains("never dispatched (no launch marker in its job folder), so no process was created"));
    assert!(s.update_job_evidence(job["id"].as_str().unwrap(), seen).unwrap());
    assert_eq!(s.job(job["id"].as_str().unwrap()).unwrap()["reserved"], false);
    // Cancelled before dispatch: cancelled, nothing to stop.
    let cancelled = submit(&s, "cancel-before-dispatch");
    s.reserve_next_job(None, None, None).unwrap().unwrap();
    let pending = s.request_job_cancel(Some("a"), cancelled["id"].as_str().unwrap()).unwrap();
    let seen = host::observe(&data, &pending).await.unwrap().unwrap();
    assert_eq!(seen["status"], "cancelled");
    assert!(s.update_job_evidence(cancelled["id"].as_str().unwrap(), seen).unwrap());
    assert_eq!(s.job(cancelled["id"].as_str().unwrap()).unwrap()["reserved"], false);
    // A dispatched attempt is never called "not started": a second launch is unconfirmed.
    let dispatched = submit(&s, "dispatched");
    let reserved = s.reserve_next_job(None, None, None).unwrap().unwrap();
    let folder = data.join("jobs").join(dispatched["id"].as_str().unwrap());
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("dispatched.json"), "{}").unwrap();
    assert!(matches!(host::launch(&data, &reserved).await, Err(host::LaunchError::Unconfirmed(_))));
}

/// Review 2d5d892c: a queued job whose own working directory cannot be used
/// must not hold every later job; it is not started, and the next one goes.
#[test]
fn a_job_whose_working_directory_is_gone_is_not_started_and_the_queue_goes_on() {
    let (_dir, s) = setup();
    let gone = submit(&s, "gone");
    let next = submit(&s, "next");
    let id = gone["id"].as_str().unwrap().to_owned();
    let reject = super::DiskCheck { job_id: id.clone(), verdict: disk::Verdict::Reject("Not started: its working directory /workspace cannot be used (No such file or directory (os error 2)). No process was created; submit again with a working directory that exists.".into()) };
    assert!(s.reserve_next_job(None, None, Some(std::slice::from_ref(&reject))).unwrap().is_none());
    let rejected = s.job(&id).unwrap();
    assert_eq!((rejected["status"].clone(), rejected["reserved"].clone()), (json!("rejected"), json!(false)));
    assert!(rejected["reason"].as_str().unwrap().starts_with("Not started: its working directory"));
    assert!(rejected["finishedAt"].is_string() && rejected["notifications"]["rejected"].is_string());
    let go = super::DiskCheck { job_id: next["id"].as_str().unwrap().into(), verdict: disk::Verdict::Start };
    assert_eq!(s.reserve_next_job(None, None, Some(std::slice::from_ref(&go))).unwrap().unwrap()["id"], next["id"]);
}

/// An Agent running on a remote machine submits like any other (T-108): a Job
/// without machineId belongs to this Core's host, and its record names the
/// machine the Agent runs on, apart from where the Job runs.
#[test]
fn an_agent_on_a_remote_machine_submits_jobs_for_the_core_host() {
    let (_dir, s) = setup();
    let agent: AgentDetail = serde_json::from_value(json!({"agent":{"id":"r","name":"r","cwd":"/home/someone/work","model":"test","color":"sage","status":"idle","createdAt":"now","updatedAt":"now","unreadCount":0,"pendingCount":0,"lastSeq":0,"reviewedSeq":0,
        "remote":{"machine":{"id":"m1","name":"lab box","target":"lab-box","codex":"codex","defaultCwd":"/home/someone/work"},"runtime":null}},"turns":[],"pending":[],"artifacts":[]})).unwrap();
    s.insert(&agent).unwrap();
    let job = s
        .create_job(Some("r"), input("from-remote-agent"), json!({"cwd":"/workspace"}), machine(), json!({"bootId":"boot"}))
        .unwrap();
    assert_eq!(job["agentId"], "r");
    assert_eq!(job["agentMachine"], json!({"id":"m1","name":"lab box"}), "{job}");
    assert!(job["executor"].is_null(), "{job}");
    assert_eq!(job["machine"]["id"], "local-test");
    assert!(submit(&s, "from-local-agent")["agentMachine"].is_null());
}

#[test]
fn machine_id_local_and_a_local_agents_agent_are_this_host_and_the_target_says_so() {
    let (_dir, s) = setup();
    let named = |id: &str, name: &str| -> Submit {
        let mut sent = input(id);
        sent.machine_id = Some(name.into());
        sent.outputs = vec!["out.txt".into()];
        sent
    };
    for (id, name) in [("here-agent", "agent"), ("here-local", "local")] {
        let sent = named(id, name);
        // Host-only features are not refused for a name that may be this host...
        sent.validate().unwrap();
        let resolved = s.resolve_machine(Some("a"), sent.clone(), false).unwrap();
        assert_eq!(resolved.machine_id, None, "{name}");
        // ...and hold, now that it is.
        resolved.validate().unwrap();
        let job = s.create_job(Some("a"), resolved, json!({"cwd":"/workspace"}), machine(), json!({"bootId":"boot"})).unwrap();
        assert_eq!(job["target"], json!({"requested":name,"kind":"local","machineId":"local","machineName":"test"}));
        assert!(job["machineId"].is_null() && job["executor"].is_null(), "{job}");
        assert_eq!(s.previous_job(Some("a"), &sent).unwrap().unwrap()["id"], job["id"], "retried as sent");
    }
    // Named nothing: this host, as before, and the target says that too.
    let job = submit(&s, "unnamed");
    assert_eq!(job["target"], json!({"requested":null,"kind":"local","machineId":"local","machineName":"test"}));
}

/// T-29: inputs past the guard's bounds refuse the snapshot job_submit and
/// each run's stage take at submit with one sentence: which file, how big,
/// which limit, and whether guardGit counted it. No traceback, and no path of
/// the helper in Core's data folder. Other helper failures read as before.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn inputs_past_the_guard_are_refused_naming_the_file_its_size_and_the_limit() {
    async fn refused(helper: &std::path::Path, request: Value) -> String {
        host::invoke(helper, "snapshot", None, Some(request)).await.unwrap_err().to_string()
    }
    let dir = tempfile::tempdir().unwrap();
    let helper = host::helper(&dir.path().join("data")).await.unwrap();
    let work = dir.path().join("work");
    std::fs::create_dir(&work).unwrap();
    // Sparse files: their size is what the guard reads first.
    let sized = |name: &str, bytes: u64| std::fs::File::create(work.join(name)).unwrap().set_len(bytes).unwrap();
    let cwd = work.to_string_lossy().into_owned();
    let clean = |error: &str| {
        let helper = helper.to_string_lossy();
        assert!(!error.contains("Traceback") && !error.contains(&*helper) && !error.contains("host-"), "{error}");
    };

    sized("small.txt", 10);
    let ok = host::invoke(&helper, "snapshot", None, Some(json!({"cwd":cwd,"inputs":["small.txt"],"guardGit":false}))).await.unwrap();
    assert_eq!(ok["files"][0]["path"], work.join("small.txt").to_string_lossy().as_ref());

    sized("big.bin", 3 * 1024 * 1024);
    let one = refused(&helper, json!({"cwd":cwd,"inputs":["small.txt","big.bin"],"guardGit":false})).await;
    assert_eq!(one, "Input guard refused these inputs: big.bin is 3145728 bytes, over the 2 MiB per-file limit: guarded inputs \
        are at most 2 MiB each and 16 MiB together, and large data is not snapshotted.");
    clean(&one);

    let parts: Vec<String> = (0..9).map(|i| format!("part{i}.bin")).collect();
    for part in &parts {
        sized(part, 2 * 1024 * 1024);
    }
    let all = refused(&helper, json!({"cwd":cwd,"inputs":parts,"guardGit":false})).await;
    assert_eq!(all, "Input guard refused these inputs: guarded inputs reach 18874368 bytes with part8.bin, over the 16 MiB total \
        limit: guarded inputs are at most 2 MiB each and 16 MiB together, and large data is not snapshotted.");
    clean(&all);

    // A changed tracked file guardGit adds counts too, and the refusal says so.
    let repo = dir.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    let git = |args: &[&str]| {
        let done = std::process::Command::new("git").arg("-C").arg(&repo).args(["-c", "user.name=Lab", "-c", "user.email=lab@example.invalid"])
            .args(args).output().unwrap();
        assert!(done.status.success(), "{}", String::from_utf8_lossy(&done.stderr));
    };
    git(&["init", "-q"]);
    std::fs::write(repo.join("model.txt"), "small").unwrap();
    git(&["add", "model.txt"]);
    git(&["commit", "-qm", "fixture"]);
    std::fs::File::create(repo.join("model.txt")).unwrap().set_len(3 * 1024 * 1024).unwrap();
    let tracked = refused(&helper, json!({"cwd":repo.to_string_lossy(),"guardGit":true})).await;
    assert_eq!(tracked, "Input guard refused these inputs: model.txt is 3145728 bytes, over the 2 MiB per-file limit: guarded \
        inputs are at most 2 MiB each and 16 MiB together, and large data is not snapshotted. It is a changed tracked Git file, \
        guarded because guardGit is true: commit it, or submit with guardGit=false and list the inputs the command reads.");
    clean(&tracked);

    // A working directory this machine lacks is said in one sentence, as an
    // SSH machine or Windows says it, never as the helper's traceback (YN-248 ⑥).
    let missing = dir.path().join("gone");
    let gone = refused(&helper, json!({"cwd":missing.to_string_lossy(),"guardGit":false})).await;
    assert_eq!(gone, format!("The working directory '{}' does not exist on this machine", missing.display()));
}

/// T-29, through the callers: job_submit and a run's stage refuse an input
/// past the guard with that sentence, the stage's after its "Stage {key}: "
/// prefix, and save nothing. Both probe this host's systemd user manager
/// before the snapshot.
#[tokio::test]
#[ignore = "needs a systemd user manager (XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS) for the host probe; run in a Job"]
async fn job_submit_and_a_run_stage_refuse_an_input_past_the_guard_in_that_sentence() {
    let dir = tempfile::tempdir().unwrap();
    let ws = Workspace::new(dir.path().join("data"), "/tmp".into(), "unused".into()).unwrap();
    ws.jobs.started.set(()).unwrap();
    let agent: AgentDetail = serde_json::from_value(json!({"agent":{"id":"a","name":"a","cwd":"/tmp","model":"test","color":"sage",
        "status":"idle","createdAt":"now","updatedAt":"now","unreadCount":0,"pendingCount":0,"lastSeq":0,"reviewedSeq":0},
        "turns":[],"pending":[],"artifacts":[]})).unwrap();
    ws.store.insert(&agent).unwrap();
    ws.store.collaboration_call(None, "task_create", json!({"requestId":"task","title":"Jobs","status":"doing"})).unwrap();
    let work = dir.path().join("work");
    std::fs::create_dir(&work).unwrap();
    std::fs::File::create(work.join("big.bin")).unwrap().set_len(3 * 1024 * 1024).unwrap();
    let cwd = work.to_string_lossy().into_owned();
    let resources = json!({"cpuMillis":200,"memoryMiB":64,"swapMiB":0});
    let sentence = "Input guard refused these inputs: big.bin is 3145728 bytes, over the 2 MiB per-file limit: guarded inputs are at \
        most 2 MiB each and 16 MiB together, and large data is not snapshotted.";
    let submit = call(ws.clone(), Some("a".into()), "job_submit".into(), json!({"requestId":"big","taskId":"T-1","name":"big",
        "cwd":cwd,"argv":["/usr/bin/true"],"resources":resources,"inputs":["big.bin"],"guardGit":false})).await.unwrap_err().to_string();
    assert_eq!(submit, sentence);
    let run = call(ws.clone(), Some("a".into()), "job_run_submit".into(), json!({"requestId":"run","taskId":"T-1","name":"run",
        "stages":[{"key":"prep","cwd":cwd,"argv":["/usr/bin/true"],"resources":resources,"inputs":["big.bin"],"guardGit":false}]}))
        .await.unwrap_err().to_string();
    assert_eq!(run, format!("Stage prep: {sentence}"));
    let db = ws.store.db.read().unwrap();
    let count = |table: &str| db.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get::<_, i64>(0)).unwrap();
    assert_eq!((count("local_jobs"), count("local_job_runs")), (0, 0), "nothing saved");
}

/// T-50 (elasticLM): guardPaths narrows guardGit to the named paths. Their
/// bounds are checked at submit, and the snapshot job_submit and each stage
/// take keeps each path's Git object at HEAD and only the changes under it:
/// a commit elsewhere leaves that, and a stage's code identity for reuse, as
/// they were, and a commit under a guarded path changes both.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn guard_paths_are_checked_at_submit_and_freeze_only_the_content_under_them() {
    fn with(extra: Value) -> Result<Submit, String> {
        let mut value = json!({"requestId":"g","taskId":"T-1","name":"Guarded","cwd":"/workspace","argv":["/usr/bin/true"],
            "resources":{"cpuMillis":500,"memoryMiB":128,"swapMiB":0}});
        for (key, field) in extra.as_object().unwrap() {
            value[key] = field.clone();
        }
        let submit: Submit = serde_json::from_value(value).map_err(|e| e.to_string())?;
        submit.validate().map_err(|e| e.to_string())?;
        Ok(submit)
    }
    async fn snapshot(helper: &std::path::Path, submit: &Submit) -> Value {
        host::invoke(helper, "snapshot", None, Some(serde_json::to_value(submit).unwrap())).await.unwrap()
    }
    assert!(with(json!({"guardPaths":["src","notes/today.md","."]})).is_ok());
    let bounds = "guardPaths are at most 128 distinct paths relative to cwd, never through .. and without control characters";
    let many: Vec<String> = (0..129).map(|i| format!("p{i}")).collect();
    for bad in [json!(["../src"]), json!(["/srv/data"]), json!(["src", "src"]), json!(["a\nb"]), json!([""]), json!(many)] {
        assert_eq!(with(json!({"guardPaths":bad})).unwrap_err(), bounds, "{bad}");
    }
    assert_eq!(with(json!({"guardPaths":["src"],"guardGit":false})).unwrap_err(),
        "guardPaths narrows guardGit to those paths: set guardGit to true, or omit guardPaths");
    // On an SSH machine as on this host (YN-83 S2); Windows has no Git guard.
    assert_eq!(with(json!({"guardPaths":["src"],"guardGit":false,"machineId":"m1"})).unwrap_err(),
        "guardPaths narrows guardGit to those paths: set guardGit to true, or omit guardPaths");
    assert_eq!(with(json!({"guardPaths":["src"],"guardGit":false,"machineId":"windows","cwd":"C:\\work"})).unwrap_err(),
        "guardPaths narrows guardGit, which is not available on Windows on this PC; omit it");
    // Without guardPaths a submission, and so its record, is as before.
    assert!(serde_json::to_value(with(json!({})).unwrap()).unwrap().get("guardPaths").is_none());

    let dir = tempfile::tempdir().unwrap();
    let helper = host::helper(&dir.path().join("data")).await.unwrap();
    let repo = dir.path().join("repo");
    std::fs::create_dir_all(repo.join("src")).unwrap();
    let git = |args: &[&str]| -> String {
        let done = std::process::Command::new("git").arg("-C").arg(&repo).args(["-c", "user.name=Lab", "-c", "user.email=lab@example.invalid"])
            .args(args).output().unwrap();
        assert!(done.status.success(), "{}", String::from_utf8_lossy(&done.stderr));
        String::from_utf8(done.stdout).unwrap().trim().to_owned()
    };
    std::fs::write(repo.join("src/model.py"), "first").unwrap();
    std::fs::write(repo.join("notes.md"), "first").unwrap();
    git(&["init", "-q"]);
    git(&["add", "."]);
    git(&["commit", "-qm", "fixture"]);
    let cwd = repo.to_string_lossy().into_owned();
    let guarded = with(json!({"cwd":cwd,"guardPaths":["src"]})).unwrap();
    let plain = with(json!({"cwd":cwd})).unwrap();
    let code = |submit: &Submit, snapshot: &Value| runs::spec_identity(submit, snapshot, &[])["parts"]["code"].clone();
    let frozen = snapshot(&helper, &guarded).await;
    assert_eq!(frozen["git"]["guardPaths"], json!([{"path":"src","object":git(&["rev-parse", "HEAD:src"]),"type":"tree"}]));
    assert_eq!(frozen["git"]["head"], git(&["rev-parse", "HEAD"]));
    let (guarded_code, plain_code) = (code(&guarded, &frozen), code(&plain, &snapshot(&helper, &plain).await));

    // A commit elsewhere: HEAD moves; what is guarded, and its identity, do not.
    std::fs::write(repo.join("notes.md"), "written during the run").unwrap();
    git(&["commit", "-qam", "notes"]);
    std::fs::write(repo.join("notes.md"), "still being edited").unwrap();
    let later = snapshot(&helper, &guarded).await;
    assert_ne!(later["git"]["head"], frozen["git"]["head"]);
    assert_eq!((&later["git"]["guardPaths"], &later["git"]["statusSha256"], &later["files"]),
        (&frozen["git"]["guardPaths"], &frozen["git"]["statusSha256"], &frozen["files"]));
    assert_eq!(code(&guarded, &later), guarded_code, "a stage reused across a commit elsewhere keeps its code identity");
    assert_ne!(code(&plain, &snapshot(&helper, &plain).await), plain_code, "without guardPaths HEAD is the code, as before");

    // A commit under the guarded path changes its object, and the identity.
    std::fs::write(repo.join("src/model.py"), "changed during the run").unwrap();
    git(&["commit", "-qam", "model"]);
    let changed = snapshot(&helper, &guarded).await;
    assert_ne!(changed["git"]["guardPaths"], frozen["git"]["guardPaths"]);
    assert_ne!(code(&guarded, &changed), guarded_code);
}

/// T-50 (elasticLM): a finished Job's mail, and the harness refuses the
/// native start that would wake its Agent, as Claude refused elasticLM's
/// ("Effort changes must wait until the current turn finishes").
#[cfg(unix)]
async fn a_refused_completion_mail(ws: &Arc<crate::workspace::Workspace>, dir: &std::path::Path, name: &str) -> Value {
    ws.store.collaboration_call(None, "task_create", json!({"requestId":"task","title":"Training","status":"doing"})).unwrap();
    let job = ws.store.create_job(Some("a"), input(name), json!({"cwd":"/workspace"}), machine(), json!({"bootId":"boot"})).unwrap();
    ws.store.reserve_next_job(None, None, None).unwrap().unwrap();
    let id = job["id"].as_str().unwrap();
    ws.store.update_job_evidence(id, evidence(&job, "succeeded")).unwrap();
    ws.store.update("a", "test/idle", &json!({}), |d| d.agent.status = "idle".into()).unwrap();
    std::fs::write(dir.join("start-mode"), "reject").unwrap();
    let refused = refused_starts(dir);
    let batch = ws.store.pending_peer_deliveries().unwrap().into_iter().find(|b| b["agentId"] == "a").expect("the completion mail rings");
    ws.deliver_peer_batch(&batch).await.unwrap();
    assert_eq!(refused_starts(dir), refused + 1, "its start was refused");
    ws.store.job(id).unwrap()
}

#[cfg(unix)]
fn refused_starts(dir: &std::path::Path) -> usize {
    std::fs::read_to_string(dir.join("refused-starts.jsonl")).map_or(0, |text| text.lines().count())
}

/// The completion mail as its Agent's mailbox holds it, read as the user
/// (which marks nothing read).
#[cfg(unix)]
fn mailbox_copy(ws: &crate::workspace::Workspace, job: &Value) -> Value {
    let inbox = ws.store.collaboration_call(None, "peer_read", json!({"agentId":"a"})).unwrap();
    inbox["messages"].as_array().unwrap().iter().find(|m| m["metadata"]["jobId"] == job["id"]).cloned().expect("still in the mailbox")
}

/// Time passes for one mail: its refusal and every wake-up are `seconds`
/// earlier, so the refusal's wait and the wake-up budget's interval are behind it.
#[cfg(unix)]
fn later(ws: &crate::workspace::Workspace, mail: &Value, seconds: i64) {
    let db = ws.store.db.write().unwrap();
    let at = (chrono::Utc::now() - chrono::Duration::seconds(seconds)).to_rfc3339();
    db.execute("UPDATE collaboration_messages SET delivery_detail=json_set(delivery_detail,'$.failedAt',?1) WHERE id=?2",
        rusqlite::params![at, mail["id"].as_str()]).unwrap();
    db.execute("UPDATE collaboration_wakeups SET at=at-?1", [seconds]).unwrap();
}

const REFUSED_WORDS: &str = "delivery failed: Effort changes must wait until the current turn finishes";

/// T-50 (elasticLM) item 9: a completion mail whose wake-up the harness
/// refused is shown on its Job and on its task as "delivery failed:
/// <reason>", and stays in the mailbox unread.
#[cfg(unix)]
#[tokio::test]
async fn a_completion_mail_whose_wake_up_was_refused_says_why_on_its_job_and_task_and_stays_in_the_mailbox() {
    let (dir, ws) = crate::collaboration_runtime::tests::fixture().await;
    let job = a_refused_completion_mail(&ws, dir.path(), "mail").await;
    let mail = mailbox_copy(&ws, &job);
    assert_eq!((&mail["delivery"]["state"], &mail["firstReadAt"]), (&json!("error"), &Value::Null), "{mail:#}");
    let words = format!("{REFUSED_WORDS}; it is tried again at the recipient's next wake-up. The mail stays in the mailbox.");
    let shown = ws.collaboration_call(Some("a"), "job_get", json!({"jobId":job["id"]})).await.unwrap();
    assert_eq!(shown["mail"]["succeeded"]["problem"], json!(words), "the Job shows its mail's failed delivery: {:#}", shown["mail"]);
    assert_eq!((&shown["mail"]["succeeded"]["messageId"], &shown["mail"]["succeeded"]["delivery"]), (&mail["id"], &json!("error")));
    for view in ["current", "full"] {
        let task = ws.collaboration_call(Some("a"), "task_get", json!({"taskId":"T-1","view":view})).await.unwrap();
        let problems = if view == "current" { &task["current"]["mailProblems"] } else { &task["mailProblems"] };
        assert_eq!((&problems[0]["problem"], &problems[0]["jobId"], &problems[0]["status"]), (&json!(words), &job["id"], &json!("succeeded")),
            "the task shows its mail's failed delivery ({view}): {problems:#}");
    }
    ws.close_agent("a").await.unwrap();
}

/// T-50 (elasticLM) item 9: a refused wake-up rings again once its wait has
/// passed and its Agent is idle, its next native opportunity, and then goes
/// through; a harness that keeps refusing gets three retries, no more.
#[cfg(unix)]
#[tokio::test]
async fn a_refused_wake_up_rings_again_at_the_next_opportunity_and_at_most_three_times() {
    let (dir, ws) = crate::collaboration_runtime::tests::fixture().await;
    let idle = || ws.store.update("a", "test/idle", &json!({}), |d| d.agent.status = "idle".into()).unwrap();
    let rings = || ws.store.pending_peer_deliveries().unwrap().into_iter().find(|b| b["agentId"] == "a");
    let job = a_refused_completion_mail(&ws, dir.path(), "mail").await;
    let mail = mailbox_copy(&ws, &job);
    idle();
    assert!(rings().is_none(), "not before its wait");
    later(&ws, &mail, 31);
    let batch = rings().expect("a refused wake-up rings again after its wait");
    let retrying = ws.collaboration_call(Some("a"), "job_get", json!({"jobId":job["id"]})).await.unwrap();
    assert_eq!(retrying["mail"]["succeeded"]["problem"],
        json!(format!("{REFUSED_WORDS}; trying again at the recipient's next wake-up (retry 1 of 3). The mail stays in the mailbox.")));
    // This time the harness takes it.
    std::fs::remove_file(dir.path().join("start-mode")).unwrap();
    ws.deliver_peer_batch(&batch).await.unwrap();
    assert_eq!(std::fs::read_to_string(dir.path().join("starts.jsonl")).unwrap().lines().count(), 1, "one start, taken");
    let delivered = mailbox_copy(&ws, &job);
    assert_eq!((&delivered["delivery"]["state"], &delivered["delivery"]["detail"]["retry"]["count"]), (&json!("delivered"), &json!(1)));
    let shown = ws.collaboration_call(Some("a"), "job_get", json!({"jobId":job["id"]})).await.unwrap();
    assert_eq!((&shown["mail"]["succeeded"]["delivery"], &shown["mail"]["succeeded"]["problem"]), (&json!("delivered"), &Value::Null));
    let task = ws.collaboration_call(Some("a"), "task_get", json!({"taskId":"T-1","view":"current"})).await.unwrap();
    assert_eq!(task["current"]["mailProblems"], json!([]));
    ws.store.update("a", "turn/completed", &json!({"turn":{"id":"native-turn","status":"completed"}}),
        |d| { d.apply("turn/completed", &json!({"turn":{"id":"native-turn","status":"completed"}})); }).unwrap();

    // A harness that keeps refusing: three retries, each after a longer wait, then no more.
    // A minute later, so the wake-up budget's ten seconds since the last one have passed.
    later(&ws, &mail, 60);
    let job = a_refused_completion_mail(&ws, dir.path(), "again").await;
    let mail = mailbox_copy(&ws, &job);
    for wait in [31, 61, 121] {
        idle();
        later(&ws, &mail, wait);
        let refused = refused_starts(dir.path());
        ws.deliver_peer_batch(&rings().expect("rings again after its wait")).await.unwrap();
        assert_eq!(refused_starts(dir.path()), refused + 1, "each retry is one more refused start");
    }
    idle();
    later(&ws, &mail, 3600);
    assert!(rings().is_none(), "three retries, no more");
    let shown = ws.collaboration_call(Some("a"), "job_get", json!({"jobId":job["id"]})).await.unwrap();
    assert_eq!(shown["mail"]["succeeded"]["problem"],
        json!(format!("{REFUSED_WORDS}; tried again 3 times, not again. The mail stays in the mailbox.")));
    assert!(mailbox_copy(&ws, &job)["firstReadAt"].is_null());
    ws.close_agent("a").await.unwrap();
}

/// T-50 R1 P3: a completion mail whose refused wake-up Core will not try
/// again never says it will, on its Job or its task: a refusal from before
/// Core recorded refusal times (as elasticLM's seq 4260), or mail its Agent
/// has read since.
#[test]
fn a_refused_wake_up_core_will_not_retry_does_not_promise_a_retry() {
    let (_dir, s) = setup();
    let refused = |name: &str, failed_at: Option<String>| -> (Value, i64) {
        let job = submit(&s, name);
        s.reserve_next_job(None, None, None).unwrap().unwrap();
        s.update_job_evidence(job["id"].as_str().unwrap(), evidence(&job, "succeeded")).unwrap();
        let inbox = s.collaboration_call(None, "peer_read", json!({"agentId":"a"})).unwrap();
        let seq = inbox["messages"].as_array().unwrap().iter().find(|m| m["metadata"]["jobId"] == job["id"]).unwrap()["seq"].as_i64().unwrap();
        let mut detail = json!({"mode":"start","error":"Effort changes must wait until the current turn finishes"});
        if let Some(at) = failed_at {
            detail["failedAt"] = json!(at);
        }
        s.set_peer_delivery("a", seq, "sending", json!({})).unwrap();
        s.set_peer_delivery("a", seq, "error", detail).unwrap();
        (s.job(job["id"].as_str().unwrap()).unwrap(), seq)
    };
    // Refused before Core recorded when: left as it was.
    let (older, _) = refused("older", None);
    // Refused with its time, and read by its Agent since.
    let (read, seq) = refused("read", Some((chrono::Utc::now() - chrono::Duration::seconds(600)).to_rfc3339()));
    s.db.write().unwrap().execute("INSERT INTO collaboration_message_reads(message_seq,reader_id,read_at) VALUES(?1,'a','now')", [seq]).unwrap();
    assert!(s.pending_peer_deliveries().unwrap().is_empty(), "neither rings again");
    let task = s.collaboration_call(None, "task_get", json!({"taskId":"T-1","view":"current"})).unwrap();
    let said = |job: &Value| -> (String, String) {
        let on_task = task["current"]["mailProblems"].as_array().unwrap().iter().find(|p| p["jobId"] == job["id"]).unwrap()["problem"].as_str().unwrap().to_owned();
        let on_job = s.mail_notifications(&job["notifications"]).unwrap()["succeeded"]["problem"].as_str().unwrap().to_owned();
        (on_task, on_job)
    };
    for (job, why) in [(&older, "it was refused before Core recorded refusal times"), (&read, "the recipient has read the mail")] {
        let (on_task, on_job) = said(job);
        assert!(!on_task.contains("tried again at the recipient's next wake-up"), "a refusal Core will not retry does not promise a retry: {on_task}");
        let words = format!("delivery failed: Effort changes must wait until the current turn finishes; it is not tried again: {why}. The mail stays in the mailbox.");
        assert_eq!((on_task.as_str(), on_job.as_str()), (words.as_str(), words.as_str()));
    }
}

/// T-50 R2 ffe9a391 P3: a refusal whose recipient is closed afterwards is not
/// requeued (a closed Agent's batches never ring), and its Job and task say it
/// is not tried again because the recipient is closed.
#[test]
fn a_refused_wake_up_to_a_recipient_closed_since_is_not_requeued_and_says_so() {
    let (_dir, s) = setup();
    let job = submit(&s, "closed-since");
    s.reserve_next_job(None, None, None).unwrap().unwrap();
    let id = job["id"].as_str().unwrap();
    s.update_job_evidence(id, evidence(&job, "succeeded")).unwrap();
    let inbox = s.collaboration_call(None, "peer_read", json!({"agentId":"a"})).unwrap();
    let seq = inbox["messages"].as_array().unwrap().iter().find(|m| m["metadata"]["jobId"] == job["id"]).unwrap()["seq"].as_i64().unwrap();
    s.set_peer_delivery("a", seq, "sending", json!({})).unwrap();
    // Refused ten minutes ago: its first retry is due.
    let at = (chrono::Utc::now() - chrono::Duration::seconds(600)).to_rfc3339();
    s.set_peer_delivery("a", seq, "error", json!({"mode":"start","error":"Effort changes must wait until the current turn finishes","failedAt":at})).unwrap();
    s.update("a", "agent/closed", &json!({}), |d| d.agent.closed_at = Some(chrono::Utc::now().to_rfc3339())).unwrap();
    assert!(s.pending_peer_deliveries().unwrap().is_empty(), "a closed Agent is never rung");
    let state: String = s.db.read().unwrap()
        .query_row("SELECT delivery_state FROM collaboration_messages WHERE seq=?1", [seq], |r| r.get(0)).unwrap();
    assert_eq!(state, "error", "a refusal to a closed recipient is not requeued");
    let words = json!("delivery failed: Effort changes must wait until the current turn finishes; it is not tried again: the recipient is closed. The mail stays in the mailbox.");
    let task = s.collaboration_call(None, "task_get", json!({"taskId":"T-1","view":"current"})).unwrap();
    let on_task = task["current"]["mailProblems"].as_array().unwrap().iter().find(|p| p["jobId"] == job["id"]).unwrap()["problem"].clone();
    let on_job = s.mail_notifications(&s.job(id).unwrap()["notifications"]).unwrap()["succeeded"]["problem"].clone();
    assert_eq!((on_task, on_job), (words.clone(), words));
}

// ---- YN-6 S4: a command that exits and leaves processes behind -----------
//
// Through job_submit and Core's own Jobs loop, on this host's systemd user
// manager: the worker and collector units are real ones of this test's own
// Workspace. Each leftover is a `sleep 120`, and an attempt that does not end
// in time is cancelled before the test fails, so nothing outlives it.

/// A Workspace whose Jobs loop runs, with Agent "a" and task T-1.
fn leftover_lab() -> (tempfile::TempDir, Arc<Workspace>, String) {
    let dir = tempfile::tempdir().unwrap();
    let ws = Workspace::new(dir.path().join("data"), "/tmp".into(), "unused".into()).unwrap();
    let agent: AgentDetail = serde_json::from_value(json!({"agent":{"id":"a","name":"a","cwd":"/tmp","model":"test","color":"sage",
        "status":"idle","createdAt":"now","updatedAt":"now","unreadCount":0,"pendingCount":0,"lastSeq":0,"reviewedSeq":0},
        "turns":[],"pending":[],"artifacts":[]})).unwrap();
    ws.store.insert(&agent).unwrap();
    ws.store.collaboration_call(None, "task_create", json!({"requestId":"task","title":"Leftovers","status":"doing"})).unwrap();
    let work = dir.path().join("work");
    std::fs::create_dir(&work).unwrap();
    let cwd = work.to_string_lossy().into_owned();
    (dir, ws, cwd)
}

/// Submit `script` (sh -c) and wait up to `seconds` for its attempt to end
/// and release its reservation. One that has not is cancelled, and waited for,
/// before this returns it as it was.
async fn ends_within(ws: &Arc<Workspace>, cwd: &str, name: &str, script: &str, seconds: u64) -> (Value, bool) {
    let submitted = call(ws.clone(), Some("a".into()), "job_submit".into(), json!({"requestId":name,"taskId":"T-1","name":name,
        "cwd":cwd,"argv":["/bin/sh","-c",script],"resources":{"cpuMillis":200,"memoryMiB":128,"swapMiB":0},
        "guardGit":false,"timeoutSeconds":90})).await.unwrap();
    let id = submitted["id"].as_str().unwrap().to_owned();
    let ended = |job: &Value| job["reserved"] == false
        && matches!(job["status"].as_str(), Some("succeeded" | "failed" | "cancelled" | "rejected" | "interrupted" | "unknown"));
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(seconds);
    loop {
        let job = ws.store.job(&id).unwrap();
        if ended(&job) {
            return (job, true);
        }
        if std::time::Instant::now() >= deadline {
            // Not in time: stop it, so that nothing it left outlives the test.
            let _ = call(ws.clone(), Some("a".into()), "job_cancel".into(), json!({"jobId":id})).await;
            for _ in 0..60 {
                if ended(&ws.store.job(&id).unwrap()) {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            }
            return (job, false);
        }
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
}

#[tokio::test]
#[ignore = "needs a systemd user manager (XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS); run in a Job"]
async fn a_process_the_command_left_is_stopped_and_named_and_the_attempt_ends() {
    let (_dir, ws, cwd) = leftover_lab();
    let (job, ended) = ends_within(&ws, &cwd, "detached", "setsid sleep 120 </dev/null >/dev/null 2>&1 & echo started; exit 0", 40).await;
    assert!(ended, "the attempt ends once what its command left is stopped: {}", job["reason"]);
    assert_eq!(job["status"], "succeeded", "the command's own exit 0: {}", job["reason"]);
    let reason = job["reason"].as_str().unwrap();
    assert!(reason.contains("1 process(es) still in its cgroup 5 s after it exited were stopped (sleep)"), "{reason}");
    let leftover = &job["result"]["evidence"]["leftover"];
    assert_eq!((leftover["count"].clone(), leftover["processes"][0]["comm"].clone()), (json!(1), json!("sleep")), "{leftover}");
    assert!(leftover["processes"][0].get("cmdline").is_none(), "names only: {leftover}");
    // Measured from the unit as the worker left it.
    let got = call(ws.clone(), Some("a".into()), "job_get".into(), json!({"jobId":job["id"]})).await.unwrap();
    assert_eq!(got["resourceSummary"]["measurement"], "complete", "{}", got["resourceSummary"]);
}

#[tokio::test]
#[ignore = "needs a systemd user manager (XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS); run in a Job"]
async fn a_process_left_holding_the_output_is_stopped_after_the_grace() {
    let (_dir, ws, cwd) = leftover_lab();
    let (job, ended) = ends_within(&ws, &cwd, "held", "sleep 120 & echo started; exit 0", 40).await;
    assert!(ended, "the attempt ends although what its command left holds the output: {}", job["reason"]);
    assert_eq!(job["status"], "succeeded", "{}", job["reason"]);
    assert_eq!(job["result"]["evidence"]["leftover"]["count"], 1, "{}", job["result"]["evidence"]);
    assert_eq!(job["result"]["evidence"]["command"]["outputHeldOpen"], true, "{}", job["result"]["evidence"]["command"]);
}

#[tokio::test]
#[ignore = "needs a systemd user manager (XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS); run in a Job"]
async fn a_leftover_that_ignores_sigterm_is_killed_and_the_outcome_stays_the_commands() {
    let (_dir, ws, cwd) = leftover_lab();
    let script = "setsid sh -c 'trap \"\" TERM; exec sleep 120' </dev/null >/dev/null 2>&1 & exit 0";
    let (job, ended) = ends_within(&ws, &cwd, "stubborn", script, 45).await;
    assert!(ended, "the attempt ends once SIGKILL stops what its command left: {}", job["reason"]);
    assert_eq!(job["status"], "succeeded", "not the stop's timeout: {}", job["reason"]);
    assert_eq!(job["result"]["evidence"]["systemdAfterStop"]["Result"], "timeout", "{}", job["result"]["evidence"]);
}

#[tokio::test]
#[ignore = "needs a systemd user manager (XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS); run in a Job"]
async fn the_commands_exit_code_stands_when_what_it_left_holds_the_output() {
    let (_dir, ws, cwd) = leftover_lab();
    let (job, ended) = ends_within(&ws, &cwd, "exit3", "sleep 120 & exit 3", 40).await;
    assert!(ended, "the attempt ends with its command's exit although what it left holds the output: {}", job["reason"]);
    assert_eq!((job["status"].clone(), job["result"]["evidence"]["systemd"]["ExecMainStatus"].clone()), (json!("failed"), json!("3")),
        "{}", job["result"]["evidence"]);
}

#[tokio::test]
#[ignore = "needs a systemd user manager (XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS); run in a Job"]
async fn a_child_that_ends_within_the_grace_is_not_left_over_and_its_output_is_kept() {
    let (_dir, ws, cwd) = leftover_lab();
    let (job, ended) = ends_within(&ws, &cwd, "quick", "(sleep 2; echo late) & echo early; exit 0", 40).await;
    assert!(ended && job["status"] == "succeeded", "{}", job["reason"]);
    assert!(job["result"]["evidence"].get("leftover").is_none_or(Value::is_null), "{}", job["result"]["evidence"]);
    let logs = call(ws.clone(), Some("a".into()), "job_logs".into(), json!({"jobId":job["id"]})).await.unwrap().to_string();
    assert!(logs.contains("early") && logs.contains("late"), "{logs}");
}

/// YN-194: a Job on this host whose argv[0] is no executable on its own PATH
/// (or from its cwd) is told so at submit; it is queued all the same, and a
/// Job on another machine, whose files Core does not see, is told nothing.
#[cfg(unix)]
#[test]
fn a_command_that_cannot_be_found_is_noticed_at_submit_and_queued_all_the_same() {
    use std::os::unix::fs::PermissionsExt as _;
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("bin");
    std::fs::create_dir(&bin).unwrap();
    let tool = bin.join("tool");
    std::fs::write(&tool, "#!/bin/sh\n").unwrap();
    std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
    let plain = bin.join("plain");
    std::fs::write(&plain, "not a program").unwrap();
    std::fs::set_permissions(&plain, std::fs::Permissions::from_mode(0o644)).unwrap();
    let path = format!("/nowhere::{}", bin.display());
    assert!(command_found("tool", dir.path(), &path));
    assert!(!command_found("cargo", dir.path(), &path));
    assert!(!command_found("plain", dir.path(), &path), "not executable");
    assert!(!command_found("bin", dir.path(), &path), "a directory is no command");
    assert!(command_found("bin/tool", dir.path(), "/usr/bin"), "a path is read from cwd");
    assert!(command_found(tool.to_str().unwrap(), std::path::Path::new("/"), ""));
    assert!(!command_found("tool", dir.path(), ""), "an empty PATH entry is not the current directory");

    let job = |kind: &str, argv0: &str| json!({"target":{"kind":kind},"argv":[argv0, "test"],"cwd":dir.path(),"env":{"PATH":path}});
    let notice = command_notice(&job("local", "cargo")).expect("told");
    assert!(notice.contains("argv[0] cargo") && notice.contains(&path) && notice.contains("exit code 127")
        && notice.contains("Settings → Machines") && notice.contains("queued as submitted"), "{notice}");
    assert!(command_notice(&job("mac", "./missing")).unwrap().contains("from cwd"));
    assert!(command_notice(&job("local", "tool")).is_none());
    for kind in ["ssh", "windows"] {
        assert!(command_notice(&job(kind, "cargo")).is_none(), "{kind}: its files are not this host's");
    }
    assert!(command_notice(&json!({"target":{"kind":"local"},"argv":["cargo"],"cwd":"/","env":{}})).is_none(), "no PATH, nothing to say");
    let receipt = with_notice(json!({"id":"j"}), command_notice(&job("local", "cargo")));
    assert_eq!(receipt["id"], "j");
    assert!(receipt["notice"].is_string());
    assert!(with_notice(json!({"id":"j"}), None).get("notice").is_none());
}

/// Admission, the Jobs tick and the live lists read the few reserved Jobs
/// every time: through `local_jobs_reserved`, in both forms they take, never
/// every Job (YN-198). Verbatim from `active_jobs` and `QueueState::read`.
#[test]
fn reserved_jobs_are_read_through_their_own_index() {
    let (_dir, s) = setup();
    let db = s.db.read().unwrap();
    for sql in [
        "SELECT id FROM local_jobs WHERE reserved=1 AND json_extract(data,'$.executor') IS NULL ORDER BY seq",
        "SELECT COALESCE(SUM(reserved),0),
                COALESCE(MAX(reserved=1 AND json_extract(data,'$.exclusive')=1),0),
                MIN(CASE WHEN status='queued' AND json_extract(data,'$.exclusive')=1 THEN seq END)
             FROM local_jobs WHERE (reserved=1 OR status='queued') AND json_extract(data,'$.executor') IS NULL",
    ] {
        let plan: Vec<String> = db.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap()
            .query_map([], |r| r.get::<_, String>(3)).unwrap().map(Result::unwrap).collect();
        assert!(plan.iter().any(|step| step.contains("INDEX local_jobs_reserved"))
            && !plan.iter().any(|step| step.starts_with("SCAN local_jobs")), "{sql}: {plan:?}");
    }
}
