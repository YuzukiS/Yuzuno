//! Choosing a review's reviewer from a review order (YN-291, R-108): the
//! same evaluation as executor routing (`routing_policy::evaluate`, not
//! changed), over a view of the policy in the review order.
//!
//! - The view holds, in the review order, only the items that are on and
//!   whose candidate can review (`eligibility`), each copied as on: the
//!   candidate's own switch is execution's, not the review's. Tiers are
//!   left out; the machine is this Core host, where reviews run.
//! - What a candidate's conditions read (quota, time windows, `unknown`) is
//!   judged by `evaluate` as for an executor.
//! - A review can use the host's own Claude Code or Codex login, or a
//!   listed Codex home. Never an API key (metered), OpenCode or dsh, a Codex
//!   model other than GPT-6.1 Sol, or a claude-swap account: its identity
//!   can't be confirmed before the prompt (Claude reports the account's
//!   email and organization name, Core binds an account by email and
//!   organization UUID), so it doesn't review in this version.
//! - A chosen Codex reviewer's account is read when it is chosen (Codex's
//!   own `account/read`, model-less): only a ChatGPT subscription whose
//!   account Codex names, kept as a fingerprint (`account.identity`). Its
//!   attempt checks the same identity before anything of the PR is sent
//!   (reviewer.rs `confirm_account`). One that can't be confirmed is left
//!   out with why and the next one judged. A Claude login has no identity
//!   kept: it is the host's own login, as a fixed reviewer's is.
//! - The choice is fixed on the round when it is created (store.rs), with a
//!   copy of the items and their candidates, which a takeover reads again.
use super::order::{Item, Order};
use crate::routing_policy::evaluate::{self, Assume, Inputs};
use crate::workspace::Workspace;
use anyhow::Result;
use axum::{body::Bytes, extract::State, http::StatusCode, response::{IntoResponse, Response}, Json};
use serde_json::{json, Value};
use std::sync::Arc;

/// Whether a candidate can review, and why not.
pub(crate) struct Eligibility {
    /// usable, blocked (can't review in this version) or skipped (not now).
    pub state: &'static str,
    pub code: &'static str,
    pub message: String,
    pub message_zh: String,
}

fn said(state: &'static str, code: &'static str, message: &str, message_zh: &str) -> Eligibility {
    Eligibility { state, code, message: message.into(), message_zh: message_zh.into() }
}

impl Eligibility {
    pub(crate) fn reason(&self) -> Value {
        json!({"code": self.code, "message": self.message, "messageZh": self.message_zh})
    }
}

/// Whether `candidate` can review, from its definition alone.
pub(crate) fn eligibility(candidate: &Value) -> Eligibility {
    let harness = candidate["harness"].as_str().unwrap_or_default();
    let kind = candidate["credential"]["kind"].as_str().unwrap_or_default();
    let model = candidate["model"].as_str().filter(|m| !m.is_empty());
    if !matches!(harness, "claude" | "codex") {
        return said("blocked", "harness", "Only Claude Code and Codex review PRs", "只有 Claude Code 和 Codex 能审查 PR");
    }
    if kind == "apiKey" {
        return said("blocked", "apiKey", "An API key is billed by use, so it doesn't review in this version", "API 密钥按用量计费，这一版不用于审查");
    }
    if kind == "pool" {
        return said("blocked", "pool",
            "This version can't confirm this account's identity: Claude Code doesn't name a claude-swap account before the prompt is sent, so it doesn't review",
            "这一版无法确认该账号身份：发出提示前 Claude Code 给不出 claude-swap 账号是哪一个，所以不用于审查");
    }
    if !matches!(kind, "login" | "codexHome") {
        return said("skipped", "unknownCredential", "A credential this Core does not know", "这个 Core 不认识的凭据");
    }
    if !evaluate::machine_allows(candidate, Some("local")) {
        return said("skipped", "notLocal", "Its machine condition leaves out this Core host, where reviews run", "它的机器条件不含 Core 所在的这台主机，而审查只在这里跑");
    }
    match harness {
        "codex" => match model {
            Some(m) if m != super::MODEL => said("blocked", "codexModel", "Codex reviews use GPT-6.1 Sol, not another model", "Codex 审查固定用 GPT-6.1 Sol，不改用别的模型"),
            Some(_) => said("usable", "usable", "Can review", "可以审查"),
            None => said("usable", "codexSol", "Can review; Codex reviews always use GPT-6.1 Sol", "可以审查；Codex 审查固定用 GPT-6.1 Sol"),
        },
        _ => match model {
            None => said("blocked", "claudeModelMissing", "A Claude reviewer names a model of the native catalog", "Claude 审查者要指定原生目录里的模型"),
            Some(_) => said("usable", "usable", "Can review", "可以审查"),
        },
    }
}

/// The candidate of `policy` named `id`.
pub(crate) fn candidate<'a>(policy: &'a Value, id: &str) -> Option<&'a Value> {
    policy["candidates"].as_array()?.iter().find(|c| c["id"] == id)
}

/// Every candidate of `policy`, each with whether it can review.
pub(crate) fn candidates_view(policy: &Value) -> Value {
    let policy = crate::routing_policy::without_five_hour(policy, false);
    let rows = policy["candidates"].as_array().into_iter().flatten().map(|c| {
        let mut row = c.clone();
        let e = eligibility(c);
        let mut review = e.reason();
        review["state"] = e.state.into();
        row["review"] = review;
        row
    });
    Value::Array(rows.collect())
}

/// One item of a review order with its candidate's definition then, as a
/// round keeps it (`reviewRoute.items`).
pub(crate) fn snapshot(order: &Order, policy: &Value) -> Vec<Value> {
    order.items.iter().map(|item| json!({"id": item.id, "enabled": item.enabled, "candidate": candidate(policy, &item.id)})).collect()
}

/// What an evaluation of a review order chose.
#[derive(Clone, Debug)]
pub(crate) struct Chosen {
    pub candidate: Value,
    pub harness: String,
    pub model: String,
    /// The credential the attempt starts with: `{kind: "login"}` or
    /// `{kind: "codexHome", id}`, for Codex with its `identity` (`evaluate_confirmed`).
    pub account: Value,
}

impl Chosen {
    fn of(candidate: &Value) -> Self {
        let harness = candidate["harness"].as_str().unwrap_or_default().to_owned();
        let model = if harness == "codex" { super::MODEL.to_owned() } else { candidate["model"].as_str().unwrap_or_default().to_owned() };
        let account = match candidate["credential"]["kind"].as_str() {
            Some("codexHome") => json!({"kind": "codexHome", "id": candidate["credential"]["id"]}),
            _ => json!({"kind": "login"}),
        };
        Self { candidate: candidate.clone(), harness, model, account }
    }

    /// The round's first attempt, or the next one.
    pub(crate) fn attempt(&self, n: u64) -> Value {
        json!({"n": n, "candidateId": self.candidate["id"], "label": self.candidate["label"], "harness": self.harness,
            "model": self.model, "account": self.account, "startedAt": null, "promptSentAt": null, "endedAt": null,
            "outcome": null, "failure": null, "reads": 0, "totalCostUsd": null, "shutDown": null, "takeover": null})
    }
}

fn row(id: &str, candidate: Option<&Value>, state: &str, reason: Value) -> Value {
    let c = candidate.unwrap_or(&Value::Null);
    json!({"id": id, "label": c["label"], "harness": c["harness"], "model": c["model"], "state": state, "reasons": [reason], "readings": []})
}

/// Evaluates `items` (each `{id, enabled, candidate}`, in the review order)
/// with `inputs`: the record, its rows in that order, and what it chose.
pub(crate) fn evaluate_items(items: &[Value], version: i64, inputs: &Inputs) -> (Value, Option<Chosen>) {
    let mut included = Vec::new();
    for item in items {
        let c = &item["candidate"];
        if item["enabled"] == true && c.is_object() && eligibility(c).state == "usable" {
            let mut copy = c.clone();
            copy["enabled"] = true.into();
            if let Some(map) = copy.as_object_mut() {
                map.remove("tiers");
            }
            included.push(copy);
        }
    }
    let view = json!({"enabled": true, "candidates": included, "whenNone": "wait"});
    let route = evaluate::evaluate(version, &view, "review", inputs);
    let evaluated = route.record["candidates"].as_array().cloned().unwrap_or_default();
    let rows: Vec<Value> = items.iter().map(|item| {
        let id = item["id"].as_str().unwrap_or_default();
        let c = item["candidate"].as_object().map(|_| &item["candidate"]);
        let Some(c) = c else {
            return row(id, None, "skipped", json!({"code": "deleted", "message": "This candidate was removed from executor routing", "messageZh": "这个候选已从执行路由里删除"}));
        };
        if item["enabled"] != true {
            return row(id, Some(c), "off", json!({"code": "reviewOff", "message": "Off for reviews", "messageZh": "审查里已关闭"}));
        }
        let e = eligibility(c);
        if e.state != "usable" {
            return row(id, Some(c), e.state, e.reason());
        }
        evaluated.iter().find(|r| r["id"] == id).cloned().unwrap_or_else(|| row(id, Some(c), "skipped", Value::Null))
    }).collect();
    let mut record = route.record.clone();
    record["candidates"] = Value::Array(rows);
    (record, route.chosen.as_ref().map(Chosen::of))
}

/// What a round in a review order is created with: the choice, and the
/// route kept on the round (`reviewRoute`).
pub(crate) struct Choice {
    pub chosen: Chosen,
    pub route: Value,
}

/// Why no reviewer of an order can review now, as a refusal says it.
fn none_left(record: &Value) -> String {
    let mut lines: Vec<String> = record["candidates"].as_array().into_iter().flatten().map(|r| {
        let why = r["reasons"].as_array().into_iter().flatten().filter_map(|w| w["message"].as_str()).collect::<Vec<_>>().join("; ");
        format!("{} ({}): {}", r["label"].as_str().or(r["id"].as_str()).unwrap_or("?"), r["state"].as_str().unwrap_or("?"), if why.is_empty() { "-" } else { &why })
    }).collect();
    if lines.is_empty() {
        lines.push("the order lists no reviewer".into());
    }
    let earliest = record["earliest"]["at"].as_str().map(|at| format!(" The earliest one may be usable at {at} ({}).", record["earliest"]["candidate"].as_str().unwrap_or("?"))).unwrap_or_default();
    format!("No reviewer of this task's review order can review now: {}.{earliest} Change the review order (Settings → Executor routing → Review) or the fixed reviewer, then start again. No review was started.", lines.join("; "))
}

/// Why a Codex reviewer's account can't be confirmed now
/// (`reviewer::codex_identity`'s step), as its row says it.
fn unconfirmed(step: &str) -> Value {
    let (code, message, message_zh) = match step {
        "home_missing" => ("homeMissing", "Its Codex home is no longer listed", "它的 Codex 目录已不在列表里"),
        "not_signed_in" => ("notSignedIn", "Its Codex is not signed in", "它的 Codex 没有登录"),
        "not_subscription" => ("notSubscription", "Its Codex is not signed in with a ChatGPT subscription", "它的 Codex 登录的不是 ChatGPT 订阅"),
        "identity_unconfirmed" => ("identityUnconfirmed", "Codex doesn't name its account, so this version can't confirm its identity",
            "Codex 没有给出账号信息，这一版无法确认该账号身份"),
        _ => ("accountUnreadable", "Its Codex account could not be read, so its identity can't be confirmed", "读不到它的 Codex 账号，无法确认身份"),
    };
    json!({"code": code, "message": message, "messageZh": message_zh})
}

/// What `evaluate` chooses over `items` (`failed` left out, as having
/// failed before), with a chosen Codex reviewer's identity confirmed now
/// and fixed on its account (`account.identity`, a fingerprint). One whose
/// identity can't be confirmed is left out with why, and the next one is
/// judged: never the same reviewer on another sign-in or home.
async fn evaluate_confirmed(ws: &Workspace, items: &[Value], version: i64, failed: &[String]) -> Result<(Value, Option<Chosen>)> {
    let gathered = Arc::new(ws.routing_gathered().await?);
    let mut exclude = failed.to_vec();
    let mut left_out: Vec<(String, Value)> = Vec::new();
    loop {
        let (gathered, judged, excluded) = (gathered.clone(), items.to_vec(), exclude.clone());
        // On the blocking pool, as every evaluation is (#801 R1).
        let (mut record, chosen) = tokio::task::spawn_blocking(move || {
            let assume = Assume::default();
            let inputs = gathered.inputs(chrono::Utc::now(), Some("local"), &excluded, None, None, &assume);
            evaluate_items(&judged, version, &inputs)
        }).await?;
        for row in record["candidates"].as_array_mut().into_iter().flatten() {
            if let Some((_, reason)) = left_out.iter().find(|(id, _)| row["id"] == id.as_str()) {
                row["state"] = "skipped".into();
                row["reasons"] = json!([reason]);
            }
        }
        let Some(mut chosen) = chosen else { return Ok((record, None)) };
        if chosen.harness != "codex" {
            return Ok((record, Some(chosen)));
        }
        match super::reviewer::codex_identity(ws, &chosen.account).await {
            Ok(identity) => {
                chosen.account["identity"] = identity.into();
                return Ok((record, Some(chosen)));
            }
            Err(step) => {
                let id = chosen.candidate["id"].as_str().unwrap_or_default().to_owned();
                left_out.push((id.clone(), unconfirmed(step)));
                exclude.push(id);
            }
        }
    }
}

/// The reviewer of `order` (from `source`) for a new round, judged now:
/// what `evaluate` chooses over its items, or why none can review.
pub(crate) async fn choose(ws: &Workspace, order: &Order, source: &str, exclude: &[String]) -> Result<Choice> {
    let stored = ws.stored(|s| s.routing_policy()).await?;
    let items = snapshot(order, &stored.policy);
    let version = stored.version;
    let (record, chosen) = evaluate_confirmed(ws, &items, version, exclude).await?;
    let Some(chosen) = chosen else { anyhow::bail!(none_left(&record)) };
    let route = json!({"source": source, "orderVersion": order.version, "policyVersion": version, "autoFallback": order.auto_fallback,
        "items": items, "record": record});
    Ok(Choice { chosen, route })
}

/// The next reviewer of a round's own route after `failed` (a takeover):
/// its items as the round kept them, judged with the readings now.
pub(crate) async fn next(ws: &Workspace, route: &Value, failed: &[String]) -> Result<(Value, Option<Chosen>)> {
    let items = route["items"].as_array().cloned().unwrap_or_default();
    let version = route["policyVersion"].as_i64().unwrap_or(0);
    evaluate_confirmed(ws, &items, version, failed).await
}

/// The host's own Codex login and its identity, as an order's round
/// `parent` fixed it for its reviewer, which a round that follows it under
/// a fixed reviewer keeps (`parentAccount`): its attempt confirms it before
/// the prompt (reviewer.rs). A round that already keeps one passes it on
/// (an incremental round's continuation, Dev Lead #15303). None for any
/// other round.
pub(crate) fn followed_account(parent: &Value) -> Option<Value> {
    if parent["parentAccount"].is_object() {
        return Some(parent["parentAccount"].clone());
    }
    if !parent["reviewRoute"].is_object() {
        return None;
    }
    let account = &parent["attempts"].as_array()?.last()?["account"];
    (account["kind"] == "login" && account["identity"].is_string()).then(|| json!({"kind": "login", "identity": account["identity"]}))
}

/// Whether `parent`'s reviewer may review again in a round that follows it
/// (a continuation or an incremental round): under a fixed reviewer, the
/// same harness and model on the host's own login, as before; under an
/// order, its own candidate, still in the order and on there, with the
/// same harness and model, and usable now. Answers the settings the round
/// is admitted against (`{harness, model}`), and for an order its choice;
/// or why not.
pub(crate) async fn follow(ws: &Workspace, spec: &super::settings::Spec, parent: &Value) -> Result<(Value, Option<Choice>)> {
    use super::settings::Spec;
    let parent_candidate = parent["attempts"].as_array().and_then(|a| a.last()).map(|a| a["candidateId"].clone());
    match spec {
        Spec::Fixed(settings, _) => {
            if parent["reviewRoute"].is_object() && parent_candidate.as_ref().is_some_and(|_| {
                parent["attempts"].as_array().and_then(|a| a.last()).is_some_and(|a| a["account"]["kind"] != "login")
            }) {
                anyhow::bail!("Round {} was reviewed with a Codex home from a review order, and this task now uses a fixed reviewer on the host's own login; a round that follows it keeps its reviewer.", parent["round"]);
            }
            // The host's own Codex login an order's round fixed: still the
            // same account now, and its attempt checks it again before the
            // prompt (`followed_account`, reviewer.rs).
            if let Some(account) = followed_account(parent) {
                let now = super::reviewer::codex_identity(ws, &account).await.ok();
                if now.as_deref() != account["identity"].as_str() {
                    anyhow::bail!("Round {} was reviewed by this host's Codex login as an account it is no longer signed in to, or one that can't be confirmed now; a round that follows it keeps that account. Start a new full review instead.", parent["round"]);
                }
            }
            Ok((serde_json::to_value(settings)?, None))
        }
        Spec::Order(order, source) => {
            let id = parent_candidate.and_then(|c| c.as_str().map(str::to_owned)).ok_or_else(|| anyhow::anyhow!(
                "Round {} was reviewed by a fixed reviewer, and this task now uses a review order; a round that follows it keeps its reviewer, which isn't in the order.", parent["round"]))?;
            let item = order.items.iter().find(|i| i.id == id).filter(|i| i.enabled).ok_or_else(|| anyhow::anyhow!(
                "Round {}'s reviewer {id} is no longer on in this task's review order; a round that follows it keeps its reviewer.", parent["round"]))?;
            let alone = Order { items: vec![Item { id: item.id.clone(), enabled: true }], ..order.clone() };
            let choice = choose(ws, &alone, source, &[]).await.map_err(|e| anyhow::anyhow!(
                "Round {}'s reviewer {id} can't review now, and a round that follows it keeps its reviewer: {e:#}", parent["round"]))?;
            if choice.chosen.harness != parent["requestedHarness"].as_str().unwrap_or_default() || choice.chosen.model != parent["requestedModel"].as_str().unwrap_or_default() {
                anyhow::bail!("Round {}'s reviewer {id} now has another harness or model; a round that follows it keeps its reviewer.", parent["round"]);
            }
            // Its sign-in too: the same login or Codex home, and for Codex the
            // account the parent round fixed, never another one.
            let before = parent["attempts"].as_array().and_then(|a| a.last()).map_or(&Value::Null, |a| &a["account"]);
            let now = &choice.chosen.account;
            if ["kind", "id", "identity"].iter().any(|k| before[*k] != now[*k]) {
                anyhow::bail!("Round {}'s reviewer {id} now signs in with another login, Codex home or account; a round that follows it keeps its reviewer.", parent["round"]);
            }
            Ok((json!({"harness": choice.chosen.harness, "model": choice.chosen.model}), Some(choice)))
        }
    }
}

fn answer(status: StatusCode, body: Value) -> Response {
    (status, Json(body)).into_response()
}

/// `POST /api/routing/review-evaluate {projectId?, order?, assume?}`: whom a
/// new review in that scope would get now, from the same evaluation. A draft
/// order is judged as given; without one, what the scope uses now. Read
/// only: nothing is saved, started or sent to a model, and no Codex is
/// started: a Codex reviewer's account is confirmed when a round is created.
pub(crate) async fn evaluate_route(State(ws): State<Arc<Workspace>>, body: Bytes) -> Response {
    let invalid = |path: &str, error: &str| answer(StatusCode::BAD_REQUEST, json!({"code": "invalid", "error": error, "path": path}));
    let Ok(body) = serde_json::from_slice::<Value>(&body) else { return invalid("", "The body is JSON") };
    if body.as_object().is_some_and(|m| m.keys().any(|k| !matches!(k.as_str(), "projectId" | "order" | "assume"))) {
        return invalid("", "The body is {projectId?, order?, assume?}");
    }
    let project = match &body["projectId"] {
        Value::Null => None,
        Value::String(id) => Some(id.clone()),
        _ => return invalid("projectId", "projectId is a project's id"),
    };
    let draft = match &body["order"] {
        Value::Null => None,
        order => match serde_json::from_value::<super::order::Draft>(order.clone()) {
            Ok(draft) => Some(draft),
            Err(error) => return invalid("order", &error.to_string()),
        },
    };
    let assume = Assume::from_json(&body["assume"]);
    let scope = project.clone();
    let resolved = ws.stored(move |s| {
        if let Some(id) = &scope {
            s.project(id)?;
        }
        Ok((s.routing_policy()?, super::settings::resolve_scope(&*s.db.read()?, scope.as_deref())?))
    }).await;
    let (stored, spec) = match resolved {
        Ok(r) => r,
        Err(error) => return invalid("projectId", &format!("{error:#}")),
    };
    let (order, source) = match (draft, spec) {
        (Some(draft), _) => {
            if let Err((path, error)) = super::order::check(&draft, &stored.policy) {
                return invalid(&format!("order.{path}"), &error);
            }
            (draft.order(-1), if project.is_some() { "project" } else { "workspace" })
        }
        (None, super::settings::Spec::Order(order, source)) => (order, source),
        (None, super::settings::Spec::Fixed(settings, source)) => {
            return answer(StatusCode::OK, json!({"mode": "fixed", "source": source, "fixed": {"harness": settings.harness, "model": settings.model},
                "policyVersion": stored.version, "chosen": null, "candidates": []}));
        }
    };
    let items = snapshot(&order, &stored.policy);
    let gathered = match ws.routing_gathered().await {
        Ok(g) => g,
        Err(error) => return crate::server::ApiError::from(error).into_response(),
    };
    let version = stored.version;
    let judged = tokio::task::spawn_blocking(move || {
        let inputs = gathered.inputs(chrono::Utc::now(), Some("local"), &[], None, None, &assume);
        evaluate_items(&items, version, &inputs).0
    }).await;
    match judged {
        Ok(mut record) => {
            record["mode"] = "order".into();
            record["source"] = source.into();
            record["orderVersion"] = order.version.into();
            answer(StatusCode::OK, record)
        }
        Err(error) => crate::server::ApiError::from(error).into_response(),
    }
}

#[cfg(test)]
#[path = "route_tests.rs"]
mod tests;
