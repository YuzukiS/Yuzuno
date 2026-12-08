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
//! clientMessageId: a retry of the same reply finds it recorded. The history
//! keeps the order Core accepted the user's messages in, the order the ask's
//! reply is placed by (`sections::accepted`): a message accepted before an
//! answer already recorded (Home's late retry of an earlier one) is not
//! written after it, so the history ends on the user's newest decision, as
//! the ask shows it. A second answer ("Reply again") is a message of its own
//! and is recorded too, but one saying all the one accepted just before it
//! said (the same answer sent again after Home could not confirm the first
//! was delivered) adds nothing the task does not have. What was said is the
//! reply's digest (`home::input_digest`: the choice, words, form, note,
//! images and files, whole), never the entry's text, which is cut at
//! MAX_WORDS: two long answers alike until past the cut, or the same words
//! with other attachments, are two answers. An answer changed back to an
//! earlier one (A, B, then A again) is recorded.
use super::{sections::Row, *};
use crate::input_files::FileRef;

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
    /// All the user said, as its message's receipt keeps it (`home::input_digest`).
    pub said: &'a str,
    /// What the answer carried besides its words.
    pub images: &'a [String],
    pub files: &'a [FileRef],
    /// The message the answer is: the Agent it went to and its clientMessageId.
    pub agent: &'a str,
    pub client: &'a str,
}

/// Records `answer` to the ask `row` on the task it is the card of. False when the ask is no task's card, its task
/// is gone, this message is already recorded there, an answer accepted after it is, or it says all the answer
/// accepted just before it said.
pub(super) fn record(store: &Store, row: &Row, answer: &Answer) -> Result<bool> {
    let mut writer = store.db.write()?;
    let tx = writer.transaction()?;
    let Some(task) = cards::Cards::new(&tx).binding(row)? else { return Ok(false) };
    let exists: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM collaboration_tasks WHERE id=?1)", [&task], |r| r.get(0))?;
    if !exists || recorded(&tx, &task, answer.agent, answer.client)? || !follows(&tx, &task, &row.key, answer)? {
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
    if let Some(attached) = attached(answer.images, answer.files) {
        body.push_str("\n\nAttached: ");
        body.push_str(&attached);
    }
    let actor = crate::collaboration_store::TaskActor { kind: "user".into(), id: "user".into(), name: "You".into() };
    let source = json!({"askReply": {
        "projectId": answer.project, "key": row.key, "sectionId": row.identity, "version": answer.version,
        "agentId": answer.agent, "clientMessageId": answer.client, "said": answer.said,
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

/// Whether `answer` goes after the answers to version `version` of the ask `key` the task's activity has: its
/// message accepted after each of theirs, and not saying all the one accepted just before it said. An answer whose
/// message Core no longer has (its Agent gone) counts as accepted before the others, in the order it was recorded;
/// a message of its own Core has no receipt of counts as the newest.
fn follows(db: &Connection, task: &str, key: &str, answer: &Answer) -> Result<bool> {
    let mine = sections::accepted(db, answer.agent, answer.client)?.unwrap_or(i64::MAX);
    let mut statement = db.prepare(
        "SELECT r.rowid, json_extract(a.data,'$.source.askReply.said') FROM collaboration_task_activity a
         LEFT JOIN agent_receipts r ON r.agent_id=json_extract(a.data,'$.source.askReply.agentId')
             AND r.client_id=json_extract(a.data,'$.source.askReply.clientMessageId')
         WHERE a.task_id=?1 AND json_extract(a.data,'$.kind')='comment' AND json_extract(a.data,'$.source.askReply.key')=?2
             AND json_extract(a.data,'$.source.askReply.version')=?3
         ORDER BY a.seq",
    )?;
    let kept = statement
        .query_map(params![task, key, answer.version], |r| Ok((r.get::<_, Option<i64>>(0)?, r.get::<_, Option<String>>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if kept.iter().any(|(accepted, _)| accepted.is_some_and(|accepted| accepted > mine)) {
        return Ok(false);
    }
    // The answer accepted just before it: the last of the newest place (max_by_key keeps the last of equals).
    let before = kept.iter().max_by_key(|(accepted, _)| accepted.unwrap_or(i64::MIN));
    Ok(before.is_none_or(|(_, said)| said.as_deref() != Some(answer.said)))
}

/// The images and files an answer carried, as its entry names them: how many images, then each file by name.
fn attached(images: &[String], files: &[FileRef]) -> Option<String> {
    let mut named = Vec::new();
    match images.len() {
        0 => {}
        1 => named.push("1 image".to_owned()),
        n => named.push(format!("{n} images")),
    }
    named.extend(files.iter().map(|file| file.name.clone()));
    (!named.is_empty()).then(|| named.join(", "))
}
