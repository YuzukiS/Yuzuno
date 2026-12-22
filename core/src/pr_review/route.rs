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
use crate::routing_policy::evaluate;
use serde_json::{json, Value};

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
    if kind == "codexHome" {
        return said("blocked", "codexHome", "A Codex home doesn't review yet", "Codex 目录暂不用于审查");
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

#[cfg(test)]
#[path = "route_tests.rs"]
mod tests;
