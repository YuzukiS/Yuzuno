//! A follow-up opened as a request of its own (YN-248 ③): when the user
//! asks, in a follow-up, for it to be a request of its own, the front desk
//! says so with project_route `splitFollowUp` (routes.rs). Core opens the
//! Project's next request with that follow-up's words, blocks, images and
//! files as the user wrote them, links the two both ways (the new request's
//! `splitFrom`, the follow-up's `splitTo`), sends it to the front desk as any
//! request, and keeps the front desk's note on the first request as its
//! reply to that follow-up. A follow-up opened so is answered there, and
//! never takes back what that request delivered (progress.rs `round`).
//!
//! Only the front desk opens one, and only from a follow-up of the request it
//! names. One per follow-up: its message ID (`message_id`) is the same for
//! every call, so a call again, its retry or a later one finds the request
//! opened before and sends the same message, never a second request.
use super::{
    check, check_files, check_images, front_desk_now, kept_blocks, kept_files, kept_images, lock, message, not_submitted, place_of,
    refuse_archived, refuse_files, refuse_images, reply_row, request_row, routes, send, split_head, Request, Words, MINE, ORIGIN, REPLY,
    REQUEST,
};
use crate::{collaboration_credentials::MessageNotSubmitted, model::MessageReceipt, workspace::Workspace};
use anyhow::{Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::sync::Arc;

/// SQL on a follow-up `alias` (project_request_replies): it was opened as a
/// request of its own, so it is answered and takes back nothing.
pub(super) fn opened(alias: &str) -> String {
    format!(
        "EXISTS(SELECT 1 FROM project_requests s WHERE s.split_from_request={alias}.request_id AND s.split_from_reply={alias}.n)"
    )
}

/// SQL on a note `alias` (project_request_notes): it answers follow-ups,
/// each opened as a request of its own. Such a note, as the follow-ups it
/// answers, is no change of the request it is on (progress.rs `show`).
pub(super) fn only_opened(alias: &str) -> String {
    format!(
        "({alias}.reply_to IS NOT NULL AND json_array_length({alias}.reply_to)>0 AND NOT EXISTS(SELECT 1 FROM json_each({alias}.reply_to) j \
         WHERE NOT EXISTS(SELECT 1 FROM project_requests s WHERE s.split_from_request={alias}.request_id AND s.split_from_reply=j.value)))"
    )
}

/// The newest note and follow-up of `request` that change it: not a
/// follow-up opened as a request of its own, nor a note answering only such.
pub(super) fn newest_change(db: &Connection, request: &str) -> Result<(Option<String>, Option<String>)> {
    let note = db.query_row(
        &format!("SELECT MAX(n.at) FROM project_request_notes n WHERE n.request_id=?1 AND NOT {}", only_opened("n")),
        [request], |r| r.get(0))?;
    let reply = db.query_row(
        &format!("SELECT MAX(r.at) FROM project_request_replies r WHERE r.request_id=?1 AND NOT {}", opened("r")),
        [request], |r| r.get(0))?;
    Ok((note, reply))
}

/// The message ID of the request follow-up #`m` of `request` opens: one per
/// follow-up (UNIQUE(project_id, message_id)).
fn message_id(request: &str, m: i64) -> String {
    format!("follow-up:{request}:{m}")
}

/// The request follow-up #`m` of R-`n` opened, as `open` found or kept it.
pub(super) struct Opened {
    request: Request,
    /// Whether this call kept it: one refused before it was sent is then forgotten.
    new: bool,
    project: String,
    workspace: String,
    name: String,
    from: i64,
    m: i64,
}

impl Opened {
    pub(super) fn n(&self) -> i64 {
        self.request.n
    }
}

/// Opens, or finds, the request follow-up #`m` of R-`n` opens, for the
/// front desk `actor`. Refused, nothing kept: `actor` is not its Project's
/// front desk, the Project is archived, R-`n` has no follow-up #`m`, or its
/// images or files can no longer be sent.
pub(super) async fn open(ws: &Arc<Workspace>, actor: &str, n: i64, m: i64) -> Result<Opened> {
    let who = actor.to_owned();
    let (project, words) = ws
        .stored(move |store| {
            let db = store.db.read()?;
            let project = routes::desk(&db, &who)?;
            let place = place_of(&db, &project)?;
            let request = db
                .query_row(&format!("SELECT {REQUEST} FROM project_requests WHERE project_id=?1 AND n=?2"), params![project, n], request_row)
                .optional()?
                .with_context(|| format!("request_not_found: {} has no request R-{n}. Nothing was opened", place.name))?;
            let reply = db
                .query_row(&format!("SELECT {REPLY} FROM project_request_replies WHERE request_id=?1 AND n=?2"),
                    params![request.id, m], reply_row)
                .optional()?
                .with_context(|| format!(
                    "invalid_input: splitFollowUp names follow-up #{m}, which R-{n} does not have; name only its own follow-ups, by the \
                     number Core's message gave each. Nothing was opened"
                ))?;
            let words = Words {
                workspace_id: place.workspace, text: reply.text, text_blocks: reply.text_blocks,
                client_message_id: message_id(&request.id, m), images: reply.images, files: reply.files,
            };
            Ok((project, words))
        })
        .await?;
    check(&words)?;
    check_images(ws, &project, &words.images).await?;
    check_files(ws, &project, &words.files).await?;
    let gate = lock(ws, &project).await;
    let _held = gate.lock().await;
    let (who, id) = (actor.to_owned(), project.clone());
    ws.stored(move |store| {
        let mut writer = store.db.write()?;
        let tx = writer.transaction()?;
        // Read again under the lock: the front desk, the request and its follow-up as they are now.
        anyhow::ensure!(routes::desk(&tx, &who)? == id, "not_front_desk: you are not this Project's front desk now. Nothing was opened");
        let place = place_of(&tx, &id)?;
        let from: String = tx.query_row("SELECT id FROM project_requests WHERE project_id=?1 AND n=?2", params![id, n], |r| r.get(0))?;
        let found = tx
            .query_row(&format!("SELECT {REQUEST} FROM project_requests WHERE project_id=?1 AND message_id=?2"),
                params![id, words.client_message_id], request_row)
            .optional()?;
        let opened = |request, new| Opened { request, new, project: id.clone(), workspace: place.workspace.clone(), name: place.name.clone(), from: n, m };
        if let Some(found) = found {
            return Ok(opened(found, false));
        }
        refuse_archived(&place)?;
        let front = front_desk_now(&tx, &id)?;
        refuse_images(&tx, std::slice::from_ref(&front), &words.images)?;
        refuse_files(&tx, std::slice::from_ref(&front), &words.files)?;
        let number: i64 = tx.query_row("SELECT COALESCE(MAX(n),0)+1 FROM project_requests WHERE project_id=?1", [&id], |r| r.get(0))?;
        let request = Request {
            id: uuid::Uuid::new_v4().to_string(), n: number, text: words.text, text_blocks: words.text_blocks, title: None,
            created_at: crate::model::now(), front_agent_id: front, message_id: words.client_message_id, state: "open".into(),
            images: words.images, files: words.files, confirmed_at: None,
        };
        tx.execute(
            "INSERT INTO project_requests(id,project_id,n,text,text_blocks,created_at,front_agent_id,message_id,state,images,files,
               split_from_request,split_from_reply)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            params![request.id, id, request.n, request.text, kept_blocks(&request.text_blocks)?, request.created_at, request.front_agent_id,
                request.message_id, request.state, kept_images(&request.images)?, kept_files(&request.files)?, from, m],
        )?;
        tx.commit()?;
        Ok(opened(request, true))
    })
    .await
}

/// Sends the request `open` opened to its front desk: its head, then the
/// follow-up's words. Sent again it is the same message (`send`). One this
/// call kept and could not send is forgotten (nothing else refers to it), so
/// the call is refused with nothing opened, and may be made again.
pub(super) async fn deliver(ws: &Arc<Workspace>, opened: Opened) -> Result<MessageReceipt> {
    let Opened { request, new, project, workspace, name, from, m } = opened;
    let origin = json!({"kind":ORIGIN,"projectId":project,"requestId":request.id,"request":request.n,"workspaceId":workspace});
    let head = split_head(&workspace, &name, &project, request.n, from, m);
    let sent = send(ws, &project, &request.front_agent_id, &request.message_id, &request.files, false, origin, |turn| {
        message(&request.message_id, &head, &request.text, request.text_blocks.as_deref(), &request.images, turn)
    })
    .await;
    if let Err(error) = &sent {
        if new && error.is::<MessageNotSubmitted>() {
            let (id, agent, client) = (request.id.clone(), request.front_agent_id.clone(), request.message_id.clone());
            ws.stored(move |store| forget(&*store.db.write()?, &id, &agent, &client)).await?;
            return Err(not_submitted(format!("{error:#} R-{from}'s follow-up #{m} was not opened as a request; nothing was kept.")));
        }
    }
    super::announce(ws, &project);
    sent
}

/// A request opened from a follow-up that nothing was sent for: forgotten,
/// unless something refers to it already.
fn forget(db: &Connection, id: &str, agent: &str, client: &str) -> Result<()> {
    db.execute(
        &format!(
            "DELETE FROM project_requests WHERE id=?1 AND split_from_request IS NOT NULL
               AND NOT EXISTS(SELECT 1 FROM project_request_replies WHERE request_id=?1)
               AND NOT EXISTS(SELECT 1 FROM project_routes WHERE request_id=?1)
               AND NOT EXISTS(SELECT 1 FROM agent_receipts WHERE agent_id=?2 AND client_id=?3 AND {MINE})"
        ),
        params![id, agent, client, Option::<i64>::None],
    )?;
    Ok(())
}

/// One end of a follow-up's link (YN-248 ③): the other request by number,
/// the follow-up by its number in the first, and when the second was opened.
pub(super) struct Link {
    pub n: i64,
    pub follow_up: i64,
    pub at: String,
}

impl Link {
    pub(super) fn json(&self) -> Value {
        json!({"n":self.n,"followUp":self.follow_up,"at":self.at})
    }
}

/// The request and follow-up `request` was opened from, if it was.
pub(super) fn from_of(db: &Connection, request: &str) -> Result<Option<Link>> {
    Ok(db
        .query_row(
            "SELECT f.n,q.split_from_reply,q.created_at FROM project_requests q JOIN project_requests f ON f.id=q.split_from_request
             WHERE q.id=?1",
            [request],
            |r| Ok(Link { n: r.get(0)?, follow_up: r.get(1)?, at: r.get(2)? }),
        )
        .optional()?)
}

/// The request follow-up #`m` of `request` was opened as, if it was.
pub(super) fn to_of(db: &Connection, request: &str, m: i64) -> Result<Option<Link>> {
    Ok(db
        .prepare_cached("SELECT n,created_at FROM project_requests WHERE split_from_request=?1 AND split_from_reply=?2")?
        .query_row(params![request, m], |r| Ok(Link { n: r.get(0)?, follow_up: m, at: r.get(1)? }))
        .optional()?)
}
