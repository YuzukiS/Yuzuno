//! Display-only paste boundaries on the existing message receipt. Native
//! requests continue to carry the original text, never labels or markers.
use crate::model::{MessageInput, MessageReceipt};
use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use unicode_segmentation::UnicodeSegmentation;

pub const BLOCKS: &str = "_yuzunoTextBlocks";
/// The files a message attached, as its bubble shows them: each `{id, name,
/// bytes, path}`, the path being where this Agent reads it (YN-145).
pub const FILES: &str = "_yuzunoFiles";
/// Where the user's words begin in a request's message Core sent (R-73,
/// YN-260), in UTF-16 units of its text: what the rail summarizes of it,
/// in place of Core's head. Display only, like the fields above.
pub const WORDS_AT: &str = "_yuzunoWordsAt";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TextBlock {
    pub id: String,
    /// UTF-16 offsets into MessageInput.text, as used by the composer.
    pub start: usize,
    pub end: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MessageBinding {
    pub turn_id: String,
    pub item_id: String,
    pub user_index: usize,
}

pub fn validate(input: &MessageInput) -> Result<()> {
    let Some(blocks) = &input.text_blocks else {
        return Ok(());
    };
    ensure!(
        blocks.len() <= 128,
        "Too many pasted text blocks (maximum 128)"
    );
    let mut boundaries = HashSet::from([0]);
    let mut offset = 0;
    for c in input.text.chars() {
        offset += c.len_utf16();
        boundaries.insert(offset);
    }
    let mut previous = 0;
    let mut ids = HashSet::new();
    for block in blocks {
        ensure!(
            !block.id.is_empty()
                && block.id.len() <= 100
                && ids.insert(&block.id)
                && block.start >= previous
                && block.end >= block.start
                && boundaries.contains(&block.start)
                && boundaries.contains(&block.end),
            "Invalid pasted text boundaries"
        );
        previous = block.end;
    }
    Ok(())
}

pub fn text(item: &Value) -> String {
    item["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|p| p["type"] == "text" || p["type"] == "inputText")
        .filter_map(|p| p["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

fn synthetic(item: &Value) -> bool {
    item["id"]
        .as_str()
        .and_then(|id| id.strip_prefix("item-"))
        .is_some_and(|s| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit()))
}

/// Attach display metadata only through explicit message identity. Full native
/// history reconstructs item-N IDs; the recorded turn/user position addresses
/// that occurrence. Exact text is an integrity check, never a body search.
pub fn restore(turns: &mut [Value], receipts: &[MessageReceipt], full_history: bool) {
    let restorer = Restorer::new(receipts);
    for turn in turns {
        restorer.restore(turn, full_history);
    }
}

/// `restore` one Turn at a time, the receipts' lookups built once: for a
/// snapshot whose Turns are copied as they merge (T-140).
pub(crate) struct Restorer<'a>(Shown<'a>);

impl<'a> Restorer<'a> {
    pub(crate) fn new(receipts: &'a [MessageReceipt]) -> Self {
        Self(Shown::of(receipts))
    }

    pub(crate) fn restore(&self, turn: &mut Value, full_history: bool) {
        let shown = &self.0;
        let tid = turn["id"].as_str().unwrap_or_default().to_owned();
        let Some(items) = turn["items"].as_array_mut() else {
            return;
        };
        for (index, item) in items
            .iter_mut()
            .filter(|i| i["type"] == "userMessage")
            .enumerate()
        {
            let Some(receipt) = shown.receipt(&tid, index, item, full_history) else { continue };
            if item["clientId"] != receipt.input.client_message_id {
                item["clientId"] = receipt.input.client_message_id.clone().into();
            }
            if renames(item, receipt, &tid) {
                item["id"] = receipt.binding.as_ref().expect("renames").item_id.clone().into();
            }
            if let Some(blocks) = receipt
                .input
                .text_blocks
                .as_ref()
                .filter(|_| item.get(BLOCKS).is_none())
            {
                // Do not apply offsets to a transformed body. Native text is
                // retained, while the exact submitted source is shown/copied.
                if text(item) != receipt.input.text {
                    item["_yuzunoInputText"] = receipt.input.text.clone().into();
                }
                item[BLOCKS] = serde_json::to_value(blocks).expect("text boundaries");
            }
            if files_missing(item, receipt) {
                item[FILES] = shown_files(receipt);
                // The Agent's copy also carries the notice that names each
                // file's path; the user's own words are what is shown.
                if text(item) != receipt.input.text {
                    item["_yuzunoInputText"] = receipt.input.text.clone().into();
                }
            }
            if let Some(at) = words_missing(item, receipt) {
                item[WORDS_AT] = at.into();
            }
        }
    }
}

/// The text the harness was sent for this receipt: the user's words, then the
/// notice naming each file (`input_files::with_notice`); the words alone when
/// there were no files, byte for byte.
fn sent_text(receipt: &MessageReceipt) -> String {
    crate::input_files::with_notice(&receipt.input.text, &receipt.file_paths, &receipt.files)
}

/// `sent_text` for a message sent before YN-260 shortened the notice.
fn legacy_sent_text(receipt: &MessageReceipt) -> String {
    crate::input_files::with_legacy_notice(&receipt.input.text, &receipt.file_paths, &receipt.files)
}

/// Where the user's words begin in the message Core sent for a request, a
/// follow-up or a hand-off (`project_requests::message`), in UTF-16 units:
/// after the blank line that ends Core's head, a single line ending in ':'
/// (every head Core has written, before YN-260 and since). None for any
/// other message, for a hand-off whose words went elsewhere (no blank line),
/// for a head with a line break (a name in it had one: shown whole), and for
/// an Item whose text is not the one sent.
fn words_at(item: &Value, receipt: &MessageReceipt) -> Option<usize> {
    if receipt.origin.as_ref()?["kind"] != crate::project_requests::ORIGIN {
        return None;
    }
    let shown = text(item);
    if shown != sent_text(receipt) && shown != legacy_sent_text(receipt) {
        return None;
    }
    let (head, words) = receipt.input.text.split_once("\n\n")?;
    (!head.contains('\n') && head.ends_with(':') && !words.trim().is_empty()).then(|| head.encode_utf16().count() + 2)
}

/// `words_at`, when the Item does not have it yet.
fn words_missing(item: &Value, receipt: &MessageReceipt) -> Option<usize> {
    item.get(WORDS_AT).is_none().then(|| words_at(item, receipt)).flatten()
}

/// The files a message attached, each with the path its Agent reads it at.
fn shown_files(receipt: &MessageReceipt) -> Value {
    files_shown(&receipt.files, &receipt.file_paths)
}

/// `files`, each read at the path of `paths` in its place, as a message's
/// bubble shows them (`FILES`).
pub(crate) fn files_shown(files: &[crate::input_files::FileRef], paths: &[String]) -> Value {
    Value::Array(files.iter().zip(paths).map(|(file, path)| json!({
        "id": file.id, "name": file.name, "bytes": file.bytes, "path": path,
    })).collect())
}

/// Whether `restore` would add this receipt's files to the Item.
fn files_missing(item: &Value, receipt: &MessageReceipt) -> bool {
    !receipt.files.is_empty() && item.get(FILES).is_none()
}

/// Whether `restore(turns, receipts, full_history)` would change an Item,
/// found without changing one (the same lookups and tests as `restore`).
pub fn restoring(turns: &[Value], receipts: &[MessageReceipt], full_history: bool) -> bool {
    let shown = Shown::of(receipts);
    turns.iter().any(|turn| {
        let tid = turn["id"].as_str().unwrap_or_default();
        turn["items"].as_array().into_iter().flatten().filter(|i| i["type"] == "userMessage").enumerate()
            .any(|(index, item)| shown.receipt(tid, index, item, full_history).is_some_and(|receipt|
                item["clientId"] != receipt.input.client_message_id
                    || renames(item, receipt, tid)
                    || (receipt.input.text_blocks.is_some() && item.get(BLOCKS).is_none())
                    || files_missing(item, receipt)
                    || words_missing(item, receipt).is_some()))
    })
}

/// Whether `restore` gives this user message of Turn `tid` its receipt's
/// bound ID (a synthetic ID replaced).
fn renames(item: &Value, receipt: &MessageReceipt, tid: &str) -> bool {
    receipt.binding.as_ref().is_some_and(|b| b.turn_id == tid && synthetic(item) && item["id"] != b.item_id.as_str())
}

/// The receipts by the identities `restore` looks user messages up with.
struct Shown<'a> {
    clients: HashMap<&'a str, &'a MessageReceipt>,
    identities: HashMap<(&'a str, &'a str), &'a MessageReceipt>,
    positions: HashMap<(&'a str, usize), &'a MessageReceipt>,
}

impl<'a> Shown<'a> {
    fn of(receipts: &'a [MessageReceipt]) -> Self {
        Self {
            clients: receipts.iter().map(|r| (r.input.client_message_id.as_str(), r)).collect(),
            identities: receipts.iter()
                .filter_map(|r| r.binding.as_ref().map(|b| ((b.turn_id.as_str(), b.item_id.as_str()), r)))
                .collect(),
            positions: receipts.iter()
                .filter_map(|r| r.binding.as_ref().map(|b| ((b.turn_id.as_str(), b.user_index), r)))
                .collect(),
        }
    }

    /// The receipt the `index`th user message of Turn `tid` shows.
    fn receipt(&self, tid: &str, index: usize, item: &Value, full_history: bool) -> Option<&'a MessageReceipt> {
        if let Some(client) = item["clientId"].as_str() {
            self.clients.get(client).copied()
        } else {
            self.identities
                .get(&(tid, item["id"].as_str().unwrap_or_default()))
                .copied()
                .or_else(|| {
                    (full_history && synthetic(item))
                        .then(|| self.positions.get(&(tid, index)).copied())
                        .flatten()
                        // The text the harness was sent, which carries the
                        // notice when the message had files: as Core words it
                        // now, or as it did before YN-260.
                        .filter(|r| text(item) == sent_text(r) || text(item) == legacy_sent_text(r))
                })
        }
    }
}

/// Record identity without treating Claude's optimistic/queued input as proof
/// of delivery. Receipt confirmation remains owned by the Harness paths.
pub fn bind(turns: &mut [Value], receipts: &mut [MessageReceipt]) {
    bind_receipts(turns, receipts);
    restore(turns, receipts, false);
}

/// `bind`'s binding of each receipt to the native user message naming its
/// client ID, which only reads the Turns; `restore` then changes them.
pub fn bind_receipts(turns: &[Value], receipts: &mut [MessageReceipt]) {
    let clients: HashMap<_, _> = receipts
        .iter()
        .enumerate()
        .map(|(i, r)| (r.input.client_message_id.clone(), i))
        .collect();
    for turn in turns.iter() {
        let Some(tid) = turn["id"].as_str() else {
            continue;
        };
        for (index, item) in turn["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|i| i["type"] == "userMessage")
            .enumerate()
        {
            let (Some(client), Some(id)) = (item["clientId"].as_str(), item["id"].as_str()) else {
                continue;
            };
            if let Some(&r) = clients.get(client) {
                let receipt = &mut receipts[r];
                if !receipt
                    .binding
                    .as_ref()
                    .is_some_and(|b| b.turn_id == tid && b.item_id == id && b.user_index == index)
                {
                    receipt.binding = Some(MessageBinding {
                        turn_id: tid.into(),
                        item_id: id.into(),
                        user_index: index,
                    });
                }
            }
        }
    }
}

fn slice(text: &str, start: usize, end: usize) -> &str {
    let mut offset = 0;
    let mut from = None;
    let mut to = None;
    for (byte, c) in text
        .char_indices()
        .chain(std::iter::once((text.len(), '\0')))
    {
        if offset == start {
            from = Some(byte);
        }
        if offset == end {
            to = Some(byte);
            break;
        }
        offset += c.len_utf16();
    }
    from.zip(to)
        .and_then(|(a, b)| text.get(a..b))
        .unwrap_or_default()
}

fn long(text: &str) -> bool {
    text.encode_utf16().count() >= 2000
        || text
            .replace("\r\n", "\n")
            .replace('\r', "\n")
            .split('\n')
            .count()
            >= 12
}

/// What the rail shows of a user message, and where that begins in it in
/// UTF-16 units: the text the user wrote (`_yuzunoInputText`, else the
/// message's text) or, for a request's message, the user's words after
/// Core's head (`WORDS_AT`, YN-260; 0 without it, or where it does not
/// fall just after a blank line of that text).
pub fn shown_words(item: &Value) -> (String, usize) {
    let text = item["_yuzunoInputText"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| text(item));
    let length = text.encode_utf16().count();
    match item[WORDS_AT].as_u64().map(|at| at as usize) {
        Some(at) if at >= 2 && at < length && slice(&text, at - 2, at) == "\n\n" => {
            (slice(&text, at, length).to_owned(), at)
        }
        _ => (text, 0),
    }
}

/// A bounded rail projection, with source IDs kept on WorkSummary. It carries
/// no full message body; opening a block uses the existing item payload route,
/// which finds it by its ID. Offsets are into `shown_words`.
pub fn summary_parts(item: &Value) -> Option<Vec<Value>> {
    let (text, at) = shown_words(item);
    let stored: Option<Vec<TextBlock>> = item
        .get(BLOCKS)
        .and_then(|v| serde_json::from_value::<Vec<TextBlock>>(v.clone()).ok())
        .map(|blocks| blocks.into_iter().filter(|b| b.start >= at).map(|b| TextBlock { start: b.start - at, end: b.end - at, ..b }).collect());
    let legacy = stored.is_none();
    let blocks = stored.unwrap_or_else(|| {
        if long(&text) {
            vec![TextBlock {
                id: "legacy".into(),
                start: 0,
                end: text.encode_utf16().count(),
            }]
        } else {
            vec![]
        }
    });
    if blocks.is_empty() {
        return None;
    }
    let mut parts = Vec::new();
    let mut at = 0;
    for block in blocks.iter().take(16) {
        if block.start > at {
            parts.push(json!({"kind":"text","text":slice(&text, at, block.start).chars().take(80).collect::<String>()}));
        }
        let body = slice(&text, block.start, block.end);
        let label: String = body.graphemes(true).take(10).collect();
        parts.push(
            json!({"kind":if legacy {"long"} else {"paste"},"id":block.id,
            "start":block.start,"end":block.end,"label":label,"truncated":label.len() < body.len(),
            "preview":body.chars().take(160).collect::<String>()}),
        );
        at = block.end;
    }
    if blocks.len() > 16 {
        parts.push(json!({"kind":"text","text":"…"}));
    } else if at < text.encode_utf16().count() {
        parts.push(json!({"kind":"text","text":slice(&text, at, text.encode_utf16().count()).chars().take(80).collect::<String>()}));
    }
    Some(parts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{model::AgentDetail, workspace::Workspace};

    fn fixture() -> AgentDetail {
        let body = format!("👨‍👩‍👧‍👦e\u{301}中文123456{}", "\r\n  source".repeat(300));
        let text = format!("before {body} between {body} after\r\n");
        let start = "before ".encode_utf16().count();
        let length = body.encode_utf16().count();
        let blocks = json!([{ "id":"one","start":start,"end":start+length },
            {"id":"two","start":start+length+9,"end":start+length*2+9}]);
        serde_json::from_value(json!({"agent":{"id":"a","name":"A","cwd":"/tmp","model":"m","color":"sage",
            "status":"working","createdAt":"","updatedAt":"","unreadCount":0,"pendingCount":0,"lastSeq":0,"reviewedSeq":0},
            "turns":[{"id":"t","status":"inProgress","items":[
                {"id":"u1","clientId":"c1","type":"userMessage","content":[{"type":"text","text":text}]},
                {"id":"u2","clientId":"c2","type":"userMessage","content":[{"type":"text","text":text}]}]}],
            "pending":[],"artifacts":[],"messageReceipts":[
                {"input":{"clientMessageId":"c1","text":text,"textBlocks":blocks},"status":"sending"},
                {"input":{"clientMessageId":"c2","text":text,"textBlocks":[]},"status":"sending"}]})).unwrap()
    }

    #[test]
    fn files_are_shown_with_their_paths_and_the_notice_stays_out_of_the_bubble() {
        let id = "a".repeat(64);
        let name = "b".repeat(64);
        let receipts: Vec<MessageReceipt> = serde_json::from_value(json!([{
            "input":{"clientMessageId":"c1","text":"Look at these"},
            "files":[{"id":id,"name":"report.pdf","bytes":10},{"id":name,"name":"notes.txt","bytes":3}],
            "filePaths":["/w/input-files/a/one/report.pdf","/w/input-files/a/two/notes.txt"],
            "status":"accepted","turnId":null,"error":null
        }])).unwrap();
        let paths = ["/w/input-files/a/one/report.pdf".to_owned(), "/w/input-files/a/two/notes.txt".to_owned()];
        let sent = crate::input_files::with_notice("Look at these", &paths, &receipts[0].files);
        assert!(sent.contains("(10 B)") && sent.contains("(3 B)"));
        let mut turns = vec![json!({"id":"t","items":[{"id":"u1","clientId":"c1","type":"userMessage",
            "content":[{"type":"text","text":sent}]}]})];
        assert!(restoring(&turns, &receipts, true), "the bubble lacks its files");
        restore(&mut turns, &receipts, true);
        let item = &turns[0]["items"][0];
        assert_eq!(item[FILES], json!([
            {"id":id,"name":"report.pdf","bytes":10,"path":"/w/input-files/a/one/report.pdf"},
            {"id":name,"name":"notes.txt","bytes":3,"path":"/w/input-files/a/two/notes.txt"}]));
        assert_eq!(item["_yuzunoInputText"], "Look at these", "the user's own words, not the notice");
        assert_eq!(text(item), sent, "the Agent's copy is kept as it was sent");
        assert!(!restoring(&turns, &receipts, true), "shown once");
        // Full native history without a client ID: the position names it, and
        // the text it is matched by is the one the harness was sent, notice and all.
        let mut bound = receipts.clone();
        bound[0].binding = Some(MessageBinding { turn_id: "t".into(), item_id: "native-1".into(), user_index: 0 });
        let mut history = vec![json!({"id":"t","items":[{"id":"item-1","type":"userMessage",
            "content":[{"type":"text","text":sent}]}]})];
        restore(&mut history, &bound, true);
        assert_eq!(history[0]["items"][0]["clientId"], "c1", "the position names it");
        assert_eq!(history[0]["items"][0][FILES][0]["path"], "/w/input-files/a/one/report.pdf");
        assert_eq!(history[0]["items"][0]["_yuzunoInputText"], "Look at these");
        // Sent before YN-260 shortened the notice, the harness has it as it was: still matched.
        let legacy = crate::input_files::with_legacy_notice("Look at these", &paths, &receipts[0].files);
        assert_ne!(legacy, sent);
        let mut older = vec![json!({"id":"t","items":[{"id":"item-1","type":"userMessage",
            "content":[{"type":"text","text":legacy}]}]})];
        restore(&mut older, &bound, true);
        assert_eq!(older[0]["items"][0]["clientId"], "c1", "the old notice names it too");
        assert_eq!(older[0]["items"][0]["_yuzunoInputText"], "Look at these");
        // A message without files is left byte for byte, as before.
        let plain: Vec<MessageReceipt> = serde_json::from_value(json!([{
            "input":{"clientMessageId":"c2","text":"hi"},"status":"accepted","turnId":null,"error":null
        }])).unwrap();
        let mut plain_turns = vec![json!({"id":"t","items":[{"id":"u2","clientId":"c2","type":"userMessage",
            "content":[{"type":"text","text":"hi"}]}]})];
        let before = plain_turns.clone();
        restore(&mut plain_turns, &plain, true);
        assert_eq!(plain_turns, before);
    }

    #[test]
    fn boundaries_validate_utf16_and_preserve_empty_edited_blocks() {
        let mut input = fixture().message_receipts.remove(0).input;
        validate(&input).unwrap();
        input.text_blocks.as_mut().unwrap()[0].start += 1; // inside emoji's surrogate pair
        assert!(validate(&input).is_err());
        input.text_blocks = Some(vec![TextBlock {
            id: "empty".into(),
            start: 0,
            end: 0,
        }]);
        validate(&input).unwrap();
        input.text_blocks.as_mut().unwrap().push(TextBlock {
            id: "empty".into(),
            start: 0,
            end: 0,
        });
        assert!(validate(&input).is_err());
    }

    #[test]
    fn receipt_identity_and_boundaries_survive_rows_restart_and_native_history() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("core-data");
        let mut detail = fixture();
        detail.confirm_message_receipts();
        let source = detail.message_receipts[0].input.text.clone();
        let blocks = serde_json::to_value(&detail.message_receipts[0].input.text_blocks).unwrap();
        let core = Workspace::new(path.clone(), "/tmp".into(), "unused".into()).unwrap();
        core.store.insert(&detail).unwrap();
        drop(core);
        let core = Workspace::new(path, "/tmp".into(), "unused".into()).unwrap();
        let saved = core.store.detail("a").unwrap();
        assert_eq!(
            saved.message_receipts[0].binding.as_ref().unwrap().item_id,
            "u1"
        );
        let mut history = vec![json!({"id":"t","items":[
            {"id":"item-1","type":"userMessage","content":[{"type":"text","text":source}]},
            {"id":"item-2","type":"userMessage","content":[{"type":"inputText","text":source}]}]})];
        restore(&mut history, &saved.message_receipts, true);
        assert_eq!(history[0]["items"][0]["id"], "u1");
        assert_eq!(history[0]["items"][0][BLOCKS], blocks);
        assert_eq!(history[0]["items"][1]["id"], "u2");
        assert_eq!(
            history[0]["items"][1][BLOCKS],
            json!([]),
            "identical prose keeps distinct message identity"
        );
        let parts = summary_parts(&history[0]["items"][0]).unwrap();
        assert_eq!(parts[1]["label"], "👨‍👩‍👧‍👦e\u{301}中文123456");
        assert_eq!(parts[1]["id"], "one");
        assert_eq!(parts[3]["id"], "two");
        assert!(serde_json::to_string(&parts).unwrap().len() < 2500);
        assert!(!serde_json::to_string(&parts).unwrap().contains(&source));
        assert_eq!(text(&history[0]["items"][0]), source);
    }

    /// A snapshot's Turns restored one at a time, as a merge from a kept
    /// reply does (T-140), come out as restoring them together does, and note
    /// the same Items in the same order.
    #[test]
    fn restoring_turn_by_turn_is_restoring_them_together() {
        let mut d = fixture();
        d.confirm_message_receipts();
        let source = d.message_receipts[0].input.text.clone();
        let user = |id: &str, client: Option<&str>| {
            let mut item = json!({"id":id,"type":"userMessage","content":[{"type":"text","text":source}]});
            if let Some(client) = client { item["clientId"] = client.into(); }
            item
        };
        let turns = vec![
            json!({"id":"t","items":[user("item-1", None), user("item-2", None)]}),
            json!({"id":"other","items":[user("x", Some("c2")), {"id":"a","type":"agentMessage"}]}),
            json!({"items":[user("item-1", Some("c1"))]}),
            json!({"id":"t","items":[user("item-1", None)]}),
            json!({"id":"empty"}),
        ];
        let mut together = turns.clone();
        restore(&mut together, &d.message_receipts, true);
        let mut each = turns.clone();
        let restorer = Restorer::new(&d.message_receipts);
        for turn in &mut each {
            restorer.restore(turn, true);
        }
        assert_ne!(together, turns, "the fixture restores something");
        assert_eq!(each, together);
    }

    #[test]
    fn metadata_never_matches_prose_in_another_turn_or_conflicting_identity() {
        let mut d = fixture();
        d.confirm_message_receipts();
        let mut turn = d.turns[0].clone();
        for item in turn["items"].as_array_mut().unwrap() {
            item.as_object_mut().unwrap().remove(BLOCKS);
            item.as_object_mut().unwrap().remove("clientId");
            item["id"] = "item-1".into();
        }
        turn["id"] = "other-turn".into();
        restore(std::slice::from_mut(&mut turn), &d.message_receipts, true);
        assert!(turn["items"][0].get(BLOCKS).is_none());
        turn["id"] = "t".into();
        turn["items"][0]["clientId"] = "other-client".into();
        restore(std::slice::from_mut(&mut turn), &d.message_receipts, true);
        assert!(turn["items"][0].get(BLOCKS).is_none());
    }

    /// YN-260: the rail sums up a request's message by the user's words,
    /// from where `restore` found them after Core's head, as it is now or as
    /// it was; anything else, and a record from before, as its whole text.
    #[test]
    fn the_rail_sums_up_a_requests_message_by_the_users_words() {
        let words = "把导出改成按月分组。\nPASTE";
        let paste = words.find("PASTE").unwrap();
        let head = "Request R-12 from the user to project demo. Route or answer it with project_route. The user's words, verbatim:";
        let legacy = "Request R-12 from the user to the project demo (Workspace w, Project p). Route or answer it with project_route; the user's words travel as they are:";
        let origin = json!({"kind":"project_request","projectId":"p","requestId":"r","request":12});
        let case = |client: &str, head: &str, origin: Value| {
            let sent = format!("{head}\n\n{words}");
            let at = head.encode_utf16().count() + 2;
            let start = at + words[..paste].encode_utf16().count();
            let receipt = json!({"input":{"clientMessageId":client,"text":sent,
                "textBlocks":[{"id":"p1","start":start,"end":start + 5}]},"origin":origin,"status":"accepted","turnId":null,"error":null});
            let turn = json!({"id":"t","status":"inProgress","items":[{"id":"u","clientId":client,"type":"userMessage",
                "content":[{"type":"text","text":sent}]}]});
            (serde_json::from_value::<Vec<MessageReceipt>>(json!([receipt])).unwrap(), vec![turn], at)
        };
        for head in [head, legacy] {
            let (receipts, mut turns, at) = case("c1", head, origin.clone());
            assert!(restoring(&turns, &receipts, false), "{head}");
            restore(&mut turns, &receipts, false);
            assert_eq!(turns[0]["items"][0][WORDS_AT], at, "{head}");
            assert!(!restoring(&turns, &receipts, false), "found once");
            let summary = crate::rail::task(&turns[0]).unwrap();
            assert_eq!(summary.text, "把导出改成按月分组。 PASTE");
            let parts = summary.request_parts.unwrap();
            assert_eq!((parts[0]["text"].as_str(), parts[1]["id"].as_str(), parts[1]["start"].as_u64()),
                (Some("把导出改成按月分组。\n"), Some("p1"), Some(words[..paste].encode_utf16().count() as u64)), "the pasted block, over the words");
        }
        // Typed in the composer, the same text is the user's as written.
        let (receipts, mut turns, _) = case("c2", head, json!({"kind":"client"}));
        restore(&mut turns, &receipts, false);
        assert!(turns[0]["items"][0].get(WORDS_AT).is_none());
        assert!(crate::rail::task(&turns[0]).unwrap().text.starts_with("Request R-12"));
        // A head with a line break in it (a name had one), and an Item whose
        // text is not the one sent: shown whole.
        let (receipts, mut turns, _) = case("c3", "Request R-12 from the user to project de\nmo. The user's words, verbatim:", origin.clone());
        restore(&mut turns, &receipts, false);
        assert!(turns[0]["items"][0].get(WORDS_AT).is_none());
        let (receipts, mut turns, _) = case("c4", head, origin.clone());
        turns[0]["items"][0]["content"][0]["text"] = format!("{head}\n\n{words}\n[a harness's note]").into();
        restore(&mut turns, &receipts, false);
        assert!(turns[0]["items"][0].get(WORDS_AT).is_none());
        // A hand-off whose words went elsewhere has no blank line.
        let elsewhere = "The images the user attached to R-12 of project demo on Home; the request's words are in the description of task DEM-3.";
        let receipts: Vec<MessageReceipt> = serde_json::from_value(json!([{"input":{"clientMessageId":"c5","text":elsewhere},
            "origin":origin,"status":"accepted","turnId":null,"error":null}])).unwrap();
        let mut turns = vec![json!({"id":"t","items":[{"id":"u","clientId":"c5","type":"userMessage","content":[{"type":"text","text":elsewhere}]}]})];
        restore(&mut turns, &receipts, false);
        assert!(turns[0]["items"][0].get(WORDS_AT).is_none());
        // A record from before, and a mark that does not fall after a blank line: the whole text.
        let sent = format!("{head}\n\n{words}");
        let item = |at: Option<usize>| {
            let mut item = json!({"id":"u","type":"userMessage","content":[{"type":"text","text":sent}]});
            if let Some(at) = at { item[WORDS_AT] = at.into(); }
            json!({"id":"t","items":[item]})
        };
        for at in [None, Some(3), Some(sent.encode_utf16().count() + 4)] {
            assert!(crate::rail::task(&item(at)).unwrap().text.starts_with("Request R-12"), "{at:?}");
        }
    }

    #[test]
    fn old_long_user_text_is_generic_and_agent_progress_is_not_projected_as_paste() {
        let mut d = fixture();
        d.turns[0]["items"][0]
            .as_object_mut()
            .unwrap()
            .remove(BLOCKS);
        assert_eq!(
            summary_parts(&d.turns[0]["items"][0]).unwrap()[0]["kind"],
            "long"
        );
        d.turns[0]["items"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"a","type":"agentMessage","_yuzunoCompletedText":"An agent update"}));
        let summary = crate::rail::project(&d).unwrap();
        assert_eq!(summary.source, "agent");
        assert!(summary.request_parts.is_none());
    }
}
