//! Claude Code's sign-in, per machine and sign-in scope (YN-283).
//!
//! A *scope* is the login one Agent's Claude Code runs with on its machine:
//! - `login`: that machine's own login for the user Claude Code runs as: on
//!   the Core host in Core's environment, on an SSH machine as SSH runs it
//!   there;
//! - `contained:<root>`: an SSH machine's contained folders under that data
//!   root (remote_helper.py `session_env`), a login of their own;
//! - `cswap:<fingerprint>` or `key:<id>`: an executor started on a
//!   claude-swap account or a routing key on the Core host
//!   (routing_launch.rs), which is not the host's own login.
//!
//! For each machine and scope Core keeps two facts, each with when it was
//! seen and which Agent it came from:
//! - `failure`: the newest Turn Claude Code ended because it could not use
//!   its login (`error: "authentication_failed"` on an assistant message,
//!   the Agent SDK's `SDKAssistantMessage.error`). Only a later Turn in the
//!   same scope that completes clears it: a machine check never does, since
//!   `claude auth status` reads the stored login without trying it.
//! - `plan`: the subscription type Claude Code reported for an Agent's
//!   session when it started in that scope.
//!
//! Nothing else of the account is kept: no email, organization, token or code.
use crate::{model::Agent, remote::RemoteMachine, store::Store};
use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;

/// `turn.error.kind` of a Turn that ended because Claude Code could not use its login.
pub const KIND: &str = "claudeSignIn";
/// The most of Claude Code's own words about a failure that is kept with it.
const MESSAGE_LIMIT: usize = 500;

/// Whether this assistant message is Claude Code saying it could not
/// authenticate (the SDK's structured error, never its wording).
pub fn auth_failed(event: &Value) -> bool {
    event["type"] == "assistant" && event["error"] == "authentication_failed"
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Failure {
    pub at: String,
    pub agent_id: String,
    pub agent_name: String,
    pub turn_id: String,
    /// Claude Code's own words, cut to MESSAGE_LIMIT characters.
    pub message: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    /// As Claude Code reported it (`subscriptionType`), e.g. `max`.
    pub value: String,
    pub at: String,
    pub agent_id: String,
    pub agent_name: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScopeFacts {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<Failure>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<Plan>,
}

/// The scope of an SSH machine as it is set now, or as an Agent's copy of it was.
pub fn machine_scope(machine: &RemoteMachine) -> String {
    if machine.contained { format!("contained:{}", machine.root()) } else { "login".into() }
}

/// Where Agent `agent`'s Claude Code signs in: its machine and scope.
pub(crate) fn agent_scope(store: &Store, agent: &Agent) -> Result<(String, String)> {
    use crate::routing_launch::RuntimeProfile;
    if let Some(remote) = &agent.remote {
        return Ok((remote.machine.id.clone(), machine_scope(&remote.machine)));
    }
    let scope = match store.runtime_profile(&agent.id)? {
        Some(RuntimeProfile::ClaudeAccount { fingerprint }) => format!("cswap:{fingerprint}"),
        Some(RuntimeProfile::ApiKey { key_id }) => format!("key:{key_id}"),
        _ => "login".into(),
    };
    Ok(("local".into(), scope))
}

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS claude_sign_in(
            machine_id TEXT NOT NULL, scope TEXT NOT NULL, data TEXT NOT NULL,
            PRIMARY KEY(machine_id, scope));",
    )?;
    Ok(())
}

/// A machine whose destination changed, or that was removed: what was seen
/// of its logins described another host.
pub(crate) fn forget_machine(tx: &Transaction, id: &str) -> Result<()> {
    tx.execute("DELETE FROM claude_sign_in WHERE machine_id=?1", [id])?;
    Ok(())
}

fn millis(at: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(at).ok().map(|t| t.timestamp_millis())
}

impl Store {
    /// Every machine's and scope's facts.
    pub fn claude_sign_in(&self) -> Result<HashMap<(String, String), ScopeFacts>> {
        let db = self.db.read()?;
        let mut query = db.prepare("SELECT machine_id, scope, data FROM claude_sign_in")?;
        let rows = query.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))?;
        let mut facts = HashMap::new();
        for row in rows {
            let (machine, scope, data) = row?;
            // A record this build cannot read says nothing.
            if let Ok(read) = serde_json::from_str(&data) {
                facts.insert((machine, scope), read);
            }
        }
        Ok(facts)
    }

    /// Changes one scope's facts in one write; a scope left with none is removed.
    fn change_sign_in(&self, machine: &str, scope: &str, change: impl FnOnce(&mut ScopeFacts) -> bool) -> Result<bool> {
        let mut db = self.db.write()?;
        let tx = db.transaction()?;
        let raw: Option<String> = tx.query_row(
            "SELECT data FROM claude_sign_in WHERE machine_id=?1 AND scope=?2", params![machine, scope], |r| r.get(0)).optional()?;
        let mut facts: ScopeFacts = raw.as_deref().and_then(|raw| serde_json::from_str(raw).ok()).unwrap_or_default();
        if !change(&mut facts) {
            return Ok(false);
        }
        if facts == ScopeFacts::default() {
            tx.execute("DELETE FROM claude_sign_in WHERE machine_id=?1 AND scope=?2", params![machine, scope])?;
        } else {
            tx.execute(
                "INSERT INTO claude_sign_in(machine_id, scope, data) VALUES(?1, ?2, ?3)
                 ON CONFLICT(machine_id, scope) DO UPDATE SET data=excluded.data",
                params![machine, scope, serde_json::to_string(&facts)?],
            )?;
        }
        tx.commit()?;
        Ok(true)
    }

    /// Keeps `failure` unless a newer one is kept already.
    pub fn record_sign_in_failure(&self, machine: &str, scope: &str, failure: Failure) -> Result<bool> {
        self.change_sign_in(machine, scope, |facts| {
            let newer = facts.failure.as_ref().is_some_and(|kept| millis(&kept.at) > millis(&failure.at));
            if newer {
                return false;
            }
            facts.failure = Some(failure);
            true
        })
    }

    /// Clears the scope's failure when a Turn that started at `started_ms`,
    /// at or after it, completed: that login worked after it failed.
    pub fn clear_sign_in_failure(&self, machine: &str, scope: &str, started_ms: i64) -> Result<bool> {
        self.change_sign_in(machine, scope, |facts| {
            let cleared = facts.failure.as_ref().is_some_and(|kept| millis(&kept.at).is_some_and(|at| at <= started_ms));
            if cleared {
                facts.failure = None;
            }
            cleared
        })
    }

    pub fn record_sign_in_plan(&self, machine: &str, scope: &str, plan: Plan) -> Result<bool> {
        self.change_sign_in(machine, scope, |facts| {
            facts.plan = Some(plan);
            true
        })
    }
}

/// After a Claude Turn ended: a sign-in failure is kept for its scope; a
/// completed Turn clears its scope's failure. True when a fact changed.
pub(crate) fn observe_end(store: &Store, agent: &Agent, turn: &Value) -> bool {
    let kind = turn["error"]["kind"].as_str();
    let completed = turn["status"] == "completed";
    if kind != Some(KIND) && !completed {
        return false;
    }
    let outcome = (|| -> Result<bool> {
        let (machine, scope) = agent_scope(store, agent)?;
        if kind == Some(KIND) {
            let message: String = turn["error"]["message"].as_str().unwrap_or_default().chars().take(MESSAGE_LIMIT).collect();
            store.record_sign_in_failure(&machine, &scope, Failure {
                at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                agent_id: agent.id.clone(),
                agent_name: agent.name.clone(),
                turn_id: turn["id"].as_str().unwrap_or_default().into(),
                message,
            })
        } else {
            let Some(started) = turn["_yuzunoStartedAt"].as_i64() else { return Ok(false) };
            store.clear_sign_in_failure(&machine, &scope, started)
        }
    })();
    outcome.unwrap_or_else(|error| {
        eprintln!("Claude sign-in record for Agent {} not kept: {error:#}", agent.id);
        false
    })
}

/// After an Agent's Claude session started: the subscription type it
/// reported, for its scope. An account that reported none changes nothing.
pub(crate) fn observe_start(store: &Store, agent: &Agent, started: &Value) {
    let Some(value) = started["account"]["subscriptionType"].as_str().map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 64) else { return };
    let outcome = agent_scope(store, agent).and_then(|(machine, scope)| store.record_sign_in_plan(&machine, &scope, Plan {
        value: value.into(),
        at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        agent_id: agent.id.clone(),
        agent_name: agent.name.clone(),
    }));
    if let Err(error) = outcome {
        eprintln!("Claude plan for Agent {} not kept: {error:#}", agent.id);
    }
}

/// A machine's Claude sign-in as the Machines page, New agent and a failed
/// Turn show it: the scope its Agents start in now, that scope's facts, and
/// its account's week as routing last read it (docs/executor-routing.md
/// "Subscription quotas"): on the Core host claude-swap's default-login
/// account, which routing takes for the host's login; on an SSH machine its
/// own reading. `quota` is null where none was read.
///
/// `others` are the machine's other scopes Core has seen a Turn or session
/// of, by scope: an executor's claude-swap account or routing key on the
/// Core host, or an SSH machine's scope from before its containment changed,
/// which its older Agents keep. A claude-swap account's week is that
/// account's own reading; a routing key has none (API billing).
pub fn machine_view(id: &str, machine: Option<&RemoteMachine>, facts: &HashMap<(String, String), ScopeFacts>,
    kept: &[(String, Value, String)], now: chrono::DateTime<chrono::Utc>) -> Value {
    let scope = machine.map_or_else(|| "login".to_owned(), machine_scope);
    let held = facts.get(&(id.to_owned(), scope.clone())).cloned().unwrap_or_default();
    let stale = |at: &str| crate::routing_readings::quota::stale(at, now);
    // One claude-swap account's week, by which account it is.
    let swap = |pick: &dyn Fn(&Value) -> bool, none: Value| {
        kept.iter().find(|(source, ..)| source == "cswap").map(|(_, reading, at)| {
            let account = reading["accounts"].as_array().into_iter().flatten().find(|a| pick(a));
            let mut view = json!({"source": "cswap", "observedAt": at, "stale": stale(at)});
            match account {
                Some(account) => {
                    view["account"] = json!({"number": account["number"], "fingerprint": account["fingerprint"]});
                    if account["week"].is_object() { view["week"] = account["week"].clone(); }
                    if account["unknown"].is_object() { view["unknown"] = account["unknown"].clone(); }
                }
                None if reading["unavailable"].is_object() => view["unknown"] = reading["unavailable"].clone(),
                None => view["unknown"] = none,
            }
            view
        })
    };
    let quota = if machine.is_none() {
        swap(&|a| a["active"] == true, json!({"code": "noActiveAccount",
            "message": "claude-swap marks no account as this host's login",
            "messageZh": "claude-swap 没有把任何账号标为这台主机的登录"}))
    } else {
        let source = format!("machine:{id}");
        kept.iter().find(|(kept_source, ..)| *kept_source == source).and_then(|(_, reading, at)| {
            let claude = reading.get("claude").filter(|claude| claude.is_object())?;
            let mut view = json!({"source": claude["source"].as_str().unwrap_or("cswap"), "observedAt": at, "stale": stale(at)});
            if claude["week"].is_object() { view["week"] = claude["week"].clone(); }
            if claude["unknown"].is_object() { view["unknown"] = claude["unknown"].clone(); }
            Some(view)
        })
    };
    let mut others: Vec<_> = facts.iter().filter(|((machine_id, other), _)| machine_id == id && *other != scope).collect();
    others.sort_by(|a, b| a.0 .1.cmp(&b.0 .1));
    let others: Vec<Value> = others.into_iter().map(|((_, other), held)| {
        let quota = other.strip_prefix("cswap:").filter(|_| machine.is_none()).and_then(|fingerprint| swap(
            &|a| a["fingerprint"] == fingerprint,
            json!({"code": "accountNotRead", "message": "claude-swap's reading has no such account",
                "messageZh": "claude-swap 的读数里没有这个账号"})));
        json!({"scope": other, "failure": held.failure, "plan": held.plan, "quota": quota})
    }).collect();
    json!({"scope": scope, "failure": held.failure, "plan": held.plan, "quota": quota, "others": others})
}

#[cfg(test)]
#[path = "claude_sign_in_tests.rs"]
mod tests;
