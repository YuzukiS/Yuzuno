//! The user's answer to a task's Ask, kept in that task's activity (R-84 ④).
//!
//! An answer from Home reaches the Ask's owner as a message, which lives in
//! that Agent's conversation. Once Core has it delivered (`home::delivered`),
//! it also writes it into the activity of the task the Ask is the card of
//! (`Cards::binding`, as Home binds it), so whoever answers for the task
//! later, a new executor included, reads the decision in the task's history
//! rather than in a conversation that is not theirs. The entry is the
//! user's: what they answered, to which Ask and version, in their own words.
//! It records an answer and nothing else: no status, progress or result of
//! the task changes, and nothing is approved or done because of it.
//!
//! Each delivered message is recorded once, by the Agent it went to and its
//! clientMessageId: a retry of the same reply finds it recorded. A second
//! answer ("Reply again") is a message of its own and is recorded too, but
//! the same answer to the same version sent again right after itself (after
//! Home could not confirm the first was delivered) adds nothing the task does
//! not have. An answer changed back to an earlier one (A, B, then A again) is
//! recorded, so the history ends on the user's latest decision.
use super::{sections::Row, *};

/// At most this many characters of the user's words go into the entry, well under a task comment's limit; longer
/// words are cut there and say so, and the message itself still carried them whole.
const MAX_WORDS: usize = 12_000;

/// One delivered answer to an ask, as its task's activity keeps it.
pub(super) struct Answer<'a> {
    pub project: &'a str,
    /// The version of the ask it answers.
    pub version: i64,
    /// The question as the user saw it: the ask's title.
    pub title: &'a str,
    /// The user's words as the ask's reply keeps them: an option's label and their text, or a form's answers and
    /// the note beside them.
    pub words: &'a str,
    /// The message the answer is: the Agent it went to and its clientMessageId.
    pub agent: &'a str,
    pub client: &'a str,
}

/// Records `answer` to the ask `row` on the task it is the card of. False when the ask is no task's card, its task
/// is gone, or this message is already recorded there.
pub(super) fn record(store: &Store, row: &Row, answer: &Answer) -> Result<bool> {
    let mut writer = store.db.write()?;
    let tx = writer.transaction()?;
    let Some(task) = cards::Cards::new(&tx).binding(row)? else { return Ok(false) };
    let exists: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM collaboration_tasks WHERE id=?1)", [&task], |r| r.get(0))?;
    if !exists || recorded(&tx, &task, answer.agent, answer.client)? {
        return Ok(false);
    }
    let mut words: String = answer.words.chars().take(MAX_WORDS).collect();
    let cut = words.len() < answer.words.len();
    if cut {
        words.push('…');
    }
    let mut body = format!("Answered on Home: «{}» (`{}`, version {})", answer.title, row.key, answer.version);
    if !words.trim().is_empty() {
        body.push_str("\n\n");
        body.push_str(&words);
    }
    if cut {
        body.push_str("\n\n(Cut here; the message to the Agent carried the whole answer.)");
    }
    if latest(&tx, &task, &row.key, answer.version)?.as_deref() == Some(body.as_str()) {
        return Ok(false);
    }
    let actor = crate::collaboration_store::TaskActor { kind: "user".into(), id: "user".into(), name: "You".into() };
    let source = json!({"askReply": {
        "projectId": answer.project, "key": row.key, "sectionId": row.identity, "version": answer.version,
        "agentId": answer.agent, "clientMessageId": answer.client,
    }});
    crate::collaboration_store::activity(&tx, &task, "comment", &actor, &source, json!({"body": body}))?;
    tx.commit()?;
    Ok(true)
}

/// Whether the message (Agent, clientMessageId) is already in the task's activity as an answer.
fn recorded(db: &Connection, task: &str, agent: &str, client: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM collaboration_task_activity WHERE task_id=?1 AND json_extract(data,'$.kind')='comment'
         AND json_extract(data,'$.source.askReply.agentId')=?2 AND json_extract(data,'$.source.askReply.clientMessageId')=?3)",
        params![task, agent, client],
        |r| r.get(0),
    )?)
}

/// The newest answer to version `version` of the ask `key` in the task's activity, as its body says it: an answer
/// equal to it is the same answer sent again as a new message, while one equal only to an earlier answer is the user
/// changing their mind back.
fn latest(db: &Connection, task: &str, key: &str, version: i64) -> Result<Option<String>> {
    Ok(db
        .query_row(
            "SELECT json_extract(data,'$.body') FROM collaboration_task_activity WHERE task_id=?1
             AND json_extract(data,'$.kind')='comment' AND json_extract(data,'$.source.askReply.key')=?2
             AND json_extract(data,'$.source.askReply.version')=?3 ORDER BY seq DESC LIMIT 1",
            params![task, key, version],
            |r| r.get(0),
        )
        .optional()?)
}
