//! The account allowances (YN-244): what each account and key in Accounts &
//! keys has left, as the status bar shows them, from the readings Core keeps
//! (quota.rs). Nothing here reads anything new; it shapes what is kept.
//!
//! - **Claude:** each claude-swap account, by its number and fingerprint, with
//!   the share of its 7-day window left, or why it is unknown.
//! - **Codex:** the host's own login (`login`) and each listed Codex home, by
//!   its id and label, never its folder.
//! - **DeepSeek:** each key's account balance, by key id, never added up. A
//!   balance read with the key before it was set again (its `keyVersion`
//!   another write's, YN-296 PR2) is not this key's: not read yet.
//! - **Other keys** (Anthropic, OpenAI): listed as having no allowance to read.
//!
//! No email, alias, folder or key value is in it.
use super::quota::{stale, Wanted};
use crate::{
    routing_accounts::CodexHome,
    routing_keys::{KeyView, Provider},
};
use chrono::{DateTime, Utc};
use serde_json::{json, Value};

/// A reason as kept, with only its code and words.
fn reason(value: &Value) -> Value {
    json!({"code": value["code"], "message": value["message"], "messageZh": value["messageZh"]})
}

/// A reading's 7-day window: the share left and when it resets.
fn week(reading: &Value) -> Option<Value> {
    let week = &reading["week"];
    week.is_object().then(|| json!({"leftPct": week["leftPct"], "resetsAt": week["resetsAt"]}))
}

/// The allowances in the shape of `GET /api/routing/allowances` (without its
/// times), and which of them are missing or stale, for the loop to read.
/// `keys` is None when the routing key file could not be read.
pub fn view(kept: &[(String, Value, String)], homes: &[CodexHome], keys: Option<&[KeyView]>, now: DateTime<Utc>) -> (Value, Wanted) {
    let find = |source: &str| kept.iter().find(|(s, _, _)| s == source).map(|(_, reading, at)| (reading, at.as_str()));
    let mut due = Wanted::default();

    let claude = match find("cswap") {
        None => {
            due.cswap = true;
            Value::Null
        }
        Some((reading, at)) => {
            let old = stale(at, now);
            due.cswap = old;
            let accounts: Vec<Value> = reading["accounts"].as_array().into_iter().flatten().map(|account| {
                let mut row = json!({"number": account["number"], "fingerprint": account["fingerprint"], "active": account["active"] == true});
                if let Some(week) = week(account) {
                    row["week"] = week;
                }
                if account["unknown"].is_object() {
                    row["unknown"] = reason(&account["unknown"]);
                }
                row
            }).collect();
            let mut out = json!({"observedAt": at, "stale": old, "accounts": accounts});
            if reading["unavailable"].is_object() {
                out["unavailable"] = reason(&reading["unavailable"]);
            }
            out
        }
    };

    // `login` is the host's own login, never a listed home's id (routing_accounts::check_homes).
    let targets = std::iter::once(("login", None)).chain(homes.iter().filter(|h| h.id != "login").map(|h| (h.id.as_str(), Some(h.label.as_str()))));
    let mut codex = Vec::new();
    for (id, label) in targets {
        let mut row = json!({"id": id});
        if let Some(label) = label {
            row["label"] = label.into();
        }
        match find(&format!("codex:{id}")) {
            None => due.codex = true,
            Some((reading, at)) => {
                let old = stale(at, now);
                due.codex |= old;
                row["observedAt"] = at.into();
                row["stale"] = old.into();
                if let Some(week) = week(reading) {
                    row["week"] = week;
                }
                if reading["unknown"].is_object() {
                    row["unknown"] = reason(&reading["unknown"]);
                }
            }
        }
        codex.push(row);
    }

    let (mut deepseek, mut none) = (Vec::new(), Vec::new());
    for key in keys.unwrap_or(&[]).iter().filter(|k| k.set) {
        if key.provider != Provider::Deepseek {
            none.push(json!({"keyId": key.id, "provider": key.provider}));
            continue;
        }
        let op = key.source == "1password";
        let mut row = json!({"keyId": key.id, "source": key.source});
        let reading = find(&format!("balance:{}", key.id))
            .filter(|(reading, _)| reading["keyVersion"].as_str().is_none_or(|read| key.version.as_deref() == Some(read)));
        let old = match reading {
            None => true,
            Some((reading, at)) => {
                let old = stale(at, now);
                row["observedAt"] = at.into();
                row["stale"] = old.into();
                if reading["unknown"].is_object() {
                    row["unknown"] = reason(&reading["unknown"]);
                } else {
                    row["available"] = reading["available"].clone();
                    row["balances"] = reading["balances"].clone();
                }
                old
            }
        };
        if old && op {
            due.op_balances = true;
        } else if old {
            due.balances = true;
        }
        deepseek.push(row);
    }

    let mut out = json!({"claude": claude, "codex": codex, "deepseek": deepseek, "noAllowance": none});
    if keys.is_none() {
        out["keysUnavailable"] = json!({"code": "keysUnreadable", "message": "The routing key file could not be read", "messageZh": "读不到路由密钥文件"});
    }
    (out, due)
}

#[cfg(test)]
#[path = "allowances_tests.rs"]
mod tests;
