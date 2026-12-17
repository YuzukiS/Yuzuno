//! Folders on the machine a new Agent will run on (R-102 follow-up #2,
//! YN-284): what Browse… beside New agent's working folder lists, so a
//! folder is chosen by clicking through instead of remembering its path.
//!
//! Who may ask: only the user's page. The route takes no Agent credential
//! (any Authorization header is refused, as the routing keys and the backup
//! retention preview refuse it), is no MCP tool, and is served on Core's own
//! port and the phone entry under their own admission
//! (`local_browser_boundary`, `RemoteEntry::admit`). `id` is `local` or a
//! registered machine's id: no SSH destination comes from the request.
//!
//! Who reads: the account a new Agent runs as there. On the Core host this
//! Core process, which checks a new Agent's folder (workspace.rs) and starts
//! it; on an SSH machine its registered SSH account, through the helper that
//! checks a new Agent's folder there (`remote::canonicalize`), with action
//! `folders` in remote_helper.py keeping the rules below. Nothing is
//! elevated, no other account is taken and no other channel opened.
//!
//! What is read: the folder named, resolved first as the machine resolves it
//! (`~` expanded, links followed, `..` removed); `child`, `after` and
//! `through` are single names, joined there to the resolved folder and, for
//! `child`, resolved again, so a link that leads elsewhere is judged as that
//! account where it leads. Only subfolders are listed (a link counts when it
//! leads to a folder; a dangling one is left out). The whole folder is read
//! and sorted by name case folded, then by the name itself; a page ends at
//! `PAGE` folders or `PAGE_BYTES` of entries, and the next page starts after
//! a name, so a folder added or removed between two pages never repeats or
//! skips one already listed (one added before it shows at the next opening).
//! Names starting with a dot are listed only when asked for and counted
//! either way; names that aren't UTF-8 are counted, never listed. Whether
//! this account may open a folder is judged for the page's folders only.
//!
//! What comes back: folder names with hidden, link and readable, the
//! resolved path with its parent and steps, the home folder and counts. No
//! files, sizes, times, owners or link targets. Nothing is created or changed.
//!
//! Limits: 500 per page as the retention preview's `MAX_ENTRIES` lists a
//! folder (workspace_backup/retention.rs); 192 KiB of entries keeps a page,
//! with its path, home and steps, inside the 256 KiB a machine's answer may
//! be (`ANSWER_LIMIT`); 65 s as the SSH helper's own timeout (remote.rs).
use crate::{remote::RemoteMachine, workspace::Workspace};
use axum::{
    extract::{rejection::JsonRejection, DefaultBodyLimit, Path as UrlPath, State},
    http::StatusCode,
    middleware,
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

/// Folders on one page, at most.
pub const PAGE: usize = 500;
/// A page's entries, as JSON, at most: each counts its name, quoted and
/// escaped, and `ENTRY_EXTRA` for its other fields.
pub const PAGE_BYTES: usize = 192 * 1024;
/// What an entry's fields besides its name take at most:
/// `{"name":,"hidden":true,"link":true,"readable":false}` and a comma.
pub const ENTRY_EXTRA: usize = 64;
/// A machine's whole answer, at most.
pub const ANSWER_LIMIT: usize = 256 * 1024;
const MAX_PATH: usize = 4096;
const MAX_NAME: usize = 1024;
/// The form's candidates after its own folder: the project's default there
/// and the machine's (the home folder comes last by itself).
const MAX_FALLBACKS: usize = 4;
const BODY_LIMIT: usize = 32 * 1024;
const LOCAL_TIMEOUT: Duration = Duration::from_secs(65);

/// What the page asks, in one of these forms (each may add `hidden`):
/// - `{path?, fallbacks: [...]}` or `{}`: open; the first of path, the
///   fallbacks and the home folder that can be listed, with what was passed
///   over and why;
/// - `{path}`: that folder's first page;
/// - `{path, child}`: a folder in it, its first page;
/// - `{path, after}`: the page after that name;
/// - `{path, through}`: from the start at least through that name (going up
///   to the folder just left), within `PAGE_BYTES`.
#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Ask {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallbacks: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub through: Option<String>,
    #[serde(default)]
    pub hidden: bool,
}

impl Ask {
    /// Opening: a candidate list, or nothing named at all.
    fn opening(&self) -> bool {
        self.fallbacks.is_some()
            || (self.child.is_none()
                && self.after.is_none()
                && self.through.is_none()
                && self.path.as_deref().is_none_or(str::is_empty))
    }
}

/// Why a folder wasn't listed, as the page tells it: `code` is one of
/// denied, missing, notFolder, badName, badPath, badRequest, unknownMachine,
/// unreachable, timeout or failed.
#[derive(Debug, Clone, PartialEq)]
pub struct Refusal {
    pub code: &'static str,
    pub message: String,
}

impl Refusal {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Refusal {
            code,
            message: message.into(),
        }
    }
    fn status(&self) -> StatusCode {
        match self.code {
            "denied" => StatusCode::FORBIDDEN,
            "missing" | "unknownMachine" => StatusCode::NOT_FOUND,
            "notFolder" | "badName" | "badPath" | "badRequest" => StatusCode::BAD_REQUEST,
            "unreachable" => StatusCode::BAD_GATEWAY,
            "timeout" => StatusCode::GATEWAY_TIMEOUT,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }
    /// One of the codes a machine's helper answers with; another is `failed`.
    fn code_of(code: &str) -> &'static str {
        [
            "denied",
            "missing",
            "notFolder",
            "badName",
            "badPath",
            "badRequest",
        ]
        .into_iter()
        .find(|known| *known == code)
        .unwrap_or("failed")
    }
}

impl IntoResponse for Refusal {
    fn into_response(self) -> Response {
        (
            self.status(),
            Json(json!({"error": self.message, "code": self.code})),
        )
            .into_response()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Entry {
    pub name: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub hidden: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub link: bool,
    /// false: this account may not open it (read and enter).
    #[serde(default = "yes", skip_serializing_if = "is_true")]
    pub readable: bool,
}
fn yes() -> bool {
    true
}
fn is_true(value: &bool) -> bool {
    *value
}
fn is_zero(value: &usize) -> bool {
    *value == 0
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Skipped {
    pub path: String,
    /// missing, denied or notFolder.
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Crumb {
    pub name: String,
    pub path: String,
}

/// One answer: a page of a folder, as the page shows it.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Answer {
    pub machine_id: String,
    pub path: String,
    pub parent: Option<String>,
    pub home: Option<String>,
    pub crumbs: Vec<Crumb>,
    pub entries: Vec<Entry>,
    /// Folders here: hidden ones only when asked for.
    pub total: usize,
    /// Folders here whose name starts with a dot, listed or not.
    pub hidden_count: usize,
    /// More after this page: the name to ask after; null at the end.
    pub next: Option<String>,
    #[serde(skip_serializing_if = "is_zero")]
    pub unreadable_names: usize,
    pub read_at: String,
    /// For an opening: path, fallback or home, and what was passed over.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped: Option<Vec<Skipped>>,
}

/// What a machine answers (local or its helper), before its steps are added.
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Listed {
    pub path: String,
    #[serde(default)]
    pub home: Option<String>,
    pub entries: Vec<Entry>,
    pub total: usize,
    pub hidden_count: usize,
    pub next: Option<String>,
    #[serde(default)]
    pub unreadable_names: usize,
    #[serde(default)]
    pub started_from: Option<String>,
    #[serde(default)]
    pub skipped: Option<Vec<Skipped>>,
}

fn name_ok(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_NAME
        && name != "."
        && name != ".."
        && !name.contains(['/', '\0'])
}

fn path_ok(path: &str) -> bool {
    path.len() <= MAX_PATH
        && !path.chars().any(char::is_control)
        && (path.starts_with('/') || path == "~" || path.starts_with("~/"))
}

/// The request's own shape, before anything is read.
pub fn check(ask: &Ask) -> Result<(), Refusal> {
    let names = [&ask.child, &ask.after, &ask.through];
    if names.iter().filter(|name| name.is_some()).count() > 1 {
        return Err(Refusal::new(
            "badRequest",
            "Give one of child, after or through",
        ));
    }
    if names
        .iter()
        .any(|name| name.as_deref().is_some_and(|name| !name_ok(name)))
    {
        return Err(Refusal::new(
            "badName",
            "child, after and through are one folder name each, not a path",
        ));
    }
    let named = names.iter().any(|name| name.is_some());
    if named && (ask.fallbacks.is_some() || ask.path.as_deref().is_none_or(str::is_empty)) {
        return Err(Refusal::new(
            "badRequest",
            "child, after and through name a folder in path, without fallbacks",
        ));
    }
    if ask
        .fallbacks
        .as_ref()
        .is_some_and(|all| all.len() > MAX_FALLBACKS)
    {
        return Err(Refusal::new(
            "badRequest",
            format!("At most {MAX_FALLBACKS} fallbacks"),
        ));
    }
    let paths = ask.path.iter().chain(ask.fallbacks.iter().flatten());
    if let Some(bad) = paths
        .filter(|path| !path.is_empty())
        .find(|path| !path_ok(path))
    {
        return Err(Refusal::new(
            "badPath",
            format!("A folder is an absolute path, ~ or ~/…, up to {MAX_PATH} bytes without control characters: {}", shown(bad)),
        ));
    }
    Ok(())
}

/// A path as an error may quote it: whole, but never more than 300 characters.
fn shown(path: &str) -> String {
    let mut chars = path.chars();
    let head: String = chars.by_ref().take(300).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

/// How a page is cut: which folders, and from where.
#[derive(Debug, Clone, Default)]
pub struct Cut<'a> {
    pub hidden: bool,
    pub after: Option<&'a str>,
    pub through: Option<&'a str>,
}

/// A folder found there: its name and whether it is a link to a folder.
#[derive(Debug, Clone, PartialEq)]
pub struct Found {
    pub name: String,
    pub link: bool,
}

/// The order of a folder's names: case folded, then the name itself.
fn key(name: &str) -> (String, &str) {
    (name.to_lowercase(), name)
}

/// What an entry takes on a page.
fn cost(name: &str) -> usize {
    serde_json::to_string(name).map_or(usize::MAX, |quoted| quoted.len()) + ENTRY_EXTRA
}

/// A page of the folders found: the page, the total, the hidden ones' count
/// and the name to ask after for the next one.
pub fn page(mut all: Vec<Found>, cut: &Cut) -> (Vec<Found>, usize, usize, Option<String>) {
    let hidden_count = all
        .iter()
        .filter(|found| found.name.starts_with('.'))
        .count();
    if !cut.hidden {
        all.retain(|found| !found.name.starts_with('.'));
    }
    all.sort_by(|a, b| key(&a.name).cmp(&key(&b.name)));
    let total = all.len();
    let from = cut.after.map_or(0, |after| {
        let after = key(after);
        all.iter()
            .position(|found| key(&found.name) > after)
            .unwrap_or(total)
    });
    let mut until = total.min(from + PAGE);
    if let Some(at) = cut
        .through
        .and_then(|through| all.iter().position(|found| found.name == through))
    {
        if at >= until {
            until = at + 1;
        }
    }
    let mut end = from;
    let mut bytes = 0usize;
    while end < until {
        bytes = bytes.saturating_add(cost(&all[end].name));
        if bytes > PAGE_BYTES && end > from {
            break;
        }
        end += 1;
    }
    let next = (end < total && end > from).then(|| all[end - 1].name.clone());
    let shown: Vec<Found> = all.drain(from..end).collect();
    (shown, total, hidden_count, next)
}

/// A folder's parent and its steps from the top, each with its own path.
pub fn steps(path: &str) -> (Option<String>, Vec<Crumb>) {
    let mut crumbs = vec![Crumb {
        name: "/".into(),
        path: "/".into(),
    }];
    let mut at = String::new();
    for part in path.split('/').filter(|part| !part.is_empty()) {
        at.push('/');
        at.push_str(part);
        crumbs.push(Crumb {
            name: part.into(),
            path: at.clone(),
        });
    }
    let parent = (crumbs.len() > 1).then(|| crumbs[crumbs.len() - 2].path.clone());
    (parent, crumbs)
}

/// The page's answer from what a machine listed.
pub fn answer(machine_id: &str, listed: Listed) -> Answer {
    let (parent, crumbs) = steps(&listed.path);
    Answer {
        machine_id: machine_id.into(),
        path: listed.path,
        parent,
        home: listed.home,
        crumbs,
        entries: listed.entries,
        total: listed.total,
        hidden_count: listed.hidden_count,
        next: listed.next,
        unreadable_names: listed.unreadable_names,
        read_at: chrono::Utc::now().to_rfc3339(),
        started_from: listed.started_from,
        skipped: listed.skipped,
    }
}

// ---- The Core host: read in this process ----

fn io_refusal(error: &io::Error, path: &str) -> Refusal {
    match error.kind() {
        io::ErrorKind::PermissionDenied => {
            Refusal::new("denied", format!("No permission to open {}", shown(path)))
        }
        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory => {
            Refusal::new("missing", format!("{} isn’t there", shown(path)))
        }
        _ => Refusal::new("failed", format!("{}: {error}", shown(path))),
    }
}

fn expand(raw: &str, home: Option<&Path>) -> Result<PathBuf, Refusal> {
    let home = || {
        home.map(Path::to_path_buf)
            .ok_or_else(|| Refusal::new("missing", "This account has no home folder"))
    };
    if raw == "~" {
        home()
    } else if let Some(rest) = raw.strip_prefix("~/") {
        Ok(home()?.join(rest))
    } else {
        Ok(PathBuf::from(raw))
    }
}

/// The folder as this machine resolves it; `said` is how an error names it.
fn resolve(path: &Path, said: &str) -> Result<PathBuf, Refusal> {
    let resolved = fs::canonicalize(path).map_err(|error| io_refusal(&error, said))?;
    let info = fs::metadata(&resolved).map_err(|error| io_refusal(&error, said))?;
    if !info.is_dir() {
        return Err(Refusal::new(
            "notFolder",
            format!("{} isn’t a folder", shown(said)),
        ));
    }
    Ok(resolved)
}

fn utf8(path: &Path) -> Result<String, Refusal> {
    path.to_str().map(str::to_owned).ok_or_else(|| {
        Refusal::new(
            "badPath",
            format!("This folder’s path isn’t UTF-8: {}", path.to_string_lossy()),
        )
    })
}

/// The folders in `dir`, and how many more have names that aren't UTF-8.
fn scan(dir: &Path, said: &str) -> Result<(Vec<Found>, usize), Refusal> {
    let mut found = Vec::new();
    let mut unreadable = 0;
    for entry in fs::read_dir(dir).map_err(|error| io_refusal(&error, said))? {
        let entry = entry.map_err(|error| io_refusal(&error, said))?;
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let link = if kind.is_dir() {
            false
        } else if kind.is_symlink() && fs::metadata(entry.path()).is_ok_and(|info| info.is_dir()) {
            true
        } else {
            continue;
        };
        match entry.file_name().into_string() {
            Ok(name) => found.push(Found { name, link }),
            Err(_) => unreadable += 1,
        }
    }
    Ok((found, unreadable))
}

/// Whether this account may open a folder: read it and enter it.
fn may_open(path: &Path) -> bool {
    rustix::fs::access(
        path,
        rustix::fs::Access::READ_OK | rustix::fs::Access::EXEC_OK,
    )
    .is_ok()
}

/// A page of the folder at `dir`, already resolved.
fn list_at(dir: &Path, said: &str, cut: &Cut, home: Option<&Path>) -> Result<Listed, Refusal> {
    let path = utf8(dir)?;
    let (found, unreadable_names) = scan(dir, said)?;
    let (shown, total, hidden_count, next) = page(found, cut);
    let entries = shown
        .into_iter()
        .map(|found| Entry {
            readable: may_open(&dir.join(&found.name)),
            hidden: found.name.starts_with('.'),
            link: found.link,
            name: found.name,
        })
        .collect();
    Ok(Listed {
        path,
        home: home.and_then(Path::to_str).map(str::to_owned),
        entries,
        total,
        hidden_count,
        next,
        unreadable_names,
        started_from: None,
        skipped: None,
    })
}

/// The Core host's answer, read in this process as the account Core and its
/// Agents run as. `home` is that account's home folder.
pub fn local(ask: &Ask, home: Option<&Path>) -> Result<Listed, Refusal> {
    let cut = Cut {
        hidden: ask.hidden,
        after: ask.after.as_deref(),
        through: ask.through.as_deref(),
    };
    let open = |raw: &str| -> Result<Listed, Refusal> {
        let dir = resolve(&expand(raw, home)?, raw)?;
        list_at(&dir, raw, &cut, home)
    };
    if let (Some(path), Some(child)) = (ask.path.as_deref(), ask.child.as_deref()) {
        let base = resolve(&expand(path, home)?, path)?;
        let target = base.join(child);
        let said = target.to_string_lossy().into_owned();
        let dir = resolve(&target, &said)?;
        return list_at(
            &dir,
            &said,
            &Cut {
                hidden: ask.hidden,
                ..Cut::default()
            },
            home,
        );
    }
    if !ask.opening() {
        return open(ask.path.as_deref().unwrap_or_default());
    }
    // An opening: the first candidate that can be listed, then the home folder.
    let given = ask.path.iter().map(|path| (path, "path"));
    let fallbacks = ask
        .fallbacks
        .iter()
        .flatten()
        .map(|path| (path, "fallback"));
    let mut skipped = Vec::new();
    for (raw, from) in given.chain(fallbacks).filter(|(raw, _)| !raw.is_empty()) {
        match open(raw) {
            Ok(listed) => {
                return Ok(Listed {
                    started_from: Some(from.into()),
                    skipped: Some(skipped),
                    ..listed
                })
            }
            Err(refusal) if ["missing", "denied", "notFolder"].contains(&refusal.code) => skipped
                .push(Skipped {
                    path: raw.clone(),
                    reason: refusal.code.into(),
                }),
            Err(refusal) => return Err(refusal),
        }
    }
    let listed = open("~")?;
    Ok(Listed {
        started_from: Some("home".into()),
        skipped: Some(skipped),
        ..listed
    })
}

// ---- An SSH machine: its helper, as its SSH account ----

/// What a machine's helper is sent: the page's request, checked, and this
/// Core's page limits. Nothing else: the machine is named by its record.
pub fn helper_request(ask: &Ask) -> Value {
    json!({"action": "folders", "ask": ask, "page": PAGE, "pageBytes": PAGE_BYTES, "entryExtra": ENTRY_EXTRA})
}

/// What a machine's helper answered: a page, or why not. Checked before it
/// is passed on: a resolved absolute path, single names, known reasons.
pub fn helper_answer(bytes: &[u8]) -> Result<Listed, Refusal> {
    let unreadable = || Refusal::new("failed", "The machine’s answer couldn’t be read");
    let value: Value = serde_json::from_slice(bytes).map_err(|_| unreadable())?;
    if value.get("ok") == Some(&Value::Bool(false)) {
        let code = value
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or("failed");
        let message = value
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("The machine refused to list this folder");
        return Err(Refusal::new(Refusal::code_of(code), message));
    }
    let Value::Object(mut fields) = value else {
        return Err(unreadable());
    };
    if fields.remove("ok") != Some(Value::Bool(true)) {
        return Err(unreadable());
    }
    let listed: Listed = serde_json::from_value(Value::Object(fields)).map_err(|_| unreadable())?;
    let starts = ["path", "fallback", "home"];
    let reasons = ["missing", "denied", "notFolder"];
    let sound = listed.path.starts_with('/')
        && listed
            .home
            .as_deref()
            .is_none_or(|home| home.starts_with('/'))
        && listed
            .entries
            .iter()
            .all(|entry| name_ok(&entry.name) && entry.hidden == entry.name.starts_with('.'))
        && listed.entries.len() <= listed.total
        && listed.next.as_deref().is_none_or(name_ok)
        && listed
            .started_from
            .as_deref()
            .is_none_or(|from| starts.contains(&from))
        && listed
            .skipped
            .iter()
            .flatten()
            .all(|skip| reasons.contains(&skip.reason.as_str()));
    if !sound {
        return Err(unreadable());
    }
    Ok(listed)
}

/// An SSH machine's answer, through its helper.
async fn remote(machine: &RemoteMachine, ask: &Ask) -> Result<Listed, Refusal> {
    match crate::remote::folders(machine, ask).await {
        Ok(bytes) => helper_answer(&bytes),
        Err(error)
            if error
                .downcast_ref::<tokio::time::error::Elapsed>()
                .is_some() =>
        {
            Err(Refusal::new(
                "timeout",
                format!("{} didn’t answer in time", machine.name),
            ))
        }
        Err(error) => Err(Refusal::new("unreachable", ssh_words(&error))),
    }
}

/// What ssh said when the helper couldn't run there. remote.rs puts its own
/// words before it, in Core's language; the page already says which machine
/// it couldn't reach, in the user's, so only ssh's own words go with it.
fn ssh_words(error: &anyhow::Error) -> String {
    let text = format!("{error:#}");
    let words = text.strip_prefix(HELPER_FAILED).unwrap_or(&text).trim();
    if words.is_empty() {
        "ssh ended without saying why".into()
    } else {
        words.into()
    }
}
/// remote.rs `helper`: how a failed helper run is said.
const HELPER_FAILED: &str = "远程操作失败：";

async fn folders_route(
    State(ws): State<Arc<Workspace>>,
    UrlPath(id): UrlPath<String>,
    ask: Result<Json<Ask>, JsonRejection>,
) -> Result<Json<Answer>, Refusal> {
    let Json(ask) = ask.map_err(|rejection| Refusal::new("badRequest", rejection.body_text()))?;
    check(&ask)?;
    let listed = if id == "local" {
        let home = dirs::home_dir();
        let read = tokio::task::spawn_blocking(move || local(&ask, home.as_deref()));
        match tokio::time::timeout(LOCAL_TIMEOUT, read).await {
            Ok(Ok(listed)) => listed?,
            Ok(Err(error)) => {
                return Err(Refusal::new(
                    "failed",
                    format!("The folder couldn’t be read: {error}"),
                ))
            }
            Err(_) => {
                return Err(Refusal::new(
                    "timeout",
                    "The Core host didn’t read the folder in time",
                ))
            }
        }
    } else {
        let wanted = id.clone();
        let machine = ws
            .stored(move |store| {
                Ok(store
                    .machines()?
                    .into_iter()
                    .find(|machine| machine.id == wanted))
            })
            .await
            .map_err(|error| Refusal::new("failed", format!("{error:#}")))?
            .ok_or_else(|| Refusal::new("unknownMachine", format!("No machine {}", shown(&id))))?;
        remote(&machine, &ask).await?
    };
    Ok(Json(answer(&id, listed)))
}

/// `POST /api/machines/{id}/folders`, for the user's page only.
pub fn router() -> Router<Arc<Workspace>> {
    Router::new()
        .route("/api/machines/{id}/folders", post(folders_route))
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .layer(middleware::from_fn(
            crate::routing_keys::routes::no_agent_credential,
        ))
}

#[cfg(test)]
#[path = "folder_list_tests.rs"]
mod tests;
