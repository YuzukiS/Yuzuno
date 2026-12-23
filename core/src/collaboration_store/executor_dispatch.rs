//! A task dispatched to a new executor (T-34, executor model phase 1;
//! docs/executor-model.md): Core creates the Agent the task goes to, from an
//! executor template, or, with no `templateId`, as a general executor made
//! from the defaults for new Agents (YN-2). Each
//! such dispatch is a row of its own, keyed by its caller and requestId and
//! written before the Agent exists, so a retry finds it and never makes a
//! second Agent:
//! `pending` (checked, the Agent's id chosen) → `created` (the Agent exists,
//! an executor, written in the transaction that inserts its record) →
//! `dispatched` (the task is its, in the store's own task_dispatch
//! transaction); or `failed`, with why, the Agent it made closed but kept.
//! The runtime's side is executor_dispatch.rs. A dispatched executor waits
//! for its slot (executor_slots.rs, T-35) from that same transaction.
use super::{
    actor_context, allowed, check_version, dispatch_materials, load_task, normalize_task_input, optional_text,
    required_text, take_sha_check, task_number, TaskActor,
};
use crate::{executor_templates::Template, model::now, store::{InTransaction, Sel, Store}};
use anyhow::{bail, ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

/// Runs on every open, as the other collaboration tables do. No column
/// references an Agent: the row stays when its Agent is deleted.
pub(super) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS executor_dispatches(
            actor TEXT NOT NULL, request_id TEXT NOT NULL, input_json TEXT NOT NULL,
            task_id TEXT NOT NULL, template_id TEXT NOT NULL, project_id TEXT, machine_id TEXT NOT NULL,
            -- The template the executor is made from, as its dispatch's materials give it.
            template_json TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            state TEXT NOT NULL CHECK(state IN ('pending','created','dispatched','failed')),
            error TEXT, dispatch_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
            PRIMARY KEY(actor,request_id));
        CREATE INDEX IF NOT EXISTS executor_dispatches_agent ON executor_dispatches(agent_id);",
    )?;
    // T-35 S3b: how `auto` chose its machine (executor_choice.rs); none for
    // a machine the dispatch or its template named.
    let has: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('executor_dispatches') WHERE name='choice_json')", [], |r| r.get(0))?;
    if !has {
        db.execute_batch("ALTER TABLE executor_dispatches ADD COLUMN choice_json TEXT")?;
    }
    // YN-34 S3b2: why routing chose its candidate, or that it waits for one.
    let has: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('executor_dispatches') WHERE name='route_json')", [], |r| r.get(0))?;
    if !has {
        db.execute_batch("ALTER TABLE executor_dispatches ADD COLUMN route_json TEXT")?;
    }
    Ok(())
}

/// What a dispatch knows of this Core host's default Jobs budget, which
/// `auto` ranks it by while none is saved: not yet read, or read (none when
/// it couldn't be). It is read outside the dispatch's transaction, and only
/// for a dispatch that chooses its machine (R1 94ba0ebd).
#[derive(Clone, Copy, Debug)]
pub(crate) enum LocalDefault<'a> {
    Unread,
    Read(Option<&'a Value>),
}

/// A dispatch choosing its machine needs this Core host's default Jobs
/// budget, unread so far; nothing of it was written. The caller reads it and
/// begins again with it (executor_dispatch.rs).
#[derive(Debug)]
pub(crate) struct NeedsLocalBudget;

impl std::fmt::Display for NeedsLocalBudget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("this dispatch chooses its machine, and needs this Core host's default Jobs budget first")
    }
}

impl std::error::Error for NeedsLocalBudget {}

/// The caller as the collaboration receipts key it.
pub(crate) fn actor_key(actor: &TaskActor) -> String {
    if actor.kind == "agent" { format!("agent:{}", actor.id) } else { "user".into() }
}

/// The store's task_dispatch of this dispatch, once its executor exists.
#[derive(Debug)]
pub(crate) struct Dispatch {
    pub(crate) actor: String,
    pub(crate) request_id: String,
    pub(crate) agent_id: String,
    /// The caller's input, to that Agent: a retry of it is the same request.
    pub(crate) input: Value,
}

/// An executor to create, then dispatch the task to.
#[derive(Debug)]
pub(crate) struct Plan {
    pub(crate) dispatch: Dispatch,
    pub(crate) template: Template,
    pub(crate) name: String,
    /// The machine it runs on: `local`, or a registered machine's id.
    pub(crate) machine: String,
    /// Where it may work, in order: on this host, the dispatch's worktree,
    /// then its Project's folder, the first that is a folder here holding;
    /// on another machine, its Project's folder there (D8).
    pub(crate) folders: Vec<String>,
    pub(crate) project_id: Option<String>,
    task_id: String,
    /// The account or key routing chose (YN-34 S3b2), set once the executor exists.
    pub(crate) profile: Option<crate::routing_launch::RuntimeProfile>,
}

/// What a template dispatch does next.
pub(crate) enum Next {
    Create(Box<Plan>),
    /// Its executor exists: dispatch the task to it, or replay the answer
    /// that did.
    Dispatch(Dispatch),
}

impl Plan {
    /// What creating the executor writes with its record: its role, and the
    /// row moved on to `created`. A row that ended meanwhile (a restart
    /// failed it) leaves no Agent.
    pub(crate) fn then(&self) -> InTransaction {
        let (actor, request, agent) = (self.dispatch.actor.clone(), self.dispatch.request_id.clone(), self.dispatch.agent_id.clone());
        // A general executor (YN-2) has no template: its role names none.
        let template = Some(self.template.id.clone()).filter(|id| !id.is_empty());
        let (project, task) = (self.project_id.clone(), self.task_id.clone());
        // An OpenCode or dsh executor's permission level, which each start of its server
        // or its dsh reads (permission_levels.rs, YN-56 S3, YN-119 §3.6); another harness
        // takes it as its own permission, but read-only is kept on every harness: each
        // start applies more than a mode (YN-74 ④b).
        let level = self.template.permission_level.clone()
            .filter(|level| crate::permission_levels::kept_as_level(self.template.harness(), level));
        Box::new(move |db| {
            let at = now();
            let moved = db.execute(
                "UPDATE executor_dispatches SET state='created',updated_at=?4
                 WHERE actor=?1 AND request_id=?2 AND agent_id=?3 AND state='pending'",
                params![actor, request, agent, at],
            )?;
            ensure!(moved == 1, "dispatch_failed: this dispatch ended while its executor was being created");
            db.execute(
                "INSERT INTO agent_roles(agent_id,kind,project_id,template_id,task_id,created_by,created_at,updated_at)
                 VALUES(?1,'executor',?2,?3,?4,?5,?6,?6)",
                params![agent, project, template, task, actor, at],
            )?;
            if let Some(level) = &level {
                db.execute("INSERT INTO agent_permission_levels(agent_id,level,updated_at) VALUES(?1,?2,?3)
                    ON CONFLICT(agent_id) DO UPDATE SET level=excluded.level, updated_at=excluded.updated_at", params![agent, level, at])?;
            }
            Ok(())
        })
    }
}

/// The registered machine `machine` names, for an executor of `harness`;
/// none for this Core host (T-35 S3a). A Codex executor can't run on a
/// contained machine, which keeps no ~/.codex of its own (remote.rs).
fn remote_machine(db: &Connection, machine: &str, harness: &str) -> Result<Option<crate::remote::RemoteMachine>> {
    if machine == "local" {
        return Ok(None);
    }
    let raw: Option<String> = db.query_row("SELECT data FROM machines WHERE id=?1", [machine], |r| r.get(0)).optional()?;
    // The refusal names where it could run instead (YN-37), by id and name only.
    let Some(raw) = raw else {
        bail!("machine_not_found: no registered machine is {machine}; this executor can run on {}. machines_list lists them",
            crate::machine_list::usable_for(db, harness)?);
    };
    let remote: crate::remote::RemoteMachine = serde_json::from_str(&raw)?;
    ensure!(!(harness == "codex" && remote.contained),
        "machine_contained: {} keeps its Agents contained, and runs no Codex Agent there; use a Claude Code template, or another machine",
        remote.name);
    Ok(Some(remote))
}

const AGENT_FOLDER: &str = "an executor an Agent dispatches works in the worktree the user registered on its task or inside its Project's folder on this host";

/// The worktree an Agent's dispatch gives its executor: the task's registered
/// worktree, or a folder inside the Project's, compared as canonical paths
/// (whole components: a sibling sharing a prefix is outside). It is resolved
/// here, so the executor works in exactly the folder checked (#600 R1
/// a0e42a9f): a worktree the dispatch names itself must already be a folder;
/// the registered one, when it is none here, gives way to the Project's.
fn agent_worktree(db: &Connection, task: &str, request: &Value, worktree: Option<String>, project_dir: Option<&str>) -> Result<Option<String>> {
    let Some(worktree) = worktree else { return Ok(None) };
    let canonical = |path: &str| std::fs::canonicalize(path).ok();
    let given = request.get("materials").is_some_and(|materials| materials.get("worktree").is_some());
    match canonical(&worktree) {
        Some(folder) => {
            // Only as the user registered it: an Agent can write a task's materials too (#600 R2 3a54ae81).
            let registration = dispatch_materials::registered(db, task)?;
            let registered = registration["value"]["worktree"].as_str().filter(|_| registration["actor"]["kind"] == "user");
            let allowed = registered.and_then(canonical).is_some_and(|registered| registered == folder)
                || inside(&folder, project_dir);
            ensure!(allowed, "folder_not_allowed: {AGENT_FOLDER}, and {worktree} is neither; a path an Agent gives, in a dispatch's or a task's materials, is information, not permission. Ask the user to register the worktree on the task, or to dispatch it");
            Ok(Some(folder.to_string_lossy().into_owned()))
        }
        None if given => bail!("folder_not_allowed: {AGENT_FOLDER}, and {worktree} is not a folder here; name one that already is"),
        None => Ok(None),
    }
}

/// Whether `folder`, a canonical path, is the Project's folder `dir` or
/// inside it, compared as canonical paths (whole components: a sibling
/// sharing a prefix is outside).
fn inside(folder: &std::path::Path, dir: Option<&str>) -> bool {
    dir.and_then(|dir| std::fs::canonicalize(dir).ok()).is_some_and(|dir| folder.starts_with(dir))
}

const ROUTE_FOLDER: &str = "an executor a route makes works in a folder inside its Project's folder on this host";

/// The materials a route gives the executor it makes (YN-135,
/// project_requests/routes.rs), checked before the route is recorded as the
/// front desk's task_dispatch will check them, for a task of `project` not
/// made yet: their fields (dispatch_materials::validate); a baseSha or
/// headSha with its repositoryId, one of the Project's repositories (the new
/// task has no links of its own); and a worktree that is a folder on this
/// host now, inside the Project's folder here, as `agent_worktree` takes it
/// (the new task has no registered worktree). The dispatch checks them all
/// again.
pub(crate) fn route_materials(db: &Connection, project: &str, materials: &Value) -> Result<()> {
    let materials = dispatch_materials::validate(db, materials)?;
    let named: Vec<&str> = ["baseSha", "headSha"].into_iter().filter(|key| !materials[*key].is_null()).collect();
    if !named.is_empty() && materials["repositoryId"].is_null() {
        bail!("invalid_input: explicit base/head requires an explicit repositoryId: materials give {} but no repositoryId. \
            Add one of the Project's repositories (github_repositories lists them)", named.join(" and "));
    }
    if let Some(id) = materials["repositoryId"].as_i64() {
        let linked: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM github_project_repos WHERE project_id=?1 AND repo_id=?2)",
            params![project, id], |r| r.get(0))?;
        ensure!(linked, "invalid_input: repository {id} is not one of the Project's, and the route's task, made with no links of \
            its own, works in one of them; give one of the Project's repositories (github_repositories lists them)");
    }
    if let Some(worktree) = materials["worktree"].as_str().filter(|worktree| !worktree.trim().is_empty()) {
        let Some(folder) = std::fs::canonicalize(worktree).ok().filter(|folder| folder.is_dir()) else {
            bail!("folder_not_allowed: {ROUTE_FOLDER}, and {worktree} is not a folder here; make it first (git worktree add), or leave worktree out");
        };
        let dir = crate::projects::default_dir(db, project, "local")?;
        ensure!(inside(&folder, dir.as_deref()),
            "folder_not_allowed: {ROUTE_FOLDER}, and {worktree} is not inside it; a path you give is information, not permission. \
             Make the worktree inside the Project's folder, or leave worktree out");
    }
    Ok(())
}

fn store_input(request: &Value, sha_check: &Value, agent: &str) -> Value {
    let mut input = request.clone();
    input["toAgentId"] = json!(agent);
    if !sha_check.is_null() {
        input["shaCheck"] = sha_check.clone();
    }
    input
}

/// The store's task_dispatch of a template dispatch (its input names
/// `executor`): its row, `created` for this Agent, becomes `dispatched` in the
/// same transaction, so a dispatched task never has a failed executor, and
/// its executor waits for a slot, first in the queue when `urgent` (the
/// dispatch's priority, YN-137). Returns the template the executor was made
/// from, for its materials.
pub(super) fn dispatched(db: &Connection, actor: &TaskActor, request: &str, agent: &str, dispatch: &str, urgent: bool) -> Result<Value> {
    let at = now();
    let row: Option<(String, String, Option<String>, String, String)> = db
        .query_row(
            "SELECT template_json, task_id, project_id, machine_id, template_id FROM executor_dispatches
             WHERE actor=?1 AND request_id=?2 AND agent_id=?3 AND state='created'",
            params![actor_key(actor), request, agent], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
        .optional()?;
    let moved = db.execute(
        "UPDATE executor_dispatches SET state='dispatched',dispatch_id=?4,updated_at=?5
         WHERE actor=?1 AND request_id=?2 AND agent_id=?3 AND state='created'",
        params![actor_key(actor), request, agent, dispatch, at],
    )?;
    ensure!(moved == 1, "invalid_input: executor names a dispatch to a new executor, whose Agent Core makes; give toAgentId alone to dispatch to an existing Agent");
    db.execute("UPDATE agent_roles SET dispatch_id=?2,updated_at=?3 WHERE agent_id=?1 AND kind='executor'", params![agent, dispatch, at])?;
    let (template, task, project, machine, template_id) = row.context("the dispatch's template is missing")?;
    crate::executor_slots::enqueue(db, agent, &task, project.as_deref(), &machine, &template_id, urgent)?;
    Ok(serde_json::from_str(&template)?)
}

impl Store {
    /// A template dispatch's first step, in a transaction of its own. A
    /// known request goes on where it stopped: refused with another payload,
    /// its error when it failed, on to its Agent when that exists. A new one
    /// is checked (the task's version, not archived; who may; the template)
    /// and written `pending` with its Agent's id chosen. `local`: this Core
    /// host's default Jobs budget, for `auto` to rank it by while none is
    /// saved; one choosing its machine without it is refused with
    /// NeedsLocalBudget before anything is written.
    pub(crate) fn executor_dispatch_begin(&self, actor: Option<&str>, input: Value, local: LocalDefault<'_>) -> Result<Next> {
        self.executor_dispatch_begin_routed(actor, input, local, None)
    }

    /// As `executor_dispatch_begin`, with what routing reads (YN-34 S3b2), gathered before the transaction.
    pub(crate) fn executor_dispatch_begin_routed(&self, actor: Option<&str>, input: Value, local: LocalDefault<'_>,
        routing: Option<&crate::routing_policy::evaluate::Gathered>) -> Result<Next> {
        ensure!(input.is_object(), "invalid_input: expected an object");
        let mut writer = self.db.write()?;
        let tx = writer.transaction()?;
        let input = normalize_task_input(&tx, "task_dispatch", input)?;
        // As for every dispatch, what GitHub said of the SHAs is no part of the request (T-31).
        let (request, sha_check) = take_sha_check("task_dispatch", input);
        allowed(&request, &["requestId", "taskId", "expectedVersion", "executor", "body", "priority", "materials"])?;
        let (author, _) = actor_context(self, &tx, actor)?;
        let key = actor_key(&author);
        let request_id = required_text(&request, "requestId", 128)?;
        let known: Option<(String, String, String, Option<String>)> = tx.query_row(
            "SELECT input_json,state,agent_id,error FROM executor_dispatches WHERE actor=?1 AND request_id=?2",
            params![key, request_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).optional()?;
        if let Some((payload, state, agent_id, error)) = known {
            ensure!(serde_json::from_str::<Value>(&payload)? == request, "idempotency_conflict: requestId already has a different payload");
            let input = store_input(&request, &sha_check, &agent_id);
            return match state.as_str() {
                "created" | "dispatched" => Ok(Next::Dispatch(Dispatch { actor: key, request_id, agent_id, input })),
                "pending" => bail!("dispatch_in_progress: this dispatch is still creating its executor; retry with the same requestId"),
                _ => bail!("{}", error.unwrap_or_else(|| "dispatch_failed: this dispatch failed".into())),
            };
        }
        let used: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM collaboration_requests WHERE actor=?1 AND operation='task_dispatch' AND request_id=?2)",
            params![key, request_id], |r| r.get(0))?;
        ensure!(!used, "idempotency_conflict: requestId already has a different payload");
        let executor = &request["executor"];
        ensure!(executor.is_object(), "invalid_input: executor is {{}} for a general executor, or {{templateId, machineId?, tier?, designation?}}");
        allowed(executor, &["templateId", "machineId", "tier", "designation"])?;
        // One routing candidate this dispatch designates (R-112 M9), checked below.
        let named = crate::routing_policy::designation::named(executor)?;
        // The tier this dispatch names for its executor (YN-70), over its template's.
        let named_tier = match executor.get("tier") {
            None | Some(Value::Null) => None,
            Some(Value::String(tier)) if crate::executor_templates::TIERS.contains(&tier.as_str()) => Some(tier.clone()),
            Some(_) => bail!("invalid_input: executor.tier is strong or fast; leave it out for the template's own"),
        };
        // None: a general executor, from the defaults for new Agents (YN-2).
        let template_id = match executor.get("templateId") {
            None | Some(Value::Null) => None,
            Some(_) => Some(required_text(executor, "templateId", 48)?),
        };
        let mut given_machine = optional_text(executor, "machineId", 128)?.filter(|m| !m.is_empty());
        let task = load_task(&tx, &required_text(&request, "taskId", 128)?)?;
        check_version(&task, &request)?;
        ensure!(task.archived_at.is_none(), "task_archived: unarchive the task first");
        crate::agent_roles::may_dispatch_from_template(&tx, &author, &task.id)?;
        let project: Option<String> = tx
            .query_row("SELECT project_id FROM project_tasks WHERE task_id=?1", [&task.id], |r| r.get(0))
            .optional()?;
        if let Some(project) = &project {
            crate::projects::ensure_assignable(&tx, project)?;
        }
        let (template, source) = match &template_id {
            Some(template_id) => {
                let Some(found) = crate::executor_templates::template(&tx, template_id)? else {
                    let ids = crate::executor_templates::ids(&tx)?;
                    let named = if ids.is_empty() { "none".to_owned() } else { ids.join(", ") };
                    bail!("template_not_found: the Workspace has no executor template {template_id}; \
                        the templates it can use are: {named}. executor: {{}} makes a general executor from the defaults for new Agents");
                };
                found.validate(crate::opencode_agent::enabled())?;
                (found, "workspace")
            }
            None => (Template::general(), "builtin"),
        };
        // Its tier and whose (YN-70): this dispatch's, the lead's or the user's,
        // else its template's, else none.
        let tier: Option<(String, &str)> = match named_tier {
            Some(tier) => Some((tier, if author.kind == "user" { "user" } else { "lead" })),
            None => template.tier.clone().map(|tier| (tier, "template")),
        };
        // A designated candidate (R-112 M9): only through routing, the user's own or a
        // lead's as the user approved it, checked and (a lead's) used in this transaction.
        let designation = match &named {
            Some(named) => {
                ensure!(!template.fixed(), "designation_needs_routing: the template {} is fixed: its own harness and model, so \
                    routing gives its executor no candidate to designate. Use a template that follows routing", template.label);
                ensure!(routing.is_some(), "designation_needs_routing: routing is off, or what it reads could not be gathered now, \
                    so no candidate can be designated. With routing on, retry");
                let stored = crate::routing_policy::stored_in(&tx)?;
                ensure!(stored.policy["enabled"] == true, "designation_needs_routing: routing is off, so no candidate can be designated");
                Some(crate::routing_policy::designation::take(&tx, &author, &key, &request_id, &task.id, project.as_deref(), named, &stored)?)
            }
            None => None,
        };
        // YN-34 S3b2: the Workspace's routing gives it its harness, model and
        // account or key, unless its template is fixed; why is kept with it.
        let (routed, designated) = match routing {
            Some(gathered) => crate::routing_policy::dispatch::route(&tx, gathered, &template, &request_id,
                given_machine.as_deref().or(template.machine_id.as_deref()), tier.as_ref().map(|(tier, from)| (tier.as_str(), *from)),
                designation.as_ref())?,
            None => (None, None),
        };
        let (template, route_json, profile) = match routed {
            Some(routed) => {
                if routed.machine.is_some() {
                    given_machine = routed.machine;
                }
                (routed.template, Some(routed.route.to_string()), routed.profile)
            }
            // Not routed: a fixed template's own harness, else the default for new
            // Agents of the task's Project, chosen now, in this transaction, so the
            // machine checks below are for the harness it is made with (YN-56).
            None => {
                let harness = match template.harness.clone() {
                    Some(harness) => harness,
                    None => crate::agent_defaults::new_agent_harness(&tx, project.as_deref())?.0,
                };
                // dsh has no login of its own: its DeepSeek key is a routing candidate's (YN-119
                // §3.10), so one not routed would never start (dsh_agent::NO_KEY). Refused now,
                // before any executor exists.
                ensure!(harness != "dsh", "dsh_needs_key: {} runs DeepSeek Harness, whose DeepSeek key comes from a routing candidate, \
                    and routing gives this dispatch none. Use a template that follows routing, with routing on and a DeepSeek Harness \
                    candidate with a DeepSeek key in Settings → Routing. dsh 执行者的 DeepSeek 密钥来自路由候选，这次派发没有拿到密钥。\
                    请用跟随路由的模板，加一个 dsh 候选", template.label);
                (template.resolved(&harness)?, None, None)
            }
        };
        // Where it runs (T-35 S3a, Lead 2 Q1): the dispatch's machine, else
        // its template's, else this Core host; `auto`, the one Core chooses
        // now (S3b, executor_choice.rs), recorded with why.
        let requested = given_machine.or_else(|| template.machine_id.clone()).unwrap_or_else(|| "local".into());
        crate::executor_templates::machine_named(Some(&requested), template.harness())?;
        let worktree = dispatch_materials::worktree(&tx, &task.id, &request)?;
        let (machine, choice) = if requested == super::executor_choice::AUTO {
            let default_local = match local {
                LocalDefault::Read(value) => value,
                LocalDefault::Unread if crate::jobs::local_budget_saved(&tx)? => None,
                LocalDefault::Unread => return Err(NeedsLocalBudget.into()),
            };
            let (chosen, choice) = super::executor_choice::choose(&tx, &template, project.as_deref(), worktree.as_deref(), default_local)?;
            (chosen, Some(choice.to_string()))
        } else {
            (requested, None)
        };
        let remote = remote_machine(&tx, &machine, template.harness())?;
        let project_dir = match &project {
            Some(project) => crate::projects::default_dir(&tx, project, &machine)?,
            None => None,
        };
        let folders: Vec<String> = match &remote {
            // D8: on another machine, the Project's folder there. A worktree
            // is a path on this Core host, not on it (Lead 2 Q3).
            Some(remote) => {
                if let Some(path) = &worktree {
                    bail!("folder_not_allowed: an executor on {} works in its Project's folder there, and the worktree {path} is a path on this Core host; dispatch without it, or to this Core host", remote.name);
                }
                let dir = project_dir.with_context(|| match &project {
                    Some(_) => format!("no_folder: an executor on {0} works in its Project's folder there, and the Project has none on {0}; add one in the Project's settings", remote.name),
                    None => format!("no_folder: an executor on {} works in its Project's folder there, and this task is in no Project", remote.name),
                })?;
                vec![dir]
            }
            None => {
                // A path in a dispatch's materials is information, never
                // permission (T-34, R6 3458f905): an Agent's executor works in
                // the task's registered worktree or inside its Project's folder
                // on this host, with the template's permissions. The user's may
                // work anywhere.
                let worktree = match author.kind.as_str() {
                    "agent" => agent_worktree(&tx, &task.id, &request, worktree, project_dir.as_deref())?,
                    _ => worktree,
                };
                let folders: Vec<String> = worktree.into_iter().chain(project_dir).collect();
                ensure!(
                    !folders.is_empty(),
                    "no_folder: an executor works in this dispatch's worktree, or else in its Project's folder on this host, and there is neither; Core makes no folder"
                );
                folders
            }
        };
        let agent_id = uuid::Uuid::new_v4().to_string();
        let at = now();
        // What the executor's materials say of its template (T-34, R1 b0046ce0):
        // its instructions reach it with the task, not only its settings.
        let mut given = template.given(source);
        if let Some((tier, from)) = &tier {
            given["tier"] = json!(tier);
            given["tierSource"] = json!(from);
        }
        // Its designated candidate and what became of it (R-112 M9), for its materials.
        if let Some(designated) = designated {
            given["designation"] = designated;
        }
        tx.execute(
            "INSERT INTO executor_dispatches(actor,request_id,input_json,task_id,template_id,project_id,machine_id,template_json,agent_id,state,created_at,updated_at,choice_json,route_json)
             VALUES(?1,?2,?3,?4,?5,?6,?10,?7,?8,'pending',?9,?9,?11,?12)",
            params![key, request_id, request.to_string(), task.id, template.id, project, given.to_string(), agent_id, at, machine, choice, route_json],
        )?;
        let number = task_number(&tx, &task.id)?;
        tx.commit()?;
        Ok(Next::Create(Box::new(Plan {
            name: template.agent_name(&number),
            dispatch: Dispatch { input: store_input(&request, &sha_check, &agent_id), actor: key, request_id, agent_id },
            template,
            machine,
            folders,
            project_id: project,
            task_id: task.id,
            profile,
        })))
    }

    /// The dispatch ended without the task being its executor's: the row is
    /// `failed` with `error`. Returns the Agent it made, for the caller to
    /// close (it is kept, to see what happened).
    pub(crate) fn executor_dispatch_failed(&self, actor: &str, request: &str, error: &str) -> Result<Option<String>> {
        let mut writer = self.db.write()?;
        let tx = writer.transaction()?;
        let made: Option<String> = tx
            .query_row(
                "SELECT agent_id FROM executor_dispatches WHERE actor=?1 AND request_id=?2 AND state='created'",
                params![actor, request], |r| r.get(0))
            .optional()?;
        tx.execute(
            "UPDATE executor_dispatches SET state='failed',error=?3,updated_at=?4
             WHERE actor=?1 AND request_id=?2 AND state IN ('pending','created')",
            params![actor, request, error, now()],
        )?;
        tx.commit()?;
        Ok(made)
    }

    /// At startup, before any runtime starts (Workspace::new): a dispatch a
    /// stopped Core left before its task was dispatched fails, and the Agent
    /// it made is closed. A retry of it gets that failure; another requestId
    /// dispatches again.
    pub(crate) fn recover_executor_dispatches(&self) -> Result<()> {
        let made: Vec<String> = {
            let mut writer = self.db.write()?;
            let tx = writer.transaction()?;
            let made = tx
                .prepare("SELECT agent_id FROM executor_dispatches WHERE state='created'")?
                .query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?;
            tx.execute(
                "UPDATE executor_dispatches SET state='failed',error=?1,updated_at=?2 WHERE state IN ('pending','created')",
                params![RESTARTED, now()],
            )?;
            tx.commit()?;
            made
        };
        for agent in made {
            if self.agent(&agent).is_ok_and(|a| a.closed_at.is_none()) {
                if let Err(error) = self.record_event(&agent, "agent/closed", &json!({}), Sel::Open, crate::workspace::mark_closed) {
                    eprintln!("Executor {agent}: Core restarted during its dispatch, and it could not be closed: {error:#}");
                }
            }
        }
        Ok(())
    }
}

const RESTARTED: &str = "core_restarted: Core restarted while this dispatch was creating its executor, so nothing was dispatched and the executor was closed; dispatch again with a new requestId";

#[cfg(test)]
#[path = "executor_dispatch_tests.rs"]
mod tests;
