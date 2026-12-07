//! Resource read models must preserve evidence uncertainty and admission semantics.
use super::{resource_summary as resources, *};
use crate::{model::AgentDetail, store::Store};

fn result(job: &Value, status: &str, peak_mib: u64) -> Value {
    json!({"jobId":job["id"],"attempt":job["attempt"],"bootId":job["bootId"],
        "status":status,"finishedAtUnix":9_000_000.0,
        "started":{"jobId":job["id"],"attempt":job["attempt"],"bootId":job["bootId"],"invocationId":"invocation","at":100.0},
        "evidence":{"systemd":{"InvocationID":"invocation","MainPID":"0","SubState":"exited",
            "Result":if status == "succeeded" { "success" } else { "exit-code" },"ExecMainStatus":if status == "succeeded" { "0" } else { "75" },
            "MemoryPeak":(peak_mib * 1_048_576).to_string(),"CPUUsageNSec":"1500000000",
            "ExecMainStartTimestampMonotonic":"1000000","ExecMainExitTimestampMonotonic":"4000000"}}})
}
fn measured(status: &str) -> Value {
    let mut job = json!({"id":"job","attempt":"attempt","bootId":"boot","status":status,
        "resources":{"cpuMillis":2000,"memoryMiB":512,"swapMiB":0}});
    job["result"] = result(&job, status, 64);
    job
}

#[test]
fn worker_monotonic_time_is_used_for_success_and_failure_including_pauses() {
    for status in ["succeeded", "failed"] {
        let mut job = measured(status);
        job["createdAt"] = json!("long before the worker");
        job["finishedAt"] = json!("much later than the worker");
        job["pause"] = json!({"state":"resuming","history":[{"durationSeconds":2}]});
        let value = resources::attempt(&job);
        assert_eq!(value["measurement"], "complete");
        assert_eq!(
            value["actual"],
            json!({"memoryPeakMiB":64.0,"cpuSeconds":1.5,"workerWallSeconds":3.0,"averageCpuCores":0.5})
        );
        assert_eq!(value["declared"], json!({"memoryMiB":512,"cpuCores":2.0}));
        assert!(value["scope"].as_str().unwrap().contains("includes pauses"));
        assert!(resources::mail(&job)
            .contains("peak memory 64.00/512.00 MiB; average CPU 0.50/2.00 cores"));
    }
}

/// T-29: a run under 2 s of worker wall time gets no average CPU, with the
/// reason; its CPU seconds and wall time stay, and the mail says why. From
/// 2 s on the average is given as before.
#[test]
fn a_run_under_two_seconds_gets_no_average_cpu_and_says_why() {
    let mut job = measured("succeeded");
    // 0.3 s of wall time and 0.9 s of CPU: three cores' worth on a 2-core request.
    job["result"]["evidence"]["systemd"]["ExecMainExitTimestampMonotonic"] = json!("1300000");
    job["result"]["evidence"]["systemd"]["CPUUsageNSec"] = json!("900000000");
    let value = resources::attempt(&job);
    assert_eq!(value["measurement"], "complete");
    assert_eq!(value["actual"], json!({"memoryPeakMiB":64.0,"cpuSeconds":0.9,"workerWallSeconds":0.3,
        "averageCpuCores":null,"averageCpuCoresReason":"too_short"}));
    assert!(resources::mail(&job).contains("peak memory 64.00/512.00 MiB; average CPU not given for a worker wall time under 2 s \
        (declared 2.00 cores) (CPU 0.90 s / worker wall 0.30 s)"), "{}", resources::mail(&job));
    job["result"]["evidence"]["systemd"]["ExecMainExitTimestampMonotonic"] = json!("3000000");
    let value = resources::attempt(&job);
    assert_eq!(value["actual"]["averageCpuCores"], 0.45);
    assert!(value["actual"].get("averageCpuCoresReason").is_none());
    assert!(resources::mail(&job).contains("average CPU 0.45/2.00 cores (CPU 0.90 s / worker wall 2.00 s)"));
    // Without a CPU counter there is no average either, but not for its length.
    job["result"]["evidence"]["systemd"]["ExecMainExitTimestampMonotonic"] = json!("1300000");
    job["result"]["evidence"]["systemd"]["CPUUsageNSec"] = json!("[not set]");
    let value = resources::attempt(&job);
    assert!(value["actual"]["averageCpuCores"].is_null() && value["actual"].get("averageCpuCoresReason").is_none());
}

#[test]
fn missing_sentinel_and_bad_counters_stay_unknown_but_real_zero_stays_zero() {
    for invalid in [
        Value::Null,
        json!(u64::MAX),
        json!(u64::MAX.to_string()),
        json!("[not set]"),
        json!("infinity"),
        json!(-1),
        json!(1.5),
        json!("-1"),
    ] {
        let mut job = measured("succeeded");
        job["result"]["evidence"]["systemd"]["MemoryPeak"] = invalid.clone();
        job["result"]["evidence"]["systemd"]["CPUUsageNSec"] = invalid;
        let value = resources::attempt(&job);
        assert_eq!(value["measurement"], "partial");
        assert!(value["actual"]["memoryPeakMiB"].is_null());
        assert!(value["actual"]["cpuSeconds"].is_null());
        assert!(value["actual"]["averageCpuCores"].is_null());
        assert_eq!(value["actual"]["workerWallSeconds"], 3.0);
        assert!(resources::mail(&job).contains("peak memory unknown/512.00"));
    }
    let mut job = measured("succeeded");
    job["result"]["evidence"]["systemd"]["MemoryPeak"] = json!(0);
    job["result"]["evidence"]["systemd"]["CPUUsageNSec"] = json!("0");
    let value = resources::attempt(&job);
    assert_eq!(value["measurement"], "complete");
    assert_eq!(value["actual"]["memoryPeakMiB"], 0.0);
    assert_eq!(value["actual"]["averageCpuCores"], 0.0);
}

#[test]
fn invalid_wall_time_never_falls_back_to_collector_time_or_divides_by_zero() {
    for (start, end) in [
        (json!(0), json!(1)),
        (json!(4), json!(4)),
        (json!(5), json!(4)),
        (json!("n/a"), json!(4)),
        (json!(1), json!(u64::MAX)),
    ] {
        let mut job = measured("failed");
        job["result"]["evidence"]["systemd"]["ExecMainStartTimestampMonotonic"] = start;
        job["result"]["evidence"]["systemd"]["ExecMainExitTimestampMonotonic"] = end;
        let value = resources::attempt(&job);
        assert_eq!(value["measurement"], "partial");
        assert!(value["actual"]["workerWallSeconds"].is_null());
        assert!(value["actual"]["averageCpuCores"].is_null());
        assert_eq!(value["actual"]["cpuSeconds"], 1.5);
    }
}

#[test]
fn only_matching_final_local_invocations_can_be_measured() {
    for path in [
        "/result/jobId",
        "/result/attempt",
        "/result/bootId",
        "/result/started/attempt",
        "/result/started/bootId",
        "/result/started/invocationId",
        "/result/evidence/systemd/MainPID",
        "/result/evidence/systemd/SubState",
    ] {
        let mut job = measured("failed");
        *job.pointer_mut(path).unwrap() = json!("different");
        assert_eq!(
            resources::attempt(&job)["measurement"],
            "unavailable",
            "{path}"
        );
    }
    for status in [
        "queued",
        "running",
        "unknown",
        "cancelled",
        "interrupted",
        "rejected",
    ] {
        let mut job = measured(status);
        if matches!(status, "cancelled" | "interrupted" | "rejected") {
            job["result"]["evidence"] = json!({"groupsEmpty":true,"workerStarted":false});
        }
        let value = resources::attempt(&job);
        assert_eq!(value["measurement"], "unavailable");
        assert!(value["actual"]
            .as_object()
            .unwrap()
            .values()
            .all(Value::is_null));
    }
    let mut remote = measured("succeeded");
    remote["executor"] = json!({"machineName":"Windows or Linux remote"});
    assert_eq!(resources::attempt(&remote)["measurement"], "unavailable");
    assert!(resources::mail(&remote).contains("Remote execution is not metered"));
}

/// YN-194: a Windows attempt's summary carries the peak its helper recorded,
/// and says it has no CPU or wall time; SSH and Mac stay unmeasured.
#[test]
fn a_windows_attempt_shows_its_job_objects_peak_and_nothing_it_did_not_measure() {
    let windows = |status: &str, limits: Value| {
        json!({"id":"j","attempt":"a1","status":status,"executor":{"kind":"windows","machineId":"windows"},
            "resources":{"cpuMillis":1000,"memoryMiB":256},
            "result":{"jobId":"j","attempt":"a1","status":status,"evidence":{"result":{"exitCode":0,"limits":limits}}}})
    };
    let done = windows("succeeded", json!({"memoryMiB":256,"held":{"jobMemoryLimitBytes":268435456},"peakJobMemoryBytes":81076224}));
    let value = resources::attempt(&done);
    assert_eq!(value["measurement"], "partial");
    assert_eq!(value["actual"]["memoryPeakMiB"], 81076224.0 / 1_048_576.0);
    for absent in ["cpuSeconds", "workerWallSeconds", "averageCpuCores"] {
        assert!(value["actual"][absent].is_null(), "{absent}");
    }
    assert_eq!(value["declared"]["memoryMiB"], 256);
    assert!(value["reason"].as_str().unwrap().contains("no CPU time") || value["reason"].as_str().unwrap().contains("not measured"));
    assert!(value["scope"].as_str().unwrap().contains("PeakJobMemoryUsed"));
    let mail = resources::mail(&done);
    // What the numbers measure is job_get's scope, not the mail's (YN-260).
    assert!(mail.contains("peak memory 77.32/256.00 MiB") && mail.contains("can be above the limit") && !mail.contains("PeakJobMemoryUsed"), "{mail}");
    assert!(!mail.contains("local worker cgroup"), "not the local scope: {mail}");
    // A failed attempt is measured too.
    assert_eq!(resources::attempt(&windows("failed", json!({"peakJobMemoryBytes":1048576})))["actual"]["memoryPeakMiB"], 1.0);
    // Started without limits (a v1 pin): no peak, and why.
    let bare = resources::attempt(&windows("succeeded", Value::Null));
    assert_eq!(bare["measurement"], "unavailable");
    assert!(bare["reason"].as_str().unwrap().contains("without limits"), "{bare}");
    // Not ended yet, or another attempt's result: nothing.
    assert_eq!(resources::attempt(&windows("running", json!({"peakJobMemoryBytes":1})))["measurement"], "unavailable");
    let mut other = done.clone();
    other["result"]["attempt"] = json!("a0");
    assert_eq!(resources::attempt(&other)["measurement"], "unavailable");
    // SSH machines and This Mac stay as they were (YN-83 meters SSH).
    for kind in ["ssh", "mac"] {
        let mut remote = done.clone();
        remote["executor"]["kind"] = json!(kind);
        assert_eq!(resources::attempt(&remote)["measurement"], "unavailable", "{kind}");
        assert!(resources::mail(&remote).contains("Remote execution is not metered"));
    }
}

fn budget(cpu: u64, memory: u64) -> Resources {
    Resources {
        cpu_millis: cpu,
        memory_mi_b: memory,
        swap_mi_b: 0,
    }
}
#[test]
fn request_capacity_subtracts_new_collector_once_and_obeys_host_ram() {
    let limit = budget(4000, 8192);
    let available = limit.available(&budget(2000, 4096).reservation());
    let capacity = resources::capacity(
        &limit,
        &available,
        &json!({"hostHeadroomMiB":512,"memoryAvailableMiB":2048}),
    );
    assert_eq!(available, budget(1900, 4032));
    assert_eq!(
        capacity["submission"]["maxRequest"],
        json!({"cpuMillis":3900,"memoryMiB":8128,"swapMiB":0})
    );
    assert_eq!(
        capacity["snapshot"]["maxRequest"],
        json!({"cpuMillis":1800,"memoryMiB":1472,"swapMiB":0})
    );
    assert_eq!(capacity["snapshot"]["meetsMinimum"], true);
    let roomy = resources::capacity(&limit, &available, &json!({"memoryAvailableMiB":100000}));
    assert_eq!(roomy["snapshot"]["maxRequest"]["memoryMiB"], 3968);
}

#[test]
fn capacity_minimum_unknown_host_and_saturated_budget_are_explicit() {
    for (cpu, memory, fits) in [
        (200, 128, true),
        (199, 128, false),
        (200, 127, false),
        (0, 0, false),
    ] {
        let b = budget(cpu, memory);
        let value = resources::capacity(
            &b,
            &b,
            &json!({"hostHeadroomMiB":0,"memoryAvailableMiB":1024}),
        );
        assert_eq!(value["submission"]["meetsMinimum"], fits);
        assert_eq!(value["snapshot"]["meetsMinimum"], fits);
    }
    let b = budget(200, 128);
    let unknown = resources::capacity(&b, &b, &json!({}));
    assert!(unknown["snapshot"]["maxRequest"]["memoryMiB"].is_null());
    assert!(unknown["snapshot"]["meetsMinimum"].is_null());
    assert_eq!(
        resources::capacity(&b, &budget(200, 64), &json!({}))["snapshot"]["meetsMinimum"],
        false
    );
    assert_eq!(
        resources::capacity(&b, &b, &json!({"memoryAvailableMiB":2111}))["snapshot"]
            ["meetsMinimum"],
        false
    );
    assert_eq!(
        resources::capacity(&b, &b, &json!({"memoryAvailableMiB":2176}))["snapshot"]
            ["meetsMinimum"],
        true
    );
    let huge = budget(u64::MAX, u64::MAX);
    assert_eq!(
        resources::capacity(&huge, &huge, &json!({}))["submission"]["maxRequest"],
        json!({"cpuMillis":256000,"memoryMiB":1048576,"swapMiB":0})
    );
}

fn lab() -> (tempfile::TempDir, Arc<Workspace>) {
    let dir = tempfile::tempdir().unwrap();
    let ws = Workspace::new(dir.path().join("data"), "/tmp".into(), "unused".into()).unwrap();
    let agent: AgentDetail = serde_json::from_value(json!({"agent":{"id":"a","name":"a","cwd":"/workspace","model":"test","color":"sage","status":"idle","createdAt":"now","updatedAt":"now","unreadCount":0,"pendingCount":0,"lastSeq":0,"reviewedSeq":0},"turns":[],"pending":[],"artifacts":[]})).unwrap();
    ws.store.insert(&agent).unwrap();
    ws.store
        .collaboration_call(
            None,
            "task_create",
            json!({"requestId":"task","title":"Resource test","status":"doing"}),
        )
        .unwrap();
    (dir, ws)
}
fn machine() -> Value {
    json!({"id":"local-test","suggestedBudget":{"cpuMillis":4000,"memoryMiB":8192,"swapMiB":0},"memoryAvailableMiB":10000,"hostHeadroomMiB":512})
}
fn mail(s: &Store) -> Vec<Value> {
    s.collaboration_call(Some("a"), "peer_read", json!({"limit":50}))
        .unwrap()["messages"]
        .as_array()
        .unwrap()
        .clone()
}

#[tokio::test]
async fn job_get_and_completion_mail_share_measured_failure_and_budget_keeps_available() {
    let (_dir, ws) = lab();
    let s = &ws.store;
    let input: Submit = serde_json::from_value(json!({"requestId":"job","taskId":"T-1","name":"Measure","cwd":"/workspace","argv":["/usr/bin/true"],"resources":{"cpuMillis":2000,"memoryMiB":512,"swapMiB":0}})).unwrap();
    let job = s
        .create_job(
            Some("a"),
            input,
            json!({"cwd":"/workspace"}),
            machine(),
            json!({"bootId":"boot"}),
        )
        .unwrap();
    let id = job["id"].as_str().unwrap();
    s.reserve_next_job(None, None, None).unwrap().unwrap();
    let b = s.job_budget_view(machine()).unwrap();
    assert_eq!(
        b["available"],
        json!({"cpuMillis":1900,"memoryMiB":7616,"swapMiB":0})
    );
    assert_eq!(
        b["requestCapacity"]["snapshot"]["maxRequest"],
        json!({"cpuMillis":1800,"memoryMiB":7552,"swapMiB":0})
    );
    assert!(b["requestCapacity"]["snapshot"]["observedAt"].is_string());
    assert!(s
        .update_job_evidence(id, result(&job, "failed", 64))
        .unwrap());
    let view = call(
        ws.clone(),
        Some("a".into()),
        "job_get".into(),
        json!({"jobId":id}),
    )
    .await
    .unwrap();
    assert_eq!(view["resourceSummary"]["actual"]["memoryPeakMiB"], 64.0);
    assert_eq!(view["resourceSummary"]["actual"]["averageCpuCores"], 0.5);
    let messages = mail(s);
    assert_eq!(messages.len(), 1);
    assert!(messages[0]["body"]
        .as_str()
        .unwrap()
        .contains("peak memory 64.00/512.00 MiB; average CPU 0.50/2.00 cores"));
    assert!(!s
        .update_job_evidence(id, result(&job, "failed", 64))
        .unwrap());
    assert_eq!(mail(s).len(), 1, "projection adds no new notification");
}

#[test]
fn run_resources_keep_failed_retries_separate_and_exclude_reused_producers() {
    let (_dir, ws) = lab();
    let s = &ws.store;
    let input: runs::RunSubmit = serde_json::from_value(json!({"requestId":"run","taskId":"T-1","name":"Resources","stages":[
        {"key":"cached","cwd":"/workspace","argv":["/usr/bin/true"],"resources":{"cpuMillis":2000,"memoryMiB":512,"swapMiB":0}},
        {"key":"work","cwd":"/workspace","argv":["/usr/bin/true"],"resources":{"cpuMillis":2000,"memoryMiB":512,"swapMiB":0},"retry":{"attempts":2,"exitCodes":[75]}}
    ]})).unwrap();
    // Store boundary: reuse was already verified by preparation. It has no new attempt.
    let prepared = input
        .stages
        .iter()
        .enumerate()
        .map(|(index, stage)| {
            let submit = input.submit(stage);
            let snapshot = json!({"cwd":"/workspace","git":{"head":"fixture"}});
            runs::Prepared {
                identity: runs::spec_identity(&submit, &snapshot, stage.needs()),
                submit,
                snapshot,
                reuse: if index == 0 {
                    Some(json!({"jobId":"old-producer","artifacts":[]}))
                } else {
                    None
                },
                guard_exclude: vec![],
                remote_capability: None,
            }
        })
        .collect();
    let run = s
        .create_run(
            Some("a"),
            input,
            prepared,
            machine(),
            json!({"bootId":"boot"}),
        )
        .unwrap();
    let first = s.reserve_next_job(None, None, None).unwrap().unwrap();
    assert!(s
        .update_job_evidence(first["id"].as_str().unwrap(), result(&first, "failed", 64))
        .unwrap());
    assert!(
        mail(s).is_empty(),
        "declared retry still suppresses its failure mail"
    );
    let second = s.reserve_next_job(None, None, None).unwrap().unwrap();
    assert!(s
        .update_job_evidence(
            second["id"].as_str().unwrap(),
            result(&second, "succeeded", 96)
        )
        .unwrap());
    let view = s.run(run["id"].as_str().unwrap()).unwrap();
    assert_eq!(view["status"], "succeeded");
    assert_eq!(view["stages"][0]["attempts"], json!([]));
    let attempts = view["stages"][1]["attempts"].as_array().unwrap();
    assert_eq!(attempts.len(), 2);
    assert_eq!(
        attempts[0]["resourceSummary"]["actual"]["memoryPeakMiB"],
        64.0
    );
    assert_eq!(
        attempts[1]["resourceSummary"]["actual"]["memoryPeakMiB"],
        96.0
    );
    assert!(
        view["resourceSummary"].is_null(),
        "no sum of peaks across attempts"
    );
    let messages = mail(s);
    assert_eq!(messages.len(), 1);
    let body = messages[0]["body"].as_str().unwrap();
    assert!(body.contains("Resources (2/2 attempts shown"));
    assert!(body.contains("work attempt 1") && body.contains("work attempt 2"));
    assert!(body.contains("64.00/512.00 MiB") && body.contains("96.00/512.00 MiB"));
    assert!(!body.contains("cached attempt"));
    s.advance_runs().unwrap();
    assert_eq!(mail(s).len(), 1);
}

#[test]
fn run_mail_is_bounded_without_aggregating_parallel_peaks() {
    let jobs = (1..=20)
        .map(|n| {
            let mut job = measured("succeeded");
            job["id"] = json!(format!("job-{n}"));
            job["result"]["jobId"] = job["id"].clone();
            job["run"] = json!({"stage":"work","attempt":n});
            job["finishedAt"] = json!(format!("{n:02}"));
            job
        })
        .collect();
    let text = resources::run_mail(&BTreeMap::from([("work".into(), jobs)]));
    assert!(text.contains("12/20 attempts shown"));
    assert!(!text.contains("work attempt 8 ("));
    assert!(text.contains("work attempt 9 (") && text.contains("work attempt 20 ("));
    assert_eq!(text.matches("peak memory 64.00/512.00").count(), 12);
}

#[test]
#[ignore = "Requires captured real synthetic Job evidence in YUZUNO_RESOURCE_FIXTURES"]
fn captured_worker_evidence_has_usable_resource_summary() {
    let path = std::env::var("YUZUNO_RESOURCE_FIXTURES").unwrap();
    let jobs: Vec<Value> = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    assert_eq!(jobs.len(), 2);
    for job in jobs {
        let summary = resources::attempt(&job);
        assert_eq!(summary["measurement"], "complete", "{summary}");
        assert!(summary["actual"]["memoryPeakMiB"].as_f64().unwrap() >= 16.0);
        assert!(summary["actual"]["cpuSeconds"].as_f64().unwrap() >= 0.35);
        assert!(summary["actual"]["workerWallSeconds"].as_f64().unwrap() > 0.0);
        println!("{} {} {summary}", job["id"], job["status"]);
    }
}

/// YN-194 (memo item 15): job_budget says what the first Job in the queue
/// waits for, how much it lacks, and which running Jobs hold that, with when
/// their timeout ends them and how long earlier runs of them took.
#[test]
fn the_budget_names_the_queue_head_what_it_lacks_and_who_holds_it() {
    let (_dir, ws) = lab();
    let s = &ws.store;
    let submit = |request: &str, name: &str, memory: u64| -> Value {
        let input: Submit = serde_json::from_value(json!({"requestId":request,"taskId":"T-1","name":name,"cwd":"/workspace",
            "argv":["python3","train.py"],"timeoutSeconds":3600,"resources":{"cpuMillis":1000,"memoryMiB":memory,"swapMiB":0}})).unwrap();
        s.create_job(Some("a"), input, json!({"cwd":"/workspace"}), machine(), json!({"bootId":"boot"})).unwrap()
    };
    assert!(s.job_budget_view(machine()).unwrap()["queueHead"].is_null(), "nothing queued");
    // An earlier run of the same Job, measured whole: 3 s of worker wall time.
    let earlier = submit("earlier", "Train", 4096);
    s.reserve_next_job(None, None, None).unwrap().unwrap();
    assert!(s.update_job_evidence(earlier["id"].as_str().unwrap(), result(&earlier, "succeeded", 64)).unwrap());
    // It runs again and holds 4096 MiB of the 8192 MiB budget.
    let running = submit("running", "Train", 4096);
    let mut held = s.reserve_next_job(None, None, None).unwrap().unwrap();
    held["status"] = json!("running");
    held["startedAt"] = json!("2026-11-16T10:00:00+00:00");
    super::store::save(&s.db.write().unwrap(), &held).unwrap();
    // A Windows Job of this PC holds 2112 MiB of the same budget.
    let windows = submit("windows", "Win", 2048);
    let mut win = s.reserve_next_job(None, None, None).unwrap().unwrap();
    win["status"] = json!("running");
    win["executor"] = json!({"kind": "windows", "machineId": "windows", "machineName": "Windows on this PC"});
    super::store::save(&s.db.write().unwrap(), &win).unwrap();
    // The next one needs more than is free: it waits, at the head.
    let big = submit("big", "Big", 6000);
    assert!(s.reserve_next_job(None, None, None).unwrap().is_none());
    let head = s.job_budget_view(machine()).unwrap()["queueHead"].clone();
    assert_eq!((head["jobId"].clone(), head["waits"].as_str()), (big["id"].clone(), Some("memory")), "{head}");
    assert_eq!(head["need"]["memoryMiB"], 6064);
    assert_eq!(head["free"]["memoryMiB"], 8192 - 4160 - 2112);
    assert_eq!(head["short"]["memoryMiB"], 6064 - (8192 - 4160 - 2112));
    assert!(head["reason"].as_str().unwrap().contains("Waiting for shared RAM reservation"));
    assert!(head["waitingSince"].is_string());
    let holder = &head["holders"][0];
    assert_eq!(holder["jobId"], running["id"]);
    assert_eq!(holder["typicalSeconds"], 3.0, "the median of earlier measured runs of the same Job");
    assert_eq!(holder["endsBy"], "2026-11-16T11:00:00+00:00");
    // The Windows Job holds part of what it lacks: it is named too (review 258e1012).
    assert_eq!(head["holders"][1]["jobId"], windows["id"], "{head}");
    assert_eq!(head["holders"].as_array().unwrap().len(), 2);
    assert!(head["scope"].as_str().unwrap().contains("not a forecast"));
    // The reason's tail ("… 0 MiB swap may start ahead of it") does not make it a swap wait.
    assert!(head["reason"].as_str().unwrap().contains("swap may start ahead"), "{head}");
}

/// YN-260: what a Job's and a run's completion mail add about resources, for
/// the before/after count (`cargo test --lib -- length_tests --nocapture`).
mod length_tests {
    use super::*;
    use std::collections::BTreeMap;

    /// Printed whole first, so one over its budget hides none of the others.
    fn check(lines: &[(&str, String, usize)]) {
        for (id, text, _) in lines {
            println!("YN260 {}", json!({"id":id,"text":text,"user":""}));
        }
        for (id, text, budget) in lines {
            assert!(text.chars().count() <= *budget, "{id}: {} > {budget}: {text}", text.chars().count());
        }
    }

    #[test]
    fn a_jobs_resource_line_stays_short() {
        let local = resources::mail(&measured("succeeded"));
        let windows = json!({"id":"j","attempt":"a1","status":"succeeded","executor":{"kind":"windows","machineId":"windows"},
            "resources":{"cpuMillis":1000,"memoryMiB":256},
            "result":{"jobId":"j","attempt":"a1","status":"succeeded","evidence":{"result":{"exitCode":0,
                "limits":{"memoryMiB":256,"held":{"jobMemoryLimitBytes":268435456},"peakJobMemoryBytes":81076224}}}}});
        let windows = resources::mail(&windows);
        let attempt = |n: u64| {
            let mut job = measured("succeeded");
            job["id"] = json!(format!("job-{n}"));
            job["finishedAt"] = json!(format!("2026-12-07T10:0{n}:00Z"));
            job["run"] = json!({"stage":"work","attempt":n});
            job
        };
        let all = BTreeMap::from([("work".to_owned(), vec![attempt(1), attempt(2)])]);
        check(&[("jobResources", local, 200), ("jobResourcesWindows", windows, 280), ("runResources", resources::run_mail(&all), 460)]);
    }
}
