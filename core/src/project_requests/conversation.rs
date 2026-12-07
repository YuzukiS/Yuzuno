//! What a conversation shows of a message Core sent for a request (R-73,
//! YN-260): the request's message to the front desk, a follow-up's, or a
//! route's hand-off to the Agent answering for a card. Each such message is
//! Core's head, then the user's words as they are (`message`). The web draws
//! it as a request card: the Project, the request's number and kind, and the
//! user's words, with the whole message as sent behind "Original message".
//!
//! Everything here is read from Core's own records, never from the text:
//! the `origin` Core put on the message's receipt names the request, its
//! follow-up or its route, and the words are the ones Core kept for them.
//! The message as sent is only checked against those words: they must be
//! its end, after the blank line `message` puts between head and words.
//! A message that does not end so is not marked, and is shown whole, as is
//! one whose request is gone. A hand-off whose words went elsewhere (routes.rs
//! `Opening::Attachments`) is marked without them.
use super::{split, ORIGIN};
use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

/// The `_yuzunoRequest` of a user message whose receipt names this `origin`
/// and was sent as `sent` (`input.text`), or None to show it as its text:
/// - `projectId`, `workspaceId`, and `projectName`, the Project's name now
///   (absent once it has none);
/// - `request`, its number n, and `kind`: `request`, `followUp` (with
///   `followUp`, its number m) or `handOff` (with `task`, the task its card
///   is of, as tasks are shown, when the route names one);
/// - `opened`, for a request a proposal or a follow-up opened (YN-237 ④,
///   YN-248 ③): `{from:"proposal", request}` or `{from:"split", request,
///   followUp}`;
/// - `wordsAt` and `wordsLength`: where the words begin in `sent` and how
///   long they are, both in UTF-16 code units as the web counts them.
///   Absent only for a hand-off that did not carry the words.
pub(crate) fn mark(db: &Connection, origin: &Value, sent: &str) -> Result<Option<Value>> {
    let (Some(project), Some(request), Some(n)) = (origin["projectId"].as_str(), origin["requestId"].as_str(), origin["request"].as_i64())
    else {
        return Ok(None);
    };
    if origin["kind"] != ORIGIN || !matches!(origin.get("workspaceId"), None | Some(Value::Null | Value::String(_))) {
        return Ok(None);
    }
    let Some((kept_n, text)) = db
        .query_row("SELECT n,text FROM project_requests WHERE id=?1 AND project_id=?2", params![request, project], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })
        .optional()?
    else {
        return Ok(None);
    };
    if kept_n != n {
        return Ok(None);
    }
    let mut shown = json!({"projectId":project,"workspaceId":origin["workspaceId"],"request":n});
    if let Some(name) = db
        .query_row("SELECT json_extract(data,'$.name') FROM projects WHERE id=?1", [project], |r| r.get::<_, Option<String>>(0))
        .optional()?
        .flatten()
    {
        shown["projectName"] = name.into();
    }
    let (reply, route) = (origin.get("reply"), origin.get("route"));
    let words = match (reply, route) {
        (Some(m), None) => {
            let Some(m) = m.as_i64() else { return Ok(None) };
            let Some(words) = db
                .query_row("SELECT text FROM project_request_replies WHERE request_id=?1 AND n=?2", params![request, m], |r| {
                    r.get::<_, String>(0)
                })
                .optional()?
            else {
                return Ok(None);
            };
            shown["kind"] = "followUp".into();
            shown["followUp"] = m.into();
            words
        }
        (None, Some(idx)) => {
            let Some(idx) = idx.as_i64() else { return Ok(None) };
            shown["kind"] = "handOff".into();
            let task = db
                .query_row("SELECT task_id FROM project_routes WHERE request_id=?1 AND idx=?2", params![request, idx], |r| {
                    r.get::<_, Option<String>>(0)
                })
                .optional()?
                .flatten();
            if let Some(task) = task {
                shown["task"] = crate::collaboration_store::task_shown(db, &task).into();
            }
            text
        }
        (None, None) => {
            shown["kind"] = "request".into();
            if let Some(from) = super::from_of(db, request)? {
                shown["opened"] = json!({"from":"proposal","request":from.n});
            } else if let Some(from) = split::from_of(db, request)? {
                shown["opened"] = json!({"from":"split","request":from.n,"followUp":from.follow_up});
            }
            text
        }
        (Some(_), Some(_)) => return Ok(None),
    };
    match words_at(sent, &words) {
        Some(at) => {
            shown["wordsAt"] = at.into();
            shown["wordsLength"] = words.encode_utf16().count().into();
        }
        // A hand-off's words may be in its task's description or the front
        // desk's mail instead; a request's and a follow-up's never are.
        None if shown["kind"] == "handOff" => {}
        None => return Ok(None),
    }
    Ok(Some(shown))
}

/// Where `words` begin in `sent`, in UTF-16 code units, when `sent` is a head,
/// a blank line and then exactly `words` (`message`); else None.
fn words_at(sent: &str, words: &str) -> Option<usize> {
    let head = sent.strip_suffix(words)?.strip_suffix("\n\n")?;
    (!head.is_empty()).then(|| head.encode_utf16().count() + 2)
}

#[cfg(test)]
mod tests {
    use super::words_at;

    #[test]
    fn the_words_are_found_only_as_the_end_after_a_blank_line() {
        assert_eq!(words_at("Head:\n\nhello", "hello"), Some(7));
        // UTF-16, as the web counts: 🦊 is two code units, 中 one.
        assert_eq!(words_at("🦊中\n\n你好", "你好"), Some(5));
        assert_eq!(words_at("Head:\nhello", "hello"), None, "no blank line before the words");
        assert_eq!(words_at("Head:\n\nhello there", "hello"), None, "the words are not the end");
        assert_eq!(words_at("\n\nhello", "hello"), None, "no head");
        assert_eq!(words_at("hello", "hello"), None, "the words alone are not a message Core composed");
    }
}
