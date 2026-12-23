//! Explicit work materials, snapshotted with the dispatch transaction. No
//! filesystem, Git, network or conversation inference belongs on this path.
use super::*;
use crate::commit_sha::{self, Form};

const REGISTERED_LIMIT: usize = 32_768;
const SNAPSHOT_LIMIT: usize = 131_072;

pub(super) fn validate(db: &Connection, value: &Value) -> Result<Value> {
    if value.is_null() {
        return Ok(Value::Null);
    }
    allowed(
        value,
        &[
            "acceptance",
            "repositoryId",
            "baseSha",
            "headSha",
            "baseline",
            "worktree",
            "references",
            "returnRequirements",
            "shaCheck",
        ],
    )?;
    // Core's own shaCheck (T-31) is bounded by its shape, not by this limit,
    // so a check Core attaches never makes a registration undispatchable.
    let mut given = value.clone();
    if let Some(object) = given.as_object_mut() {
        object.remove("shaCheck");
    }
    ensure!(
        given.to_string().len() <= REGISTERED_LIMIT,
        "invalid_input: materials exceed 32768 bytes; register concise references instead"
    );
    for (key, max) in [
        ("acceptance", 16_384),
        ("baseline", 1_024),
        ("worktree", 4_096),
        ("returnRequirements", 8_192),
    ] {
        optional_text(value, key, max)?;
    }
    for key in ["baseSha", "headSha"] {
        if let Some(sha) = optional_text(value, key, 64)? {
            // An abbreviation was resolved before the store (commit_sha::resolve_materials).
            ensure!(Form::Any.accepts(&sha), "invalid_input: {}", commit_sha::problem_resolved(key, &sha, Form::Any));
        }
    }
    sha_check_shape(&value["shaCheck"])?;
    if let Some(id) = value.get("repositoryId").filter(|v| !v.is_null()) {
        let id = id
            .as_i64()
            .filter(|id| *id > 0)
            .context("invalid_input: repositoryId must be a positive integer")?;
        let exists: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM github_repositories WHERE id=?1)",
            [id],
            |r| r.get(0),
        )?;
        ensure!(
            exists,
            "invalid_input: repositoryId is not a saved repository"
        );
    }
    let mut value = value.clone();
    if let Some(entries) = value.get_mut("references").filter(|v| !v.is_null()) {
        let entries = entries
            .as_array_mut()
            .context("invalid_input: references must be an array")?;
        ensure!(
            entries.len() <= 20,
            "invalid_input: at most 20 material references"
        );
        for reference in entries {
            allowed(
                reference,
                &["kind", "label", "url", "taskId", "activitySeq"],
            )?;
            let kind = required_text(reference, "kind", 32)?;
            ensure!(
                ["acceptance", "decision", "evidence"].contains(&kind.as_str()),
                "invalid_input: unknown reference kind"
            );
            required_text(reference, "label", 300)?;
            if reference.get("url").is_some() {
                ensure!(
                    reference.get("taskId").is_none() && reference.get("activitySeq").is_none(),
                    "invalid_input: choose url or task activity reference"
                );
                let raw = required_text(reference, "url", 4_096)?;
                let url =
                    reqwest::Url::parse(&raw).context("invalid_input: invalid reference URL")?;
                ensure!(
                    matches!(url.scheme(), "http" | "https") && url.host_str().is_some(),
                    "invalid_input: references require http(s) URLs"
                );
            } else {
                ensure!(
                    reference.get("taskId").is_some(),
                    "invalid_input: a reference needs url, or taskId with activitySeq"
                );
                let (id, _) = task_key(db, &required_text(reference, "taskId", 128)?)?;
                let seq = reference["activitySeq"]
                    .as_i64()
                    .filter(|s| *s > 0)
                    .context("invalid_input: a task reference needs activitySeq, the seq of one of that task's activities (task_get with view \"activity\": activities[].seq); or give url instead")?;
                let exists: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM collaboration_task_activity WHERE task_id=?1 AND seq=?2)", params![id, seq], |r| r.get(0))?;
                ensure!(
                    exists,
                    "invalid_input: {} has no activity with seq {seq}",
                    task_shown(db, &id)
                );
                reference["taskId"] = json!(task_number(db, &id)?);
            }
        }
    }
    Ok(value)
}

/// What Core's GitHub check said of each SHA (T-31), as the runtime writes it
/// (commit_sha::resolve_materials): {baseSha?, headSha?} of {state verified or
/// unverified, repositoryId, at, reason?}.
fn sha_check_shape(check: &Value) -> Result<()> {
    if check.is_null() {
        return Ok(());
    }
    let entries = check.as_object().context("invalid_input: shaCheck must be an object")?;
    for (key, entry) in entries {
        ensure!(["baseSha", "headSha"].contains(&key.as_str()), "invalid_input: shaCheck names only baseSha and headSha");
        allowed(entry, &["state", "repositoryId", "at", "reason"])?;
        ensure!(["verified", "unverified"].contains(&entry["state"].as_str().unwrap_or_default()),
            "invalid_input: shaCheck state is verified or unverified");
        ensure!(entry["repositoryId"].as_i64().is_some(), "invalid_input: shaCheck names its repositoryId");
        required_text(entry, "at", 64)?;
        optional_text(entry, "reason", commit_sha::REASON_BYTES)?;
    }
    Ok(())
}

/// `materials` with `check` (from the runtime, T-31) over what they already
/// said, kept only for the SHAs they still name. Without either, unchanged.
pub(super) fn with_check(mut materials: Value, check: &Value) -> Value {
    let Some(object) = materials.as_object_mut() else { return materials };
    let mut entries = object.remove("shaCheck").and_then(|v| v.as_object().cloned()).unwrap_or_default();
    if let Some(check) = check.as_object() {
        entries.extend(check.clone());
    }
    entries.retain(|key, _| object.get(key).is_some_and(Value::is_string));
    if !entries.is_empty() {
        object.insert("shaCheck".into(), Value::Object(entries));
    }
    materials
}

/// Explicit SHAs are checked where they are registered (T-29), as a dispatch
/// checks them (snapshot): they need their repositoryId, and that repository
/// linked to this task or its Project. Called once the task and its Project are
/// as the call leaves them; a refusal rolls the whole call back. Materials
/// without SHAs are checked at dispatch, as before.
pub(super) fn check_shas(db: &Connection, task: &str, materials: &Value) -> Result<()> {
    let named: Vec<&str> = ["baseSha", "headSha"].into_iter().filter(|key| !materials[*key].is_null()).collect();
    if named.is_empty() {
        return Ok(());
    }
    let Some(id) = materials["repositoryId"].as_i64() else {
        bail!("invalid_input: explicit base/head requires an explicit repositoryId: materials give {} but no repositoryId. \
            Add the saved repository's id (github_repositories lists them); it must be linked to this task or its Project",
            named.join(" and "));
    };
    let linked: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM github_project_repos p JOIN project_tasks t ON t.project_id=p.project_id
            WHERE t.task_id=?1 AND p.repo_id=?2)
        OR EXISTS(SELECT 1 FROM github_task_links l JOIN github_objects o ON o.id=l.object_id WHERE l.task_id=?1 AND o.repo_id=?2)",
        params![task, id],
        |r| r.get(0),
    )?;
    ensure!(
        linked,
        "invalid_input: selected repository must be linked to this task or its Project: repository {id} is in neither. \
        Link one of its pull requests or issues to this task (github_links), or give the task a Project that has the repository"
    );
    Ok(())
}

impl Store {
    /// The input `actor` gave the `operation` call that `request` already
    /// answered, as the store saved it, or None (T-31): a retry of it replays
    /// that answer, so the runtime need ask GitHub nothing for it.
    pub(crate) fn answered_input(&self, actor: Option<&str>, operation: &str, request: &str) -> Result<Option<Value>> {
        let db = self.db.read()?;
        let actor = actor.map_or_else(|| "user".to_owned(), |id| format!("agent:{id}"));
        let raw: Option<String> = db.query_row("SELECT input_json FROM collaboration_requests WHERE actor=?1 AND operation=?2 AND request_id=?3",
            params![actor, operation, request], |r| r.get(0)).optional()?;
        raw.map(|raw| serde_json::from_str(&raw).map_err(Into::into)).transpose()
    }

    /// A task's registered materials, or null: what a dispatch takes where it
    /// overrides nothing, so where it resolves and checks SHAs (T-164, T-31).
    /// An unknown task has none here; the dispatch itself says it is unknown.
    pub(crate) fn registered_materials(&self, task: &str) -> Result<Value> {
        let db = self.db.read()?;
        let Ok((id, _)) = task_key(&db, task) else { return Ok(Value::Null) };
        Ok(registered(&db, &id)?["value"].clone())
    }
}

/// An old typed task rewrite cannot erase explicit registration history.
pub(super) fn registered(db: &Connection, task: &str) -> Result<Value> {
    let raw: Option<String> = db
        .query_row(
            "SELECT data FROM collaboration_task_activity
        WHERE task_id=?1 AND json_extract(data,'$.kind') IN ('created','updated')
        AND json_type(data,'$.changes.materials') IS NOT NULL ORDER BY seq DESC LIMIT 1",
            [task],
            |r| r.get(0),
        )
        .optional()?;
    let Some(raw) = raw else {
        return Ok(Value::Null);
    };
    let activity: Value = serde_json::from_str(&raw)?;
    Ok(
        json!({"value":activity["changes"]["materials"],"taskVersion":activity["taskVersion"],
        "activitySeq":activity["seq"],"at":activity["at"],"actor":activity["actor"],"source":activity["source"]}),
    )
}

/// The worktree a dispatch with `input` names (T-34): its own materials'
/// when they say, else the task's registered ones', as `snapshot` reads them.
pub(super) fn worktree(db: &Connection, task: &str, input: &Value) -> Result<Option<String>> {
    let worktree = match input.get("materials") {
        Some(Value::Null) => Value::Null,
        Some(given) if given.get("worktree").is_some() => given["worktree"].clone(),
        _ => registered(db, task)?["value"]["worktree"].clone(),
    };
    Ok(worktree.as_str().filter(|w| !w.trim().is_empty()).map(str::to_owned))
}

pub(super) fn read(db: &Connection, task: &str, dispatch: &str) -> Result<Value> {
    let raw: Option<String> = db.query_row("SELECT json_extract(data,'$.materials') FROM collaboration_task_activity
        WHERE task_id=?1 AND json_extract(data,'$.kind')='dispatched' AND json_extract(data,'$.dispatch.id')=?2
        AND json_type(data,'$.materials')='object' ORDER BY seq DESC LIMIT 1", params![task, dispatch], |r| r.get(0)).optional()?;
    serde_json::from_str(&raw.context("dispatch_materials_not_found: no materials for this task and dispatch; legacy dispatches may have none")?).map_err(Into::into)
}

/// What a template dispatch's executor gets beyond the task's own materials
/// (T-34): its template with its instructions, its Project's handover
/// document, and Core's summary of the task's past.
pub(super) struct ColdStart {
    pub(super) template: Value,
    pub(super) handover: Option<Value>,
    pub(super) summary: String,
}

pub(super) fn snapshot(db: &Connection, task: &SharedTask, input: &Value, sha_check: &Value, cold: Option<ColdStart>) -> Result<Value> {
    let dispatch = task
        .dispatch
        .as_ref()
        .context("Missing dispatch identity")?;
    let mut registration = registered(db, &task.id)?;
    let overrides = input
        .get("materials")
        .map(|v| validate(db, v))
        .transpose()?;
    let mut effective = registration["value"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    if let Some(overrides) = &overrides {
        if overrides.is_null() {
            effective.clear();
        } else {
            effective.extend(overrides.as_object().unwrap().clone());
        }
    }
    // A registered entry still holds for the SHA it was made of in the
    // repository this dispatch takes; an SHA an override names was checked
    // anew, and what this dispatch asked again replaces what it says.
    let repository = effective.get("repositoryId").cloned().unwrap_or(Value::Null);
    if let Some(entries) = effective.get_mut("shaCheck").and_then(Value::as_object_mut) {
        let overridden = |key: &str| overrides.as_ref().and_then(Value::as_object).is_some_and(|o| o.contains_key(key));
        entries.retain(|key, entry| entry["repositoryId"] == repository && !overridden(key));
    }
    let effective = validate(db, &with_check(Value::Object(effective), sha_check))?;
    if let Some(source) = registration.as_object_mut() {
        source.remove("value");
    }
    let overridden_fields = overrides.as_ref().map(|v| {
        v.as_object()
            .map(|o| o.keys().cloned().collect::<Vec<_>>())
            .unwrap_or_else(|| vec!["* (cleared)".into()])
    });
    ensure!(
        (effective["baseSha"].is_null() && effective["headSha"].is_null())
            || !effective["repositoryId"].is_null(),
        "invalid_input: explicit base/head requires an explicit repositoryId"
    );
    let project: Option<String> = db.query_row("SELECT json_object('id',p.id,'name',json_extract(p.data,'$.name'),'updatedAt',json_extract(p.data,'$.updatedAt'),'archivedAt',json_extract(p.data,'$.archivedAt')) FROM projects p JOIN project_tasks t ON t.project_id=p.id WHERE t.task_id=?1", [&task.id], |r| r.get(0)).optional()?;
    let project: Value = project
        .map(|p| serde_json::from_str(&p))
        .transpose()?
        .unwrap_or(Value::Null);
    let mut repos = db.prepare("SELECT json_object('id',r.id,'fullName',json_extract(r.data,'$.fullName'),'url',json_extract(r.data,'$.url'),'observedAt',json_extract(r.data,'$.syncedAt')) FROM github_repositories r JOIN github_project_repos p ON p.repo_id=r.id WHERE p.project_id=?1 ORDER BY r.id LIMIT 21")?;
    let repositories = repos
        .query_map([project["id"].as_str()], |r| r.get::<_, String>(0))?
        .map(|r| Ok(serde_json::from_str::<Value>(&r?)?))
        .collect::<Result<Vec<_>>>()?;
    ensure!(
        repositories.len() <= 20,
        "materials_too_large: more than 20 repositories; narrow saved associations"
    );
    let mut query = db.prepare("SELECT json_object('id',o.id,'repositoryId',o.repo_id,'repository',json_extract(r.data,'$.fullName'),'kind',o.kind,'number',o.number,'baseSha',json_extract(o.data,'$.snapshot.baseSha'),'headSha',json_extract(o.data,'$.snapshot.headSha'),'baseBranch',json_extract(o.data,'$.snapshot.baseBranch'),'headBranch',json_extract(o.data,'$.snapshot.headBranch'),'state',json_extract(o.data,'$.snapshot.state'),'observedAt',json_extract(o.data,'$.snapshot.observedAt'),'syncedAt',json_extract(o.data,'$.syncedAt'),'hasError',json_extract(o.data,'$.error') IS NOT NULL) FROM github_task_links l JOIN github_objects o ON o.id=l.object_id JOIN github_repositories r ON r.id=o.repo_id WHERE l.task_id=?1 ORDER BY o.repo_id,o.kind,o.number LIMIT 31")?;
    let mut links = query
        .query_map([&task.id], |r| r.get::<_, String>(0))?
        .map(|r| Ok(serde_json::from_str::<Value>(&r?)?))
        .collect::<Result<Vec<_>>>()?;
    ensure!(
        links.len() <= 30,
        "materials_too_large: more than 30 links; narrow saved associations"
    );
    for link in &mut links {
        link["url"] = json!(format!(
            "https://github.com/{}/{}/{}",
            link["repository"].as_str().unwrap_or(""),
            if link["kind"] == "pull" {
                "pull"
            } else {
                "issues"
            },
            link["number"]
        ));
        let old = link["syncedAt"]
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .is_none_or(|at| chrono::Utc::now().signed_duration_since(at).num_seconds() > 180);
        link["stale"] = json!(old || link["hasError"] == 1);
    }
    if let Some(id) = effective["repositoryId"].as_i64() {
        ensure!(
            repositories.iter().any(|r| r["id"] == id)
                || links.iter().any(|l| l["repositoryId"] == id),
            "invalid_input: selected repository must be linked to this task or its Project"
        );
    }
    let supplement = optional_text(input, "body", 16_384)?.unwrap_or_default();
    let mut snapshot = json!({"schemaVersion":1,"dispatchId":dispatch.id,"capturedAt":dispatch.dispatched_at,
        "task":{"id":task_number(db, &task.id)?,"version":task.version,"title":task.title,"description":task.description,"progress":task.progress,"blocker":task.blocker,"updatedAt":task.updated_at},
        "project":project,"repositories":repositories,"github":links,"registeredSource":registration,"overriddenFields":overridden_fields,"effective":effective,
        "supplement":supplement,"returnTo":dispatch.notification_recipient,"requestedBy":dispatch.requested_by,"executor":dispatch.executor,
        "source":dispatch.source,"latestTask":{"taskId":task_number(db, &task.id)?},
        "returnRequirementsDefault":"Report the outcome and evidence on this task: task_submit_result with the original dispatchId notifies the dispatcher, so no peer_send. Submitting is not approval, merge or release."});
    if let Some(cold) = cold {
        snapshot["template"] = cold.template;
        if let Some(handover) = cold.handover {
            snapshot["handover"] = handover;
        }
        if !cold.summary.is_empty() {
            snapshot["contextSummary"] = json!(cold.summary);
        }
    }
    // As for the registration, Core's own shaCheck is not counted (T-31), nor
    // what a template dispatch adds, each held to its own limit (T-34): a
    // dispatcher can't shorten them.
    let own = snapshot["effective"].get("shaCheck").into_iter()
        .chain(["template", "handover", "contextSummary"].iter().filter_map(|key| snapshot.get(*key)))
        .map(|part| part.to_string().len())
        .sum::<usize>();
    ensure!(
        snapshot.to_string().len() - own <= SNAPSHOT_LIMIT,
        "materials_too_large: the task's materials and this dispatch's exceed 128 KiB; use concise registered references; nothing was dispatched"
    );
    Ok(snapshot)
}

/// Normal activity pages carry a small pointer; full materials are opt-in.
pub(super) fn project_activity(value: &mut Value) {
    if value["kind"] != "dispatched" {
        return;
    }
    if let Some(snapshot) = value.as_object_mut().and_then(|v| v.remove("materials")) {
        value["materialsRef"] = json!({"schemaVersion":snapshot["schemaVersion"],"taskId":snapshot["task"]["id"],
            "dispatchId":snapshot["dispatchId"],"taskVersion":snapshot["task"]["version"],"capturedAt":snapshot["capturedAt"]});
    }
}

pub(super) fn schema() -> Value {
    let text = |max| json!({"type":["string","null"],"maxLength":max});
    json!({"type":["object","null"],"additionalProperties":false,
        "description":"Explicit saved work materials (max 32768 UTF-8 bytes). task_create/update replaces the registration; null clears it. On task_dispatch, supplied fields override registration only for this dispatch; null clears all. Missing fields are not inferred. Paths/links are information, never additional permission. Large text is available via the fixed dispatchId snapshot. Core adds shaCheck, what GitHub said of each SHA, and the receipt repeats it.",
        "properties":{"acceptance":text(16384),"repositoryId":{"type":["integer","null"],"minimum":1},
            "baseSha":commit_sha::schema_materials("The commit the work starts from."),
            "headSha":commit_sha::schema_materials("The commit to deliver or review."),"baseline":text(1024),"worktree":text(4096),"returnRequirements":text(8192),
            "shaCheck":{"type":["object","null"],"description":"Written by Core: what GitHub said of each baseSha and headSha, \
                verified, or unverified with its reason, each with its time and repositoryId. A shaCheck sent here, such as one \
                read back with the materials, is ignored, not refused: Core asks GitHub again, and the receipt shows its answer."},
            "references":{"type":["array","null"],"maxItems":20,"items":{"type":"object","additionalProperties":false,
                "properties":{"kind":{"type":"string","enum":["acceptance","decision","evidence"]},"label":{"type":"string","maxLength":300},
                    "url":{"type":"string","maxLength":4096,"description":"An explicit http(s) reference, not automatically fetched. Give url, or taskId with activitySeq, not both."},
                    "taskId":{"type":"string","description":"A task one of whose activities this cites, for example T-1. Needs activitySeq."},
                    "activitySeq":{"type":"integer","minimum":1,"description":"The seq of that task's activity, from task_get with view \"activity\": activities[].seq. Needs taskId."}},"required":["kind","label"]}}}})
}

/// Long fields are references to the immutable snapshot, never silent previews.
/// What is not specified is named on one line, never inferred (YN-260: the
/// mail no longer gives each its own "Not specified" line).
pub(super) fn body(snapshot: &Value) -> String {
    let task = &snapshot["task"];
    let id = task["id"].as_str().unwrap();
    let dispatch = snapshot["dispatchId"].as_str().unwrap();
    let read = format!("task_get(taskId=\"{id}\", dispatchId=\"{dispatch}\")");
    let mut out = format!(
        "Work on task {id}: {}\nAs dispatched (task v{} at {}), its frozen materials are {read}: keep this dispatchId. task_get(taskId=\"{id}\") reads the latest task.\n",
        task["title"].as_str().unwrap(),
        task["version"],
        snapshot["capturedAt"].as_str().unwrap()
    );
    let mut unspecified: Vec<&str> = Vec::new();
    let mut field = |label: &str, name: &'static str, value: &Value, path: &str, limit: usize| {
        let text = match value.as_str().filter(|s| !s.trim().is_empty()) {
            None => {
                unspecified.push(name);
                return;
            }
            Some(s) if s.len() <= limit => s.to_owned(),
            Some(s) => format!(
                "{} bytes; read {read} → dispatchMaterials.{path} (full fixed value)",
                s.len()
            ),
        };
        out.push_str(&format!("\n{label}: {text}\n"));
    };
    field(
        "Goal / scope",
        "goal",
        &task["description"],
        "task.description",
        2_000,
    );
    field(
        "Acceptance",
        "acceptance",
        &snapshot["effective"]["acceptance"],
        "effective.acceptance",
        1_500,
    );
    field(
        "Baseline",
        "baseline",
        &snapshot["effective"]["baseline"],
        "effective.baseline",
        500,
    );
    field(
        "Worktree (information, not permission)",
        "worktree",
        &snapshot["effective"]["worktree"],
        "effective.worktree",
        500,
    );
    field(
        "Return requirements",
        "return requirements",
        &snapshot["effective"]["returnRequirements"],
        "effective.returnRequirements",
        1_000,
    );
    field(
        "This dispatch's additional instructions",
        "additional instructions",
        &snapshot["supplement"],
        "supplement",
        2_000,
    );
    // A general executor (YN-2) has no template: its instructions are the
    // handover and this task's materials.
    if snapshot["template"]["source"] == "builtin" {
        field(
            "Executor",
            "executor",
            &json!("General executor, made from the defaults for new Agents; no template, so its instructions are the Project handover and this task's materials"),
            "template",
            200,
        );
    } else if snapshot["template"].is_object() {
        // A template dispatch's executor gets its template's instructions (T-34).
        let template = &snapshot["template"];
        field(
            "Executor template",
            "executor template",
            &json!(format!("{} ({})", template["label"].as_str().unwrap_or_default(), template["id"].as_str().unwrap_or_default())),
            "template",
            200,
        );
        field("Its instructions", "its instructions", &template["instructions"], "template.instructions", 2_000);
        // How its work is delivered and its steps (YN-23); materials from
        // before carry neither.
        if let Some(mode) = template["deliveryMode"].as_str() {
            field("Delivery", "delivery", &json!(delivery_text(mode)), "template.deliveryMode", 200);
        }
        if let Some(steps) = template["steps"].as_array().filter(|steps| !steps.is_empty()) {
            field("Steps (descriptive: Core does not track them)", "steps", &json!(steps_text(steps)), "template.steps", 3_000);
        }
    }
    // The kind of model its work wants and whose that is (YN-70): its
    // template's, or this dispatch's own, a general executor's too.
    if let Some(tier) = snapshot["template"]["tier"].as_str() {
        field("Tier", "tier", &json!(tier_text(tier, snapshot["template"]["tierSource"].as_str())), "template.tier", 200);
    }
    // The routing candidate this dispatch designated and what became of it (R-112 M9).
    if snapshot["template"]["designation"].is_object() {
        field("Designated model", "designated model", &json!(designation_text(&snapshot["template"]["designation"])), "template.designation", 600);
    }
    // Read whole from the materials, never in the mail (T-34).
    if snapshot["handover"].is_object() {
        field("Project handover", "Project handover", &snapshot["handover"]["markdown"], "handover.markdown", 0);
    }
    if snapshot["contextSummary"].is_string() {
        field("What happened so far", "what happened so far", &snapshot["contextSummary"], "contextSummary", 0);
    }
    // With what Core's GitHub check said of it (T-31).
    let sha = |key: &str| {
        let value = snapshot["effective"][key].as_str()?;
        let entry = &snapshot["effective"]["shaCheck"][key];
        Some(match entry["state"].as_str() {
            Some("verified") => format!("{value} (found on GitHub at {})", entry["at"].as_str().unwrap_or_default()),
            Some(_) => format!("{value} (not checked on GitHub: {})", entry["reason"].as_str().unwrap_or("unknown")),
            None => format!("{value} (not checked on GitHub)"),
        })
    };
    out.push('\n');
    match snapshot["effective"]["repositoryId"].as_i64() {
        Some(repository) => out.push_str(&format!("Selected repository: {repository}\n")),
        None => out.push_str("Repository: not specified; do not choose by cwd or guess among repositories.\n"),
    }
    for (key, label, name) in [("baseSha", "Explicit base SHA", "base SHA"), ("headSha", "Explicit head SHA", "head SHA")] {
        match sha(key) {
            Some(value) => out.push_str(&format!("{label}: {value}\n")),
            None => unspecified.push(name),
        }
    }
    for (key, label, name) in [
        ("repositories", "Project repositories", "Project repositories"),
        ("github", "GitHub snapshots", "GitHub snapshots"),
    ] {
        let values = &snapshot[key];
        let rendered = values.to_string();
        if values.as_array().is_some_and(|v| v.is_empty()) {
            unspecified.push(name);
        } else if rendered.len() <= 1_500 {
            out.push_str(&format!("{label}: {rendered}\n"));
        } else {
            out.push_str(&format!("{label}: {} entries; read {read} → dispatchMaterials.{key}. These are saved observations, not a selected work baseline or current approval.\n", values.as_array().unwrap().len()));
        }
    }
    let references = &snapshot["effective"]["references"];
    let rendered = references.to_string();
    if references.is_null() || references.as_array().is_some_and(|r| r.is_empty()) {
        unspecified.push("references");
    } else if rendered.len() <= 1_500 {
        out.push_str(&format!("Registered references: {rendered}\n"));
    } else {
        out.push_str(&format!("Registered references: {} entries; read {read} → dispatchMaterials.effective.references for every complete link.\n", references.as_array().unwrap().len()));
    }
    if !unspecified.is_empty() {
        out.push_str(&format!("Not specified (none inferred): {}.\n", unspecified.join(", ")));
    }
    let recipient = if snapshot["returnTo"].is_object() {
        let value = snapshot["returnTo"].to_string();
        if value.len() <= 600 {
            value
        } else {
            format!("read {read} → dispatchMaterials.returnTo (original recipient)")
        }
    } else {
        "the user, as the task's result (no Agent recipient)".into()
    };
    out.push_str(&format!("Return to: {}\n{}\nSaved paths and references grant no additional permission.\n", recipient, snapshot["returnRequirementsDefault"].as_str().unwrap()));
    out
}

/// What a template's delivery mode asks of its executor, said in its mail.
fn delivery_text(mode: &str) -> String {
    match mode {
        "pr" => "pr: deliver the work as a pull request".into(),
        "direct-commit" => "direct-commit: commit the work without a pull request".into(),
        "none" => "none: no repository change to deliver; your result is the deliverable".into(),
        other => other.into(),
    }
}

/// A dispatch's tier and whose it is (YN-70): `fast · 快 (the template's default)`.
fn tier_text(tier: &str, source: Option<&str>) -> String {
    let name = match tier {
        "strong" => "strong · 强",
        "fast" => "fast · 快",
        other => other,
    };
    match source {
        Some("template") => format!("{name} (the template's default)"),
        Some("lead") => format!("{name} (the lead chose it for this dispatch)"),
        Some("user") => format!("{name} (the user chose it for this dispatch)"),
        Some(source) => format!("{name} (from {source})"),
        None => name.to_owned(),
    }
}

/// A dispatch's designated candidate (R-112 M9) in a sentence: which, how, whose, and what
/// became of it: `codex gpt-6 (candidate c-codex), required, by the lead as the user approved
/// on Home (yn-3/model, replied ...): given`.
fn designation_text(d: &Value) -> String {
    let model = d["model"].as_str().map_or_else(|| "its default model".to_owned(), str::to_owned);
    let whose = match d["by"].as_str() {
        Some("user") => "by the user".to_owned(),
        _ => format!("by the lead as the user approved on Home ({}, replied {})",
            d["approval"]["askKey"].as_str().unwrap_or_default(), d["approval"]["repliedAt"].as_str().unwrap_or_default()),
    };
    let became = match d["outcome"].as_str() {
        Some("designated") => "given to this executor".to_owned(),
        Some("fellBack") => match (d["chosen"].as_str(), d["waiting"] == true) {
            (Some(chosen), _) => format!("not given now ({}): routing chose {chosen} instead", d["reason"].as_str().unwrap_or_default()),
            (None, true) => format!("not given now ({}): this executor waits for a candidate, that one first", d["reason"].as_str().unwrap_or_default()),
            (None, false) => format!("not given now ({}): made as without routing", d["reason"].as_str().unwrap_or_default()),
        },
        Some(other) => other.to_owned(),
        None => "not read yet".to_owned(),
    };
    format!("{} {model} (candidate {}), {}, {whose}: {became}", d["harness"].as_str().unwrap_or_default(),
        d["candidate"].as_str().unwrap_or_default(), d["mode"].as_str().unwrap_or_default())
}

/// A template's steps on one line: `materials → work: Write the note → gate
/// (user): Approve it → review ×2`.
fn steps_text(steps: &[Value]) -> String {
    steps.iter().map(|step| {
        let mut text = step["kind"].as_str().unwrap_or_default().to_owned();
        if step["kind"] == "gate" {
            text.push_str(&format!(" ({})", step["approver"].as_str().unwrap_or("user")));
        }
        if let Some(rounds) = step["rounds"].as_i64().filter(|n| *n > 1) {
            text.push_str(&format!(" ×{rounds}"));
        }
        if let Some(label) = step["label"].as_str() {
            text.push_str(&format!(": {label}"));
        }
        text
    }).collect::<Vec<_>>().join(" → ")
}

#[cfg(test)]
mod tests;
