//! A result's suggested follow-ups (R-72): up to two concrete next steps its
//! author offers the user beside Confirm done, for one request this task's
//! card went to. Picking one fills the user's follow-up of that request,
//! which they may change before they send it, or not send at all; it sends
//! nothing and confirms nothing (project_requests/suggested.rs reads them).
//!
//! Each result has its own: left out, or `items: []`, the result suggests
//! nothing, and an earlier result's suggestions are never carried over, as a
//! new delivery's acceptance never shows the one before's. One that fails the
//! checks refuses the whole result, before anything is written, as a
//! deliverable does. The front desk's answer to a request with no card takes
//! the same field, checked here the same way (project_requests/routes.rs).
use super::*;

/// At most this many: the approved design's (R-72 #4) zero, one or two.
pub(super) const MAX: usize = 2;
/// One line each, in UTF-16 units, as a deliverable's title (deliverables.rs).
const MAX_LINE: usize = 120;

/// The parameter's schema, for task_submit_result.
pub(super) fn schema() -> Value {
    json!({"type":"object","additionalProperties":false,"required":["items"],
        "description":"Up to 2 concrete follow-ups the user may pick beside Confirm done when this result's request waits for \
            acceptance: picking one fills their follow-up of the request, which they edit and send themselves; nothing is sent \
            for them. This result's own: an earlier result's are not kept, so give them again to keep them.",
        "properties":{
            "request":{"type":"string","description":"R-12: the request they are for, one this task's card went to (task_get \
                requests). Needed only when several did."},
            "items":{"type":"array","maxItems":MAX,"items":{"type":"string","maxLength":MAX_LINE},
                "description":"Each one line of at most 120 characters, in the user's language, a step specific to what this \
                    result delivered (for example \"Add an offline recovery test\"); [] for none."}}})
}

/// project_route's schema for the same parameter: the call's request is theirs.
pub(crate) fn answer_schema() -> Value {
    json!({"type":"object","additionalProperties":false,"required":["items"],
        "description":"Only with an answer route, or replyTo naming the newest follow-up of a request answered with no card: up to \
            2 concrete follow-ups the user may pick beside Confirm done, as task_submit_result's. Picking one fills their follow-up, \
            nothing is sent for them; this answer's own, never an earlier one's. A recorded answer keeps them: sent again, they must \
            be the same.",
        "properties":{
            "items":{"type":"array","maxItems":MAX,"items":{"type":"string","maxLength":MAX_LINE},
                "description":"Each one line of at most 120 characters, in the user's language, a step specific to this answer; [] for none."}}})
}

/// `suggestedFollowUps` checked as an object of `request` and `items`: the
/// request as given (R-12, 12…) and the items, each trimmed, at most MAX;
/// None when left out or null. `what` names whose they are in an error.
pub(crate) fn given(value: Option<&Value>, what: &str) -> Result<Option<(Option<i64>, Vec<String>)>> {
    let entry = match value {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::Object(entry)) => entry,
        Some(_) => bail!("suggested_follow_ups_invalid: suggestedFollowUps is {{\"items\": [...]}}"),
    };
    if let Some(field) = entry.keys().find(|field| !matches!(field.as_str(), "request" | "items")) {
        bail!("suggested_follow_ups_invalid: suggestedFollowUps takes request and items, not {field}");
    }
    let given = match entry.get("items") {
        Some(Value::Array(items)) => items,
        _ => bail!("suggested_follow_ups_invalid: suggestedFollowUps.items is a list of at most {MAX} follow-ups; [] for none"),
    };
    ensure!(
        given.len() <= MAX,
        "suggested_follow_ups_invalid: {} follow-ups; at most {MAX}, each a concrete next step for what {what} delivered",
        given.len()
    );
    let mut items: Vec<String> = Vec::with_capacity(given.len());
    for (index, item) in given.iter().enumerate() {
        let at = format!("suggestedFollowUps.items[{index}]");
        let text = item.as_str().map(str::trim).with_context(|| format!("suggested_follow_ups_invalid: {at} is text"))?;
        ensure!(!text.is_empty(), "suggested_follow_ups_invalid: {at} is empty; leave it out instead");
        ensure!(!text.contains(['\n', '\r']), "suggested_follow_ups_invalid: {at} is one line");
        let length = text.encode_utf16().count();
        ensure!(length <= MAX_LINE, "suggested_follow_ups_invalid: {at} is {length} characters; at most {MAX_LINE}");
        ensure!(!items.iter().any(|kept| kept == text), "suggested_follow_ups_invalid: {at} repeats an earlier follow-up");
        items.push(text.to_owned());
    }
    let request = match entry.get("request") {
        None | Some(Value::Null) => None,
        Some(value) => Some(request_number(value).context(
            "suggested_follow_ups_invalid: suggestedFollowUps.request is a request's number as Core names it, e.g. R-12",
        )?),
    };
    Ok(Some((request, items)))
}

/// `suggestedFollowUps` as the result keeps it: `{request, requestId,
/// items}`, or None when left out, null or without items.
pub(super) fn validate(db: &Connection, task: &SharedTask, value: Option<&Value>) -> Result<Option<Value>> {
    let Some((request, items)) = given(value, "this result")? else { return Ok(None) };
    if items.is_empty() {
        return Ok(None);
    }
    let requests = crate::project_requests::requests_of_task(db, &task.id)?;
    let listed = || requests.iter().map(|(n, _)| format!("R-{n}")).collect::<Vec<_>>().join(", ");
    let (n, id) = match request {
        None => match requests.as_slice() {
            [one] => one.clone(),
            [] => bail!(
                "suggested_follow_ups_invalid: no request went to {}'s card, so no acceptance would show them; leave suggestedFollowUps out",
                task_shown(db, &task.id)
            ),
            _ => bail!("suggested_follow_ups_invalid: {} went to {}; name which one they are for in suggestedFollowUps.request",
                task_shown(db, &task.id), listed()),
        },
        Some(n) => {
            let found = requests.iter().find(|(m, _)| *m == n).cloned();
            found.with_context(|| {
                let went = if requests.is_empty() { "none".to_owned() } else { listed() };
                format!("suggested_follow_ups_invalid: R-{n} did not go to {}'s card (its requests: {went})", task_shown(db, &task.id))
            })?
        }
    };
    Ok(Some(json!({"request":n,"requestId":id,"items":items})))
}

/// R-12, r-12, 12 or the number 12.
fn request_number(value: &Value) -> Option<i64> {
    let number = match value {
        Value::Number(n) => n.as_i64(),
        Value::String(text) => {
            let text = text.trim();
            text.strip_prefix("R-").or_else(|| text.strip_prefix("r-")).unwrap_or(text).parse().ok()
        }
        _ => None,
    };
    number.filter(|n| *n > 0)
}
