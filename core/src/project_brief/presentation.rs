//! The user's Home presentation preference (T-175): how they like Agents to
//! present results on Home. One per Workspace, kept by Core beside the Home
//! order, so it survives a restart and is the same on every device that opens
//! this Workspace; nothing copies it to another Workspace. Only the user sets
//! it, from Settings (GET/PUT /api/home/presentation); no Agent tool does.
//!
//! An Agent that may write a Project's Home content gets `for_agents` as
//! `homePreference`, beside `homeHint` (see `HomeAdvice`), each time it reads
//! the Brief, submits or receives a task result, or publishes a result. A
//! change reaches running sessions with their next such read; nothing is put
//! in a system prompt. It shapes presentation only and grants nothing.
//!
//! Beside it, the user may turn on brief chat replies for requests (R-134,
//! `brief_chat`, off unless they turn it on). It is no part of the preference
//! above: while on, an Agent handling a request reads `BRIEF_CHAT` as
//! `chatHint` in the answer of the call that replies to it or delivers for it
//! (project_route; task_submit_result, and task_update ending the task, on a
//! task a request went to), at most once in each of its Turns (`ChatHints`).
//! It is a reminder in the answer it already gets: no model call, no limit on
//! what the Agent writes, and nothing of the user's words is changed.
use super::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

const KEY: &str = "home.presentation";
/// The note, in characters, after its whitespace is collapsed.
pub(crate) const MAX_NOTE: usize = 300;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Style {
    /// No preference: the general rule, a form chosen by the information.
    #[default]
    Default,
    /// A visual summary first where the information suits it; long
    /// explanations after it.
    Visual,
}

/// What the user chose; as the API takes and returns it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Presentation {
    #[serde(default)]
    pub style: Style,
    /// The user's own words, added after the style.
    #[serde(default)]
    pub note: String,
    /// Brief chat replies for requests (R-134). Left out, as an older page
    /// sends it, the saved choice stays as it is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brief_chat: Option<bool>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Stored {
    style: Style,
    note: String,
    /// Saved before R-134: off.
    #[serde(default)]
    brief_chat: bool,
    updated_at: String,
}

impl Presentation {
    fn is_default(&self) -> bool {
        self.style == Style::Default && self.note.is_empty() && self.brief_chat != Some(true)
    }
}

/// What an Agent handling a request reads while the user keeps brief chat
/// replies on (R-134): what goes on the request, what the chat keeps, what
/// it never shortens, and that it is a reminder only.
pub(crate) const BRIEF_CHAT: &str = "The user turned on brief chat replies for requests: put the whole conclusion, what it rests on, \
    risks, what is unverified, the choices and any Ask the user needs on the request itself (an answer's or a note's detail, a report, \
    an Ask); once it is delivered there, keep your reply in the conversation to a short receipt that names the request. Not for direct \
    chat, an explanation the user asked for, a failure, a blocker or a needed warning. A reminder only: it cuts nothing and changes no \
    permission.";

/// The Turn each Agent last read `BRIEF_CHAT` in, kept while Core runs: so
/// it is given once a Turn, and once more at most after a restart.
#[derive(Default)]
pub(crate) struct ChatHints(std::sync::Mutex<HashMap<String, String>>);

/// `BRIEF_CHAT` for `agent` now, in its Turn `turn`: while the user has brief
/// chat replies on, the first time in that Turn (every time when Core knows
/// no Turn); None otherwise. A reminder is advice: a fault reading it leaves
/// it out, never fails the call.
pub(crate) fn chat_hint(store: &Store, db: &Connection, agent: &str, turn: Option<&str>) -> Option<&'static str> {
    match stored(db) {
        Ok(Some(saved)) if saved.brief_chat => {}
        Ok(_) => return None,
        Err(error) => {
            eprintln!("Brief chat replies unreadable: {error:#}");
            return None;
        }
    }
    let Some(turn) = turn else { return Some(BRIEF_CHAT) };
    let mut given = store.chat_hints.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if given.get(agent).is_some_and(|last| last == turn) {
        return None;
    }
    given.insert(agent.to_owned(), turn.to_owned());
    Some(BRIEF_CHAT)
}

/// Sets `chatHint` on a call's answer for `agent` (`chat_hint`), in the Turn
/// its activity records as its source.
pub(crate) fn add_chat_hint(store: &Store, db: &Connection, agent: &str, output: &mut Value) {
    let turn = store.brief_in(db, agent).ok().flatten().and_then(|brief| brief.active_turn);
    if let Some(hint) = chat_hint(store, db, agent, turn.as_deref()) {
        output["chatHint"] = hint.into();
    }
}

/// What an Agent is given: the preference, labelled as the user's, with what
/// it never outweighs. None without one.
pub(crate) fn agent_text(presentation: &Presentation) -> Option<String> {
    if presentation.is_default() {
        return None;
    }
    let mut text = String::from("The user's Home presentation preference for this Workspace:");
    if presentation.style == Style::Visual {
        text.push_str(" lead with a visual summary where it suits (a measured chart, a real screenshot or a labelled sketch), long explanations after.");
    }
    if !presentation.note.is_empty() {
        text.push_str(&format!(" In the user's words: \"{}\"", presentation.note));
    }
    text.push_str(" Presentation only: exact figures, stated limits and risks, accessibility and the user's current instructions come first; it changes no permission or Ask.");
    Some(text)
}

fn stored(db: &Connection) -> Result<Option<Stored>> {
    let raw: Option<String> = db
        .query_row("SELECT value FROM workspace_meta WHERE key=?1", [KEY], |r| r.get(0))
        .optional()?;
    Ok(raw.and_then(|raw| match serde_json::from_str(&raw) {
        Ok(stored) => Some(stored),
        Err(error) => {
            // Unreadable: no preference, as if the user had not set one.
            eprintln!("Home presentation preference unreadable: {error}");
            None
        }
    }))
}

/// The text for Agents (`agent_text`) of what the user saved.
pub(crate) fn for_agents(db: &Connection) -> Result<Option<String>> {
    Ok(stored(db)?.and_then(|s| agent_text(&Presentation { style: s.style, note: s.note, brief_chat: None })))
}

/// The preference as Settings shows it, with exactly what Agents are given:
/// `agentText` beside Home advice, `briefChatText` while handling a request.
pub(super) fn view(db: &Connection) -> Result<Value> {
    let saved = stored(db)?;
    let (presentation, brief_chat, updated_at) = match saved {
        Some(s) => (Presentation { style: s.style, note: s.note, brief_chat: None }, s.brief_chat, Some(s.updated_at)),
        None => (Presentation::default(), false, None),
    };
    Ok(json!({"style":presentation.style,"note":presentation.note,"briefChat":brief_chat,"updatedAt":updated_at,
        "scope":"workspace","agentText":agent_text(&presentation),"briefChatText":brief_chat.then_some(BRIEF_CHAT)}))
}

/// Saves what the user chose; the default (no style, no note, brief chat
/// replies off) removes it, which restores the general rule. Brief chat
/// replies left out keep what was saved.
pub(super) fn save(store: &Store, input: Presentation) -> Result<Value> {
    let note = input.note.split_whitespace().collect::<Vec<_>>().join(" ");
    ensure!(note.chars().count() <= MAX_NOTE, "invalid_input: the note has {} characters; the limit is {MAX_NOTE}", note.chars().count());
    {
        let db = store.db.write()?;
        let brief_chat = match input.brief_chat {
            Some(on) => on,
            None => stored(&db)?.is_some_and(|saved| saved.brief_chat),
        };
        let presentation = Presentation { style: input.style, note, brief_chat: Some(brief_chat) };
        if presentation.is_default() {
            db.execute("DELETE FROM workspace_meta WHERE key=?1", [KEY])?;
        } else {
            let stored = Stored { style: presentation.style, note: presentation.note, brief_chat, updated_at: now() };
            db.execute(
                "INSERT INTO workspace_meta(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                params![KEY, serde_json::to_string(&stored)?],
            )?;
        }
    }
    view(&*store.db.read()?)
}
