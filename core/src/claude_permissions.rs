//! Why a Claude tool call did not run (YN-267, R-80), as Claude Code
//! reports it, on the call's Item and its Turn.
//!
//! Three records say it, each kept apart from the call's own result:
//!  - `system/permission_denied` names a call refused without asking, with
//!    who decided (`decision_reason_type`: a rule, auto mode's classifier, the
//!    mode, …), a code and the decider's words. Claude Code sends it on a best
//!    effort only, and never for a hook's denial.
//!  - Core's own record that the user declined a request in Yuzuno, with the
//!    reason they gave (`declined_by_user`).
//!  - The result's `permission_denials`, the authoritative list of the calls
//!    of the Turn that did not run; `auto_mode_unchecked` marks one auto mode
//!    refused because its check gave no verdict, never a judgment that it is
//!    unsafe.
//!
//! An Item's `permission` is `{outcome:"denied", by?, code?, unchecked?,
//! reason?}`, and the Turn's `unrun` lists, in the result's order, `{toolUseId,
//! name, by?, code?, unchecked?, reason?}` for each call that did not run.
//! Their texts are plain text from Claude Code or the user: shown, never
//! acted on. Nothing here answers, retries or allows a call.
//!
//! Every function reads only the event it is given, so replaying the journal
//! rebuilds the same record.
use serde_json::{json, Map, Value};

/// How Claude Code (2.1.337, Agent SDK 0.3.337 `SDKResultSuccess`) ends an
/// `errors` entry that says auto mode could not check some calls.
const UNCHECKED_MARKER: &str = "[auto_mode_unchecked]";
/// The longest reason kept, in UTF-8 bytes, as the bridge cuts its texts and
/// the user's reason (`MAX_DENY_REASON_BYTES`).
const MAX_TEXT_BYTES: usize = 2000;
/// The longest tool name or code kept, in characters.
const MAX_NAME_CHARS: usize = 200;
const MAX_CODE_CHARS: usize = 64;
/// Who decided, when Yuzuno's user declined the call.
pub(crate) const BY_USER: &str = "user";

/// `value` as plain text: control characters (and the ANSI escapes they
/// start) removed, trimmed, and cut to whole characters of at most
/// MAX_TEXT_BYTES bytes. Not text, or empty, is none.
pub(crate) fn plain_text(value: &Value) -> Option<String> {
    let text = value.as_str()?;
    let mut kept = String::with_capacity(text.len().min(MAX_TEXT_BYTES));
    let mut chars = text.chars().peekable();
    let mut space = false;
    while let Some(c) = chars.next() {
        if c == '\u{1b}' && chars.peek() == Some(&'[') {
            // A CSI sequence: ESC [, parameters, then one final byte.
            chars.next();
            while let Some(next) = chars.next() {
                if ('@'..='~').contains(&next) {
                    break;
                }
            }
            continue;
        }
        if c.is_control() {
            space = true;
            continue;
        }
        if space && !kept.is_empty() {
            if kept.len() + 1 > MAX_TEXT_BYTES {
                break;
            }
            kept.push(' ');
        }
        space = false;
        if kept.len() + c.len_utf8() > MAX_TEXT_BYTES {
            break;
        }
        kept.push(c);
    }
    let kept = kept.trim();
    (!kept.is_empty()).then(|| kept.to_owned())
}

/// A name Claude Code gives (a tool's, a decider's, a code), kept only as
/// letters, digits and `_-.:` of at most `max` characters.
fn name(value: &Value, max: usize) -> Option<String> {
    let text = value.as_str()?;
    let fits = !text.is_empty()
        && text.chars().count() <= max
        && text.chars().all(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | '.' | ':'));
    fits.then(|| text.to_owned())
}

fn call_id(value: &Value) -> Option<&str> {
    value.as_str().filter(|id| !id.is_empty() && id.len() <= 200)
}

fn put(target: &mut Map<String, Value>, key: &str, value: Option<String>) {
    if let Some(value) = value {
        target.insert(key.into(), value.into());
    }
}

/// The Item of call `id` in `turn`, made as the tool's result would make it
/// when no frame named the call before (`claude::project_event_at`).
fn call_item<'a>(turn: &'a mut Value, id: &str, tool: Option<String>) -> &'a mut Value {
    let items = turn["items"].as_array_mut().expect("turn items");
    let at = items.iter().position(|item| item["id"] == id).unwrap_or_else(|| {
        items.push(json!({"id":id,"type":"claudeToolUse","name":tool.unwrap_or_else(|| "Tool".into())}));
        items.len() - 1
    });
    &mut items[at]
}

/// `system/permission_denied`: the call it names was refused without
/// asking, by whom and why. A later word on the same call replaces it.
pub(crate) fn denied(turn: &mut Value, event: &Value) {
    let Some(id) = call_id(&event["tool_use_id"]) else {
        return;
    };
    let mut permission = Map::new();
    permission.insert("outcome".into(), "denied".into());
    put(&mut permission, "by", name(&event["decision_reason_type"], MAX_CODE_CHARS));
    put(&mut permission, "code", name(&event["decision_reason_code"], MAX_CODE_CHARS));
    put(&mut permission, "reason", plain_text(&event["decision_reason"]));
    call_item(turn, id, name(&event["tool_name"], MAX_NAME_CHARS))["permission"] = permission.into();
}

/// The user declined call `id` in Yuzuno, with `reason` if they gave one.
/// The call's Item says so, and its entry in `unrun` if the result came
/// first. A call the Turn doesn't hold is left alone.
pub(crate) fn declined_by_user(turn: &mut Value, id: &str, reason: &Value) {
    let Some(item) = turn["items"].as_array_mut().and_then(|items| items.iter_mut().find(|item| item["id"] == id)) else {
        return;
    };
    let mut permission = Map::new();
    permission.insert("outcome".into(), "denied".into());
    permission.insert("by".into(), BY_USER.into());
    put(&mut permission, "reason", plain_text(reason));
    item["permission"] = permission.clone().into();
    for entry in turn["unrun"].as_array_mut().into_iter().flatten().filter(|entry| entry["toolUseId"] == id) {
        let entry = entry.as_object_mut().expect("unrun entry");
        for key in ["by", "code", "unchecked", "reason"] {
            entry.remove(key);
        }
        entry.extend(permission.iter().filter(|(key, _)| *key != "outcome").map(|(key, value)| (key.clone(), value.clone())));
    }
}

/// The result's `permission_denials`: each call it lists did not run. Its
/// Item says so, with what the earlier records said of it (or nothing more
/// when none did), and the Turn's `unrun` lists them. A result listing none
/// leaves the Turn without `unrun`.
pub(crate) fn settle(turn: &mut Value, event: &Value) {
    let mut unrun = Vec::new();
    for denial in event["permission_denials"].as_array().into_iter().flatten() {
        let Some(id) = call_id(&denial["tool_use_id"]) else {
            continue;
        };
        let tool = name(&denial["tool_name"], MAX_NAME_CHARS);
        let item = call_item(turn, id, tool.clone());
        if !item["permission"].is_object() {
            item["permission"] = json!({"outcome":"denied"});
        }
        let permission = item["permission"].as_object_mut().expect("permission");
        put(permission, "unchecked", name(&denial["auto_mode_unchecked"], MAX_CODE_CHARS));
        let mut entry = Map::new();
        entry.insert("toolUseId".into(), id.into());
        put(&mut entry, "name", tool.or_else(|| item["name"].as_str().map(str::to_owned)));
        for key in ["by", "code", "unchecked", "reason"] {
            if let Some(value) = item["permission"].get(key) {
                entry.insert(key.into(), value.clone());
            }
        }
        unrun.push(Value::Object(entry));
    }
    match turn.as_object_mut() {
        Some(turn) if unrun.is_empty() => {
            turn.remove("unrun");
        }
        Some(turn) => {
            turn.insert("unrun".into(), unrun.into());
        }
        None => {}
    }
}

fn errors(event: &Value) -> Vec<&str> {
    event["errors"].as_array().into_iter().flatten().filter_map(Value::as_str).collect()
}

fn lists_unchecked(event: &Value) -> bool {
    event["permission_denials"]
        .as_array()
        .is_some_and(|denials| denials.iter().any(|denial| denial["auto_mode_unchecked"].is_string()))
}

/// Some of the result's errors say auto mode could not check calls it lists
/// as `auto_mode_unchecked`.
pub(crate) fn any_unchecked(event: &Value) -> bool {
    lists_unchecked(event) && errors(event).iter().any(|error| error.trim_end().ends_with(UNCHECKED_MARKER))
}

/// The result is an error only because auto mode could not check calls it
/// lists as `auto_mode_unchecked`: a successful Turn's, every error with the
/// marker. Its final text is then Claude's reply, as Claude Code documents
/// (`SDKResultMessage`).
pub(crate) fn only_unchecked(event: &Value) -> bool {
    let errors = errors(event);
    event["is_error"] == true
        && event["subtype"] == "success"
        && lists_unchecked(event)
        && !errors.is_empty()
        && errors.len() == event["errors"].as_array().map_or(0, Vec::len)
        && errors.iter().all(|error| error.trim_end().ends_with(UNCHECKED_MARKER))
}

/// A session warning Claude Code shows (`system/informational` of level
/// `warning`), such as auto mode's check not reaching its server:
/// `{tag?, text}`, its words as plain text.
pub(crate) fn notice(event: &Value) -> Option<Value> {
    if event["level"] != "warning" {
        return None;
    }
    let text = plain_text(&event["content"])?;
    let mut notice = Map::new();
    put(&mut notice, "tag", name(&event["tag"], MAX_CODE_CHARS));
    notice.insert("text".into(), text.into());
    Some(notice.into())
}

/// The warnings kept for a session: at most this many, one of each tag.
pub(crate) const MAX_NOTICES: usize = 4;

/// `notices` with `notice` added: it replaces an earlier one of its tag (or
/// its text, untagged), and the oldest go past MAX_NOTICES.
pub(crate) fn add_notice(notices: &mut Vec<Value>, notice: Value) {
    let same = |kept: &Value| match notice["tag"].as_str() {
        Some(tag) => kept["tag"] == tag,
        None => kept["tag"].is_null() && kept["text"] == notice["text"],
    };
    notices.retain(|kept| !same(kept));
    notices.push(notice);
    let over = notices.len().saturating_sub(MAX_NOTICES);
    notices.drain(..over);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_text_drops_controls_and_escapes_and_cuts_whole_characters() {
        assert_eq!(plain_text(&json!("  \u{1b}[31mred\u{1b}[0m\nline\t2  ")).as_deref(), Some("red line 2"));
        assert_eq!(plain_text(&json!(" \u{7} ")), None);
        assert_eq!(plain_text(&json!(42)), None);
        let long = "中".repeat(700);
        let kept = plain_text(&json!(long)).unwrap();
        assert!(kept.len() <= MAX_TEXT_BYTES && kept.chars().all(|c| c == '中'));
        assert_eq!(kept.chars().count(), 666);
    }

    #[test]
    fn names_are_kept_only_as_codes() {
        assert_eq!(name(&json!("auto_mode_no_check_in_session"), MAX_CODE_CHARS).as_deref(), Some("auto_mode_no_check_in_session"));
        assert_eq!(name(&json!("mcp__yuzuno__task_get"), MAX_NAME_CHARS).as_deref(), Some("mcp__yuzuno__task_get"));
        assert_eq!(name(&json!("<b>rule</b>"), MAX_CODE_CHARS), None);
        assert_eq!(name(&json!("x".repeat(65)), MAX_CODE_CHARS), None);
    }

    #[test]
    fn only_unchecked_errors_are_told_from_others() {
        let unchecked = json!({"type":"result","subtype":"success","is_error":true,
            "errors":["Auto mode could not check some actions Claude tried, so they did not run: Bash. To run them, use another permission mode. [auto_mode_unchecked]"],
            "permission_denials":[{"tool_name":"Bash","tool_use_id":"a","tool_input":{},"auto_mode_unchecked":"no_check_in_session"}]});
        assert!(only_unchecked(&unchecked) && any_unchecked(&unchecked));
        let mut mixed = unchecked.clone();
        mixed["errors"].as_array_mut().unwrap().push("API Error: 529 overloaded".into());
        assert!(!only_unchecked(&mixed) && any_unchecked(&mixed));
        // The marker without a listed call, or a call without the marker, is not enough.
        let mut unlisted = unchecked.clone();
        unlisted["permission_denials"][0].as_object_mut().unwrap().remove("auto_mode_unchecked");
        assert!(!only_unchecked(&unlisted) && !any_unchecked(&unlisted));
        let mut no_errors = unchecked.clone();
        no_errors["errors"] = json!([]);
        assert!(!only_unchecked(&no_errors));
        let mut stopped = unchecked.clone();
        stopped["subtype"] = "error_during_execution".into();
        assert!(!only_unchecked(&stopped));
        let mut odd = unchecked;
        odd["errors"].as_array_mut().unwrap().push(json!({"not":"text"}));
        assert!(!only_unchecked(&odd));
    }

    #[test]
    fn notices_keep_one_of_each_tag_and_the_newest() {
        let mut notices = vec![];
        for (tag, text) in [("a", "1"), ("b", "2"), ("a", "3"), ("c", "4"), ("d", "5"), ("e", "6")] {
            add_notice(&mut notices, json!({"tag":tag,"text":text}));
        }
        let texts: Vec<_> = notices.iter().map(|n| n["text"].as_str().unwrap()).collect();
        assert_eq!(texts, ["3", "4", "5", "6"]);
        assert_eq!(notice(&json!({"type":"system","subtype":"informational","level":"info","content":"x"})), None);
        assert_eq!(notice(&json!({"type":"system","subtype":"informational","level":"warning","content":"Careful\u{1b}[0m","tag":"t"})),
            Some(json!({"tag":"t","text":"Careful"})));
    }
}
