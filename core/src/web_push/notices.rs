//! What Core pushes (T-200): the notices of T-188 (web/src/notification-events.ts),
//! from comparing one read of the Agent list, Home's Asks and the requests
//! waiting for the user to accept them (YN-241) with the next,
//! as a page compares them, with their texts as a page shows them without a
//! preview. No conversation text is ever in one.
//!
//! The Asks and checks one publication of a Brief asks in one request are one
//! notice (R-107): each device keeps the kinds it wants of them first
//! (`narrowed`), and the notice says only those.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};

/// The kinds a device chooses (T-188's categories, but the daily backup's).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    NeedsYou,
    /// A report asks the user to check its version (R-107).
    StageCheck,
    /// A request of the user's waits for them to accept it (YN-241).
    RequestAccept,
    Failed,
    Finished,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Kind::NeedsYou => "needsYou",
            Kind::StageCheck => "stageCheck",
            Kind::RequestAccept => "requestAccept",
            Kind::Failed => "failed",
            Kind::Finished => "finished",
        }
    }

    /// T-188's order: requests first, then failures, then finished Turns.
    fn priority(self) -> u8 {
        match self {
            Kind::NeedsYou | Kind::StageCheck | Kind::RequestAccept => 0,
            Kind::Failed => 1,
            Kind::Finished => 2,
        }
    }
}

/// What a notice is read from about one Agent.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct AgentState {
    pub id: String,
    pub name: String,
    pub status: String,
    pub pending: u64,
    pub closed: bool,
    /// The work summary's kind, and the Turn and request it is about.
    pub summary: Option<String>,
    pub turn: Option<String>,
    pub request: Option<String>,
    /// How many calls of the summary's result did not run (YN-267).
    pub unrun: u64,
}

/// An Ask or a check in Home's Needs you (R-107), or one deferred until later.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct AskState {
    pub project: String,
    pub project_name: String,
    pub key: String,
    pub agent_name: String,
    /// When it was asked.
    pub since: String,
    /// check, decide or ask.
    pub mode: String,
    /// The report a check or a decision is on: a check's own key.
    pub about: Option<String>,
    /// The version a check asks the user to check.
    pub version: Option<i64>,
    /// The Brief version that published its round: asked again in a new
    /// round, it is news again. None for one asked before R-107.
    pub round: Option<i64>,
    /// The request it is part of.
    pub request: Option<i64>,
    /// Deferred until later: not in Needs you, and no news when it comes
    /// back in the same round.
    pub later: bool,
}

impl AskState {
    fn kind(&self) -> Kind {
        if self.mode == "check" { Kind::StageCheck } else { Kind::NeedsYou }
    }

    /// What one notice tells of together: the request it is part of; else the
    /// report a check or decision is on; else the Ask itself.
    fn group(&self) -> String {
        match (self.request, &self.about) {
            // A key has no capital letter: never the same as a request's.
            (Some(n), _) => format!("R-{n}"),
            (None, Some(report)) => report.clone(),
            (None, None) => self.key.clone(),
        }
    }
}

/// An executor the user dispatched, in Home's Needs you (T-43 S4a): its
/// result waits for release, its start failed, or its task is blocked.
#[derive(Clone, Debug, PartialEq)]
pub struct ExecutorNeed {
    pub agent: String,
    pub name: String,
    /// delivering, failed or blocked.
    pub state: String,
    /// Since when: in that state again later, it is another need.
    pub since: String,
}

/// A request in Home's Needs you that waits for the user to accept it
/// (YN-241, project_requests::awaiting): one however much it delivered.
#[derive(Clone, Debug, PartialEq)]
pub struct RequestState {
    pub project: String,
    pub project_name: String,
    pub n: i64,
    /// Since when it waits: settled again later, it is another wait.
    pub since: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Read {
    pub agents: Vec<AgentState>,
    pub asks: Vec<AskState>,
    pub executors: Vec<ExecutorNeed>,
    pub requests: Vec<RequestState>,
    /// Home cards that refresh themselves (YN-113 R4): their last run and
    /// how they are paused.
    pub refreshes: Vec<RefreshState>,
}

/// One refresh as a notice reads it (project_brief::refresh::notice_states).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RefreshState {
    pub project: String,
    pub project_name: String,
    pub identity: i64,
    pub key: String,
    pub title: String,
    pub enabled: bool,
    pub version: i64,
    /// The last run: sent, refreshed, failed or skipped; absent before one.
    pub state: Option<String>,
    pub slot: Option<String>,
    pub missed: u32,
    /// Why a failed or skipped run ended.
    pub reason: Option<String>,
    /// A pause's code and why: `paused` and `paused_by_owner` are the user's
    /// or the owner's own choice, and tell of nothing.
    pub paused: Option<String>,
    pub paused_message: Option<String>,
    /// The owner a run was sent to, and its Turn.
    pub owner: Option<String>,
    pub turn: Option<String>,
    /// Its card has a published issue (YN-289 R6): Home's main page shows
    /// the issue, so a run that refreshed it tells of nothing. A failed or
    /// skipped run and a pause still do.
    pub issued: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Notice {
    pub kind: Kind,
    /// The system shows one notification per tag (T-188's tags).
    pub tag: String,
    pub title: String,
    pub body: String,
    /// The Agent a click opens, or the request's block on its project's
    /// page (YN-241); neither opens Home.
    pub agent: Option<String>,
    pub request: Option<(String, i64)>,
    /// The section a click opens on its Project's page (R-107): the first
    /// item of the notice still asked.
    pub section: Option<(String, String)>,
    /// What an Ask notice tells of, item by item (R-107): narrowed to a
    /// device's kinds, it is worded again from those it keeps.
    pub asked: Option<Asked>,
    /// One notification for a burst.
    pub summary: bool,
    /// The kinds it tells of: a device must still want each of them.
    pub covers: Vec<Kind>,
    /// What makes it the same event again (see `Recent`).
    pub event: String,
}

/// The Asks and checks of one request (or report, or Ask) a read found new.
#[derive(Clone, Debug, PartialEq)]
pub struct Asked {
    pub project: String,
    pub project_name: String,
    pub request: Option<i64>,
    pub parts: Vec<Part>,
}

/// One Ask or check of an `Asked`.
#[derive(Clone, Debug, PartialEq)]
pub struct Part {
    pub kind: Kind,
    pub mode: String,
    /// The section: a decision's or an Ask's own, a check's report.
    pub key: String,
    pub version: Option<i64>,
    pub round: Option<i64>,
    /// Asked again in a new round while the user had it.
    pub again: bool,
    pub agent_name: String,
}

/// More at once than this become one notification (T-188's BURST).
pub const BURST: usize = 3;
const PREVIEW_CHARS: usize = 140;
/// Room for the names a notification holds (the desktop app's limits).
const TITLE_CHARS: usize = 120;
const BODY_CHARS: usize = 400;

fn clip(text: &str, chars: usize) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= chars {
        return line;
    }
    line.chars().take(chars - 1).chain(['…']).collect()
}

fn tag(kind: Kind, id: &str) -> String {
    format!("yuzuno:{}:{id}", kind.name())
}

fn agent_notice(before: &AgentState, after: &AgentState, refresh_turns: &HashSet<&str>) -> Option<Notice> {
    if after.closed {
        return None;
    }
    let notice = |kind: Kind, title: String, body: &str, event: String| Notice {
        kind, tag: tag(kind, &after.id), title, body: body.into(), agent: Some(after.id.clone()), request: None, section: None, asked: None,
        summary: false, covers: vec![kind], event,
    };
    if after.pending > before.pending || (after.status == "waiting" && before.status != "waiting") {
        // A request replayed after a reconnect is the same request again.
        let event = format!("needsYou:{}:{}:{}", after.id, after.pending, after.request.as_deref().unwrap_or(""));
        return Some(notice(Kind::NeedsYou, format!("{} needs you", after.name), "Waiting for your response.", event));
    }
    // A Turn's end: from working to anything but working or waiting.
    if before.status != "working" || after.status == "working" || after.status == "waiting" {
        return None;
    }
    // A refresh Turn's own notice (below) says how it went: its generic end
    // would be a second notice of one event (YN-113 design §4).
    if after.turn.as_deref().is_some_and(|turn| refresh_turns.contains(turn)) {
        return None;
    }
    let turn = after.turn.clone().unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    if after.status == "error" || after.summary.as_deref() == Some("error") {
        let event = format!("failed:{}:{turn}", after.id);
        return Some(notice(Kind::Failed, format!("{}: the Turn failed", after.name), "Open the conversation to see why.", event));
    }
    // Stopped by someone, or the Agent went offline: not a result to report.
    if after.status != "idle" || after.summary.as_deref() == Some("interrupted") {
        return None;
    }
    let event = format!("finished:{}:{turn}", after.id);
    // A reply with calls that did not run says so: the reply is not the
    // work those calls were to do (YN-267).
    if after.unrun > 0 {
        let calls = if after.unrun == 1 { "1 action".to_owned() } else { format!("{} actions", after.unrun) };
        return Some(notice(Kind::Finished, format!("{} replied · {calls} not run", after.name),
            "Open the conversation to see what didn't run and why.", event));
    }
    Some(notice(Kind::Finished, format!("{} finished", after.name), "The Turn finished.", event))
}

/// A refresh's notices (YN-113 design §4, R4): one when a run ends as
/// refreshed, failed or skipped, and one when it is paused by something other
/// than the user or its owner. A run still going or waiting tells of nothing;
/// the same run read again tells of nothing either. A pause after failures in
/// a row and the failed run that caused it are one notice. A card with a
/// published issue is not told of as refreshed (YN-289 R6): Home shows it.
fn refresh_notices(before: &[RefreshState], after: &[RefreshState], asking: &HashSet<(&str, &str)>) -> Vec<Notice> {
    let earlier: HashMap<(&str, i64), &RefreshState> =
        before.iter().map(|refresh| ((refresh.project.as_str(), refresh.identity), refresh)).collect();
    let mut found = vec![];
    for refresh in after {
        let was = earlier.get(&(refresh.project.as_str(), refresh.identity));
        let named = if refresh.title.trim().is_empty() { refresh.key.as_str() } else { refresh.title.as_str() };
        let project = if refresh.project_name.trim().is_empty() { "Home" } else { refresh.project_name.as_str() };
        let mut reported = false;
        if let (Some(state), Some(slot)) = (refresh.state.as_deref(), refresh.slot.as_deref()) {
            // A run that refreshed a card now asking for a check or a decision
            // is that Ask's notice (R-107).
            let asks = asking.contains(&(refresh.project.as_str(), refresh.key.as_str()));
            if matches!(state, "refreshed" | "failed" | "skipped") && !(state == "refreshed" && (refresh.issued || asks)) {
                let same = was.is_some_and(|was| was.state.as_deref() == Some(state) && was.slot.as_deref() == Some(slot));
                if !same {
                    let (kind, title, body) = if state == "refreshed" {
                        (Kind::Finished, format!("“{named}” refreshed"),
                            if refresh.missed > 0 { format!("{project} · caught up, {} missed", refresh.missed) } else { project.to_owned() })
                    } else {
                        let why = refresh.reason.as_deref().unwrap_or("The refresh didn’t finish.");
                        (Kind::Failed, format!("“{named}” didn’t refresh"), format!("{project} · {why}"))
                    };
                    found.push(Notice {
                        kind,
                        tag: tag(kind, &format!("refresh:{}:{}", refresh.project, refresh.identity)),
                        title,
                        body,
                        agent: refresh.owner.clone(),
                        request: None,
                        section: None,
                        asked: None,
                        summary: false,
                        covers: vec![kind],
                        event: format!("refresh:{}:{}:{slot}:{state}", refresh.project, refresh.identity),
                    });
                    reported = true;
                }
            }
        }
        // A pause the user or the owner chose asks for nothing; one that came
        // from Core says so, once.
        let intentional = matches!(refresh.paused.as_deref(), Some("paused" | "paused_by_owner" | "restored"));
        let same_pause = was.is_some_and(|was| was.paused == refresh.paused);
        if let Some(code) = refresh.paused.as_deref().filter(|_| !intentional && !same_pause) {
            // The failed run that reached the limit is already the notice.
            if !(code == "failures" && reported) {
                let why = refresh.paused_message.as_deref().unwrap_or("The refresh is paused.");
                found.push(Notice {
                    kind: Kind::Failed,
                    tag: tag(Kind::Failed, &format!("refresh-paused:{}:{}", refresh.project, refresh.identity)),
                    title: format!("“{named}” paused"),
                    body: format!("{project} · {why}"),
                    agent: refresh.owner.clone(),
                    request: None,
                    section: None,
                    asked: None,
                    summary: false,
                    covers: vec![Kind::Failed],
                    event: format!("refresh-paused:{}:{}:{}", refresh.project, refresh.identity, refresh.version),
                });
            }
        }
    }
    found
}

/// The notices between two reads: at most one per Agent, none for an
/// Agent new to the list, one per request (or report, or Ask) with Asks or
/// checks new in Needs you (R-107), one per executor the
/// user dispatched that is new there (T-43 S4a), and one per refresh run that
/// ended (YN-113 R4). Like an Ask, an executor's opens Home, where it is; its
/// words are Core's own, never what the executor wrote. A refresh Turn's end
/// is its refresh's notice, not an Agent's. A request new to wait for the
/// user's acceptance is one notice that opens its block (YN-241).
pub fn notices(before: &Read, after: &Read) -> Vec<Notice> {
    let earlier: HashMap<&str, &AgentState> = before.agents.iter().map(|a| (a.id.as_str(), a)).collect();
    let refresh_turns: HashSet<&str> = after.refreshes.iter().filter_map(|refresh| refresh.turn.as_deref()).collect();
    let mut found: Vec<Notice> = after.agents.iter()
        .filter_map(|agent| earlier.get(agent.id.as_str()).and_then(|was| agent_notice(was, agent, &refresh_turns)))
        .collect();
    let asked = ask_notices(&before.asks, &after.asks);
    let asking: HashSet<(&str, &str)> = after.asks.iter().filter(|ask| !ask.later)
        .filter_map(|ask| Some((ask.project.as_str(), ask.about.as_deref()?))).collect();
    found.extend(refresh_notices(&before.refreshes, &after.refreshes, &asking));
    found.extend(asked);
    let waiting: HashSet<(&str, &str)> = before.executors.iter().map(|e| (e.agent.as_str(), e.state.as_str())).collect();
    for need in after.executors.iter().filter(|e| !waiting.contains(&(e.agent.as_str(), e.state.as_str()))) {
        let (kind, title, body) = match need.state.as_str() {
            "failed" => (Kind::Failed, format!("{}: its start failed", need.name), "Open Home to see why."),
            "blocked" => (Kind::NeedsYou, format!("{} needs you", need.name), "Its task is blocked."),
            _ => (Kind::NeedsYou, format!("{} needs you", need.name), "Its result is in, waiting for your release."),
        };
        found.push(Notice {
            kind,
            tag: tag(kind, &format!("executor:{}", need.agent)),
            title,
            body: body.into(),
            agent: None,
            request: None,
            section: None,
            asked: None,
            summary: false,
            covers: vec![kind],
            event: format!("executor:{}:{}:{}", need.agent, need.state, need.since),
        });
    }
    // A request that came to wait for the user's acceptance (YN-241): once
    // each time it comes, by its Project and number, and once for each new
    // delivery (`since`, R-61) even with no read between in which it was
    // gone; Core's own words, never what it delivered.
    let accepting: HashSet<(&str, i64, &str)> = before.requests.iter().map(|r| (r.project.as_str(), r.n, r.since.as_str())).collect();
    for request in after.requests.iter().filter(|r| !accepting.contains(&(r.project.as_str(), r.n, r.since.as_str()))) {
        let project = if request.project_name.trim().is_empty() { "A project" } else { request.project_name.as_str() };
        found.push(Notice {
            kind: Kind::RequestAccept,
            tag: tag(Kind::RequestAccept, &format!("{}:{}", request.project, request.n)),
            title: format!("{project} · R-{} is ready for you to accept", request.n),
            body: "Its work is delivered: confirm it done, or follow it up.".into(),
            agent: None,
            request: Some((request.project.clone(), request.n)),
            section: None,
            asked: None,
            summary: false,
            covers: vec![Kind::RequestAccept],
            event: format!("request:{}:{}:{}", request.project, request.n, request.since),
        });
    }
    found
}

/// The Asks and checks new in Needs you, one notice per request (or report
/// they are on, or Ask) (R-107). An Ask is new in a round the read before did
/// not have, so one that comes back from Later in the same round is not,
/// and an Ask put again in a new round is, as asked again. Answering one
/// tells of nothing.
fn ask_notices(before: &[AskState], after: &[AskState]) -> Vec<Notice> {
    let known: HashSet<(&str, &str, Option<i64>)> = before.iter().map(|a| (a.project.as_str(), a.key.as_str(), a.round)).collect();
    let had: HashSet<(&str, &str)> = before.iter().map(|a| (a.project.as_str(), a.key.as_str())).collect();
    let mut groups: Vec<((&str, String), Vec<&AskState>)> = Vec::new();
    for ask in after.iter().filter(|a| !a.later && !known.contains(&(a.project.as_str(), a.key.as_str(), a.round))) {
        let group = (ask.project.as_str(), ask.group());
        match groups.iter_mut().find(|(named, _)| *named == group) {
            Some((_, asks)) => asks.push(ask),
            None => groups.push((group, vec![ask])),
        }
    }
    groups.into_iter().filter_map(|((project, group), asks)| {
        let first = asks[0];
        let mut parts: Vec<Part> = asks.iter().map(|ask| Part {
            kind: ask.kind(), mode: ask.mode.clone(), key: ask.key.clone(), version: ask.version, round: ask.round,
            again: had.contains(&(ask.project.as_str(), ask.key.as_str())), agent_name: ask.agent_name.clone(),
        }).collect();
        // What to decide or answer first, then what to check (a click opens the first).
        parts.sort_by_key(|part| part.kind == Kind::StageCheck);
        let event = format!("ask:{project}/{group}:{}", asks.iter()
            .map(|ask| format!("{}@{}", ask.key, ask.round.map_or_else(|| ask.since.clone(), |round| round.to_string())))
            .collect::<Vec<_>>().join(","));
        let asked = Asked { project: project.to_owned(), project_name: first.project_name.clone(), request: first.request, parts };
        worded(asked, tag(Kind::NeedsYou, &format!("ask:{project}/{group}")), event)
    }).collect()
}

fn counted(n: usize, one: &str, many: &str) -> String {
    if n == 1 { format!("1 {one}") } else { format!("{n} {many}") }
}

/// An Ask notice, worded from the items it tells of; none when it keeps none.
/// One Ask alone, of no request, is told of as before R-107.
fn worded(asked: Asked, tag: String, event: String) -> Option<Notice> {
    let first = asked.parts.first()?;
    let mut covers: Vec<Kind> = Vec::new();
    for part in &asked.parts {
        if !covers.contains(&part.kind) {
            covers.push(part.kind);
        }
    }
    let kind = covers[0];
    let section = Some((asked.project.clone(), first.key.clone()));
    let project = if asked.project_name.trim().is_empty() { "A project" } else { asked.project_name.as_str() };
    let (title, body) = if asked.parts.len() == 1 && first.mode == "ask" && asked.request.is_none() && !first.again {
        (format!("{} asks you", first.agent_name), "An Ask is waiting for your answer on Home.".to_owned())
    } else {
        let count = |mode: &str| asked.parts.iter().filter(|part| part.mode == mode).count();
        let checks: Vec<&Part> = asked.parts.iter().filter(|part| part.mode == "check").collect();
        let mut what = Vec::new();
        if count("decide") > 0 {
            what.push(format!("decide {}", counted(count("decide"), "item", "items")));
        }
        if count("ask") > 0 {
            what.push(format!("answer {}", counted(count("ask"), "Ask", "Asks")));
        }
        match checks.as_slice() {
            [] => {}
            [one] => what.push(one.version.map_or_else(|| "check a report".to_owned(), |version| format!("check version {version}"))),
            many => what.push(format!("check {} reports", many.len())),
        }
        let what = what.join(", ");
        let what = if asked.parts.iter().all(|part| part.again) { format!("Updated: {what} again") } else {
            let mut letters = what.chars();
            letters.next().map(|letter| letter.to_uppercase().chain(letters).collect()).unwrap_or_default()
        };
        let lead = asked.request.map_or_else(|| project.to_owned(), |n| format!("R-{n}"));
        let body = if asked.request.is_some() { format!("{project} · asked by {}", first.agent_name) } else { format!("Asked by {}", first.agent_name) };
        (format!("{lead} · {what}"), body)
    };
    Some(Notice { kind, tag, title, body, agent: None, request: None, section, asked: Some(asked), summary: false, covers, event })
}

/// A notice as one device gets it (R-107): an Ask notice keeps only the items
/// of the kinds the device wants, and is none when it keeps none; any other
/// is the device's when it wants its kind.
pub fn narrowed(notice: &Notice, kinds: &[Kind]) -> Option<Notice> {
    let Some(asked) = &notice.asked else { return kinds.contains(&notice.kind).then(|| notice.clone()) };
    let parts = asked.parts.iter().filter(|part| kinds.contains(&part.kind)).cloned().collect();
    worded(Asked { parts, ..asked.clone() }, notice.tag.clone(), notice.event.clone())
}

/// A notice to send again (a push service that did not answer), as a later
/// read finds it: an Ask notice keeps only what that read still asks in the
/// same round, and is none when nothing is.
pub fn still_asked(notice: &Notice, read: &Read) -> Option<Notice> {
    let Some(asked) = &notice.asked else { return Some(notice.clone()) };
    let parts = asked.parts.iter().filter(|part| read.asks.iter().any(|ask| !ask.later && ask.project == asked.project
        && ask.key == part.key && ask.round == part.round)).cloned().collect();
    worded(Asked { parts, ..asked.clone() }, notice.tag.clone(), notice.event.clone())
}

/// One device's notifications of one read: the most urgent first, and a
/// burst as one (T-188's `merged`).
pub fn merged(mut notices: Vec<Notice>) -> Vec<Notice> {
    notices.sort_by_key(|n| n.kind.priority());
    if notices.len() <= BURST {
        return notices;
    }
    let (mut names, mut covers): (Vec<&str>, Vec<Kind>) = (Vec::new(), Vec::new());
    for notice in &notices {
        if !names.contains(&notice.title.as_str()) {
            names.push(&notice.title);
        }
        if !covers.contains(&notice.kind) {
            covers.push(notice.kind);
        }
    }
    vec![Notice {
        kind: notices[0].kind,
        tag: "yuzuno:summary".into(),
        title: format!("{} updates in your Workspace", notices.len()),
        body: clip(&names.join(" · "), PREVIEW_CHARS),
        agent: None,
        request: None,
        section: None,
        asked: None,
        summary: true,
        covers,
        event: String::new(),
    }]
}

/// The message a device's service worker reads: no URL, only what names
/// the place a click opens within its own page.
pub fn payload(notice: &Notice, workspace: &str) -> Value {
    // A check is a needsYou to a service worker from before R-107, which
    // shows only the kinds it knows.
    let kind = match notice.kind {
        _ if notice.summary => "summary",
        Kind::StageCheck => Kind::NeedsYou.name(),
        kind => kind.name(),
    };
    let mut value = json!({
        "v": 1,
        "kind": kind,
        "workspaceId": workspace,
        "open": if notice.agent.is_some() { "agent" } else if notice.request.is_some() { "request" } else { "home" },
        "title": clip(&notice.title, TITLE_CHARS),
        "body": clip(&notice.body, BODY_CHARS),
        "tag": notice.tag,
    });
    if let Some(agent) = &notice.agent {
        value["agentId"] = json!(agent);
    } else if let Some((project, n)) = &notice.request {
        value["projectId"] = json!(project);
        value["n"] = json!(n);
    } else if let Some((project, key)) = &notice.section {
        // Home opens it on its Project's page; a worker before R-107 opens Home.
        value["projectId"] = json!(project);
        value["key"] = json!(key);
    }
    value
}

/// The events pushed lately, so the same one is not pushed twice; bounded.
#[derive(Default)]
pub struct Recent {
    order: VecDeque<String>,
    known: HashSet<String>,
}

impl Recent {
    pub const KEPT: usize = 512;

    /// The notices not pushed before, now remembered.
    pub fn fresh(&mut self, notices: Vec<Notice>) -> Vec<Notice> {
        notices.into_iter().filter(|notice| {
            if !self.known.insert(notice.event.clone()) {
                return false;
            }
            self.order.push_back(notice.event.clone());
            while self.order.len() > Self::KEPT {
                if let Some(old) = self.order.pop_front() {
                    self.known.remove(&old);
                }
            }
            true
        }).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent(id: &str, status: &str) -> AgentState {
        AgentState { id: id.into(), name: format!("Agent {id}"), status: status.into(), turn: Some("t1".into()), ..Default::default() }
    }
    fn read(agents: Vec<AgentState>) -> Read {
        Read { agents, ..Read::default() }
    }
    fn kinds(notices: &[Notice]) -> Vec<(Kind, &str)> {
        notices.iter().map(|n| (n.kind, n.title.as_str())).collect()
    }

    #[test]
    fn turn_ends_and_requests_give_t188_notices() {
        let before = read(vec![agent("a", "working"), agent("b", "working"), agent("c", "idle"), agent("d", "working"), agent("e", "working")]);
        let mut failed = agent("b", "idle");
        failed.summary = Some("error".into());
        let mut waiting = agent("c", "waiting");
        waiting.pending = 1;
        waiting.request = Some("r1".into());
        let mut interrupted = agent("e", "idle");
        interrupted.summary = Some("interrupted".into());
        let after = read(vec![agent("a", "idle"), failed, waiting, agent("d", "offline"), interrupted, agent("new", "idle")]);
        let found = notices(&before, &after);
        assert_eq!(kinds(&found), vec![
            (Kind::Finished, "Agent a finished"),
            (Kind::Failed, "Agent b: the Turn failed"),
            (Kind::NeedsYou, "Agent c needs you"),
        ]);
        assert_eq!(found[0].body, "The Turn finished.");
        assert_eq!(found[0].tag, "yuzuno:finished:a");
        assert_eq!(found[1].body, "Open the conversation to see why.");
        assert_eq!(found[2].body, "Waiting for your response.");
        assert_eq!(found[2].event, "needsYou:c:1:r1");
        // Unchanged, closed or first seen: nothing.
        assert!(notices(&after, &after).is_empty());
        let mut closed = agent("a", "idle");
        closed.closed = true;
        assert!(notices(&read(vec![agent("a", "working")]), &read(vec![closed])).is_empty());
    }

    /// YN-267: a reply whose Turn left calls unrun says how many, as the
    /// same one notice of its end; never that the work was done.
    #[test]
    fn a_reply_with_calls_not_run_says_how_many() {
        let before = read(vec![agent("a", "working"), agent("b", "working")]);
        let mut one = agent("a", "idle");
        (one.summary, one.unrun) = (Some("result".into()), 1);
        let mut two = agent("b", "idle");
        (two.summary, two.unrun) = (Some("result".into()), 2);
        let found = notices(&before, &read(vec![one, two]));
        assert_eq!(kinds(&found), vec![
            (Kind::Finished, "Agent a replied · 1 action not run"),
            (Kind::Finished, "Agent b replied · 2 actions not run"),
        ]);
        assert_eq!(found[0].body, "Open the conversation to see what didn't run and why.");
        assert_eq!((found[0].tag.as_str(), found[0].event.as_str()), ("yuzuno:finished:a", "finished:a:t1"));
    }

    #[test]
    fn a_new_ask_needs_you_and_opens_home() {
        let ask = |key: &str| AskState { project: "p1".into(), key: key.into(), agent_name: "Lead".into(), since: "2026-10-25T00:00:00Z".into(),
            mode: "ask".into(), ..AskState::default() };
        let before = Read { asks: vec![ask("old")], ..Read::default() };
        let after = Read { asks: vec![ask("old"), ask("new")], ..Read::default() };
        let found = notices(&before, &after);
        assert_eq!(kinds(&found), vec![(Kind::NeedsYou, "Lead asks you")]);
        assert_eq!(found[0].tag, "yuzuno:needsYou:ask:p1/new");
        assert_eq!(found[0].agent, None);
        let sent = payload(&found[0], "w1");
        assert_eq!(sent, json!({"v":1,"kind":"needsYou","workspaceId":"w1","open":"home","title":"Lead asks you",
            "body":"An Ask is waiting for your answer on Home.","tag":"yuzuno:needsYou:ask:p1/new","projectId":"p1","key":"new"}));
    }

    fn asked(key: &str, mode: &str, about: Option<&str>, round: i64) -> AskState {
        AskState { project: "p1".into(), project_name: "Atlas".into(), key: key.into(), agent_name: "Lead".into(),
            since: format!("t{round}"), mode: mode.into(), about: about.map(str::to_owned),
            version: (mode == "check").then_some(1), round: Some(round), request: Some(105), later: false }
    }
    fn titled(notices: &[Notice]) -> Vec<(&str, &str, Option<(&str, &str)>)> {
        notices.iter().map(|n| (n.title.as_str(), n.body.as_str(), n.section.as_ref().map(|(p, k)| (p.as_str(), k.as_str())))).collect()
    }

    /// R-107 §2.6: the Asks and checks one publication asks in a request are
    /// one notice, worded from what it asks; a device keeps the kinds it
    /// wants first, and a click opens the first item it kept.
    #[test]
    fn one_publication_in_a_request_is_one_notice_narrowed_to_each_device() {
        let after = Read { asks: vec![
            asked("yn-287/rail", "check", Some("yn-287/rail"), 12),
            asked("yn-287/local", "decide", Some("yn-287/local"), 12),
            asked("yn-287/pick", "decide", Some("yn-287/local"), 12),
        ], ..Read::default() };
        let found = notices(&Read::default(), &after);
        assert_eq!(titled(&found), [("R-105 · Decide 2 items, check version 1", "Atlas · asked by Lead", Some(("p1", "yn-287/local")))]);
        assert_eq!((found[0].kind, found[0].covers.clone()), (Kind::NeedsYou, vec![Kind::NeedsYou, Kind::StageCheck]));
        assert_eq!(found[0].tag, "yuzuno:needsYou:ask:p1/R-105");
        assert_eq!(found[0].event, "ask:p1/R-105:yn-287/rail@12,yn-287/local@12,yn-287/pick@12");
        let one = &found[0];
        let only = |kinds: &[Kind]| narrowed(one, kinds);
        let decide = only(&[Kind::NeedsYou, Kind::Finished]).unwrap();
        assert_eq!(titled(&[decide.clone()]), [("R-105 · Decide 2 items", "Atlas · asked by Lead", Some(("p1", "yn-287/local")))]);
        assert_eq!(decide.covers, vec![Kind::NeedsYou]);
        let check = only(&[Kind::StageCheck]).unwrap();
        assert_eq!(titled(&[check.clone()]), [("R-105 · Check version 1", "Atlas · asked by Lead", Some(("p1", "yn-287/rail")))]);
        assert_eq!((check.kind, check.covers.clone(), check.tag.clone()), (Kind::StageCheck, vec![Kind::StageCheck], one.tag.clone()));
        // A worker from before R-107 knows a check as needsYou; a click opens the report.
        let sent = payload(&check, "w1");
        assert_eq!((sent["kind"].as_str(), sent["open"].as_str(), sent["projectId"].as_str(), sent["key"].as_str()),
            (Some("needsYou"), Some("home"), Some("p1"), Some("yn-287/rail")));
        assert!(only(&[Kind::Finished, Kind::Failed, Kind::RequestAccept]).is_none(), "nothing it wants: no push");
        // The same read again, or one answered: nothing.
        assert!(notices(&after, &after).is_empty());
        let answered = Read { asks: after.asks[1..].to_vec(), ..Read::default() };
        assert!(notices(&after, &answered).is_empty(), "answering one tells of nothing");
        // Several publications, several requests: one each, a burst merged after narrowing.
        let mut other = asked("yn-300/go", "decide", Some("yn-300"), 14);
        other.request = Some(106);
        let two = notices(&Read::default(), &Read { asks: vec![after.asks[0].clone(), other], ..Read::default() });
        assert_eq!(two.iter().map(|n| n.title.as_str()).collect::<Vec<_>>(), ["R-105 · Check version 1", "R-106 · Decide 1 item"]);
    }

    /// R-107 §2.6: an Ask of no request is grouped by the report it is on;
    /// back from Later in the same round it is no news; put again in a new
    /// round it is, as updated.
    #[test]
    fn later_is_quiet_and_a_new_round_is_pushed_again() {
        let mut check = asked("digest", "check", Some("digest"), 20);
        check.request = None;
        let mut decision = asked("digest/go", "decide", Some("digest"), 20);
        decision.request = None;
        let found = notices(&Read::default(), &Read { asks: vec![check.clone(), decision.clone()], ..Read::default() });
        assert_eq!(titled(&found), [("Atlas · Decide 1 item, check version 1", "Asked by Lead", Some(("p1", "digest/go")))]);
        assert_eq!(found[0].tag, "yuzuno:needsYou:ask:p1/digest");
        let deferred = Read { asks: vec![AskState { later: true, ..check.clone() }], ..Read::default() };
        assert!(notices(&Read::default(), &deferred).is_empty(), "deferred: not in Needs you");
        assert!(notices(&deferred, &Read { asks: vec![check.clone()], ..Read::default() }).is_empty(), "back from Later, the same round");
        let again = AskState { round: Some(23), version: Some(2), since: "t23".into(), ..check.clone() };
        let found = notices(&deferred, &Read { asks: vec![again], ..Read::default() });
        assert_eq!(titled(&found), [("Atlas · Updated: check version 2 again", "Asked by Lead", Some(("p1", "digest")))]);
        assert_eq!(found[0].event, "ask:p1/digest:digest@23");
    }

    /// R-107 §2.7: a refreshed card that now asks for a check is told of by
    /// that Ask alone.
    #[test]
    fn a_refreshed_card_that_asks_is_told_of_once() {
        let mut check = asked("digest/news", "check", Some("digest/news"), 30);
        check.request = None;
        let before = Read { refreshes: vec![refresh(Some("sent"), Some("2026-12-28T09:00:00Z"), Some("t1"))], ..Read::default() };
        let after = Read { refreshes: vec![refresh(Some("refreshed"), Some("2026-12-28T09:00:00Z"), Some("t1"))], asks: vec![check], ..Read::default() };
        let found = notices(&before, &after);
        assert_eq!(found.iter().map(|n| n.title.as_str()).collect::<Vec<_>>(), ["Atlas · Check version 1"]);
    }

    /// R-107 §2.6: a send not answered is sent again for what a later read
    /// still asks in the same round, worded from that.
    #[test]
    fn a_retry_keeps_only_what_is_still_asked() {
        let asks = vec![asked("yn-287/local", "decide", Some("yn-287/local"), 12), asked("yn-287/rail", "check", Some("yn-287/rail"), 12)];
        let found = notices(&Read::default(), &Read { asks: asks.clone(), ..Read::default() });
        let still = |asks: Vec<AskState>| still_asked(&found[0], &Read { asks, ..Read::default() });
        assert_eq!(still(asks.clone()).unwrap().title, "R-105 · Decide 1 item, check version 1");
        assert_eq!(still(asks[1..].to_vec()).unwrap().title, "R-105 · Check version 1");
        assert!(still(vec![AskState { round: Some(13), ..asks[1].clone() }]).is_none(), "a new round is its own notice");
        assert!(still(vec![AskState { later: true, ..asks[1].clone() }]).is_none());
        let turn = notices(&read(vec![agent("a", "working")]), &read(vec![agent("a", "idle")]));
        assert_eq!(still_asked(&turn[0], &Read::default()).as_ref(), Some(&turn[0]), "not an Ask: as it was");
    }

    /// T-43 S4a: an executor the user dispatched, new in Home's Needs you,
    /// is one notice that opens Home; the same need again is none, and the
    /// same state from a later time is another.
    #[test]
    fn an_executor_new_in_needs_you_is_one_notice_that_opens_home() {
        let need = |agent: &str, state: &str, since: &str| ExecutorNeed { agent: agent.into(), name: format!("YN-{agent} · Design first"), state: state.into(), since: since.into() };
        let before = Read { executors: vec![need("1", "delivering", "t1")], ..Read::default() };
        let after = Read { executors: vec![need("1", "delivering", "t1"), need("2", "delivering", "t2"), need("3", "failed", "t3"), need("4", "blocked", "t4")], ..Read::default() };
        let found = notices(&before, &after);
        assert_eq!(found.iter().map(|n| (n.kind, n.title.as_str(), n.body.as_str())).collect::<Vec<_>>(), [
            (Kind::NeedsYou, "YN-2 · Design first needs you", "Its result is in, waiting for your release."),
            (Kind::Failed, "YN-3 · Design first: its start failed", "Open Home to see why."),
            (Kind::NeedsYou, "YN-4 · Design first needs you", "Its task is blocked."),
        ]);
        assert!(found.iter().all(|n| n.agent.is_none() && n.covers == vec![n.kind]), "each opens Home");
        assert_eq!(found[0].tag, "yuzuno:needsYou:executor:2");
        assert_eq!(found[0].event, "executor:2:delivering:t2");
        // Its state changed: a need of its own; the one before is gone.
        let later = Read { executors: vec![need("1", "blocked", "t5")], ..Read::default() };
        assert_eq!(notices(&before, &later).len(), 1);
        assert!(notices(&after, &after).is_empty(), "nothing new: nothing");
    }

    /// YN-241: a request that comes to wait for the user's acceptance is one
    /// notice that opens its block, by its Project and number (two Projects'
    /// R-1 are two); read again while it waits, none; settled again after it
    /// left, another event.
    #[test]
    fn a_request_to_accept_is_one_notice_that_opens_its_block() {
        let request = |project: &str, name: &str, n: i64, since: &str| RequestState { project: project.into(), project_name: name.into(), n, since: since.into() };
        let before = Read { requests: vec![request("p1", "Atlas", 1, "t1")], ..Read::default() };
        let after = Read { requests: vec![request("p1", "Atlas", 1, "t1"), request("p2", "", 1, "t2"), request("p1", "Atlas", 2, "t3")], ..Read::default() };
        let found = notices(&before, &after);
        assert_eq!(found.iter().map(|n| (n.kind, n.title.as_str(), n.body.as_str())).collect::<Vec<_>>(), [
            (Kind::RequestAccept, "A project · R-1 is ready for you to accept", "Its work is delivered: confirm it done, or follow it up."),
            (Kind::RequestAccept, "Atlas · R-2 is ready for you to accept", "Its work is delivered: confirm it done, or follow it up."),
        ]);
        assert_eq!((found[0].tag.as_str(), found[0].event.as_str()), ("yuzuno:requestAccept:p2:1", "request:p2:1:t2"));
        assert_eq!(found[0].covers, vec![Kind::RequestAccept]);
        assert_eq!(payload(&found[1], "w1"), json!({"v":1,"kind":"requestAccept","workspaceId":"w1","open":"request",
            "projectId":"p1","n":2,"title":"Atlas · R-2 is ready for you to accept",
            "body":"Its work is delivered: confirm it done, or follow it up.","tag":"yuzuno:requestAccept:p1:2"}));
        assert!(notices(&after, &after).is_empty(), "still waiting: nothing");
        // Followed up and delivered again between two reads: once more, by its new delivery.
        let redelivered = Read { requests: vec![request("p1", "Atlas", 1, "t8")], ..Read::default() };
        let found = notices(&before, &redelivered);
        assert_eq!((found.len(), found[0].tag.as_str()), (1, "yuzuno:requestAccept:p1:1"), "{found:?}");
        // Confirmed, then delivered again: it comes back, a new event.
        let mut recent = Recent::default();
        assert_eq!(recent.fresh(notices(&Read::default(), &before)).len(), 1);
        assert!(recent.fresh(notices(&Read::default(), &before)).is_empty(), "the same wait read again after a gap");
        let again = Read { requests: vec![request("p1", "Atlas", 1, "t9")], ..Read::default() };
        assert_eq!(recent.fresh(notices(&Read::default(), &again)).len(), 1);
        // In a burst it leads with the requests.
        let mut many = after.clone();
        many.requests.push(request("p3", "Beta", 4, "t4"));
        many.requests.push(request("p3", "Beta", 5, "t5"));
        let one = merged(notices(&before, &many));
        assert_eq!((one.len(), one[0].kind, one[0].covers.clone()), (1, Kind::RequestAccept, vec![Kind::RequestAccept]));
        assert_eq!(payload(&one[0], "w1")["open"], "home");
    }

    #[test]
    fn a_burst_is_one_summary_and_the_most_urgent_leads() {
        let before = read((0..5).map(|i| agent(&i.to_string(), "working")).collect());
        let mut after: Vec<AgentState> = (0..5).map(|i| agent(&i.to_string(), "idle")).collect();
        after[4].status = "waiting".into();
        let all = notices(&before, &read(after));
        assert_eq!(merged(all[..3].to_vec()).len(), 3);
        assert_eq!(merged(all[1..4].to_vec())[0].kind, Kind::Finished);
        let one = merged(all);
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].kind, Kind::NeedsYou);
        assert_eq!(one[0].covers, vec![Kind::NeedsYou, Kind::Finished]);
        assert_eq!(one[0].title, "5 updates in your Workspace");
        assert!(one[0].body.starts_with("Agent 4 needs you · Agent 0 finished"));
        let sent = payload(&one[0], "w1");
        assert_eq!((sent["kind"].as_str(), sent["open"].as_str(), sent.get("agentId")), (Some("summary"), Some("home"), None));
    }

    #[test]
    fn the_same_event_is_pushed_once_and_memory_is_bounded() {
        let before = read(vec![agent("a", "working")]);
        let after = read(vec![agent("a", "idle")]);
        let mut recent = Recent::default();
        assert_eq!(recent.fresh(notices(&before, &after)).len(), 1);
        assert!(recent.fresh(notices(&before, &after)).is_empty(), "the same Turn's end again");
        let mut next = agent("a", "idle");
        next.turn = Some("t2".into());
        assert_eq!(recent.fresh(notices(&before, &read(vec![next]))).len(), 1, "another Turn");
        for i in 0..Recent::KEPT {
            let mut other = agent("a", "idle");
            other.turn = Some(format!("x{i}"));
            recent.fresh(notices(&before, &read(vec![other])));
        }
        assert_eq!(recent.order.len(), Recent::KEPT);
        assert_eq!(recent.known.len(), Recent::KEPT);
        assert_eq!(recent.fresh(notices(&before, &after)).len(), 1, "forgotten once out of the window");
    }

    fn refresh(state: Option<&str>, slot: Option<&str>, turn: Option<&str>) -> RefreshState {
        RefreshState {
            project: "p1".into(), project_name: "Digest".into(), identity: 7, key: "digest/news".into(),
            title: "Daily news".into(), enabled: true, version: 1, state: state.map(str::to_owned),
            slot: slot.map(str::to_owned), missed: 0, reason: None, paused: None, paused_message: None,
            owner: Some("a".into()), turn: turn.map(str::to_owned), issued: false,
        }
    }

    /// YN-113 R4: a refresh run's end is one notice of its own, and the
    /// Agent's generic Turn end is not sent beside it; the same run read
    /// again is none; a missed run says how many it made up.
    #[test]
    fn a_refresh_run_ends_as_one_notice_not_the_turns() {
        let before = Read { agents: vec![agent("a", "working")],
            refreshes: vec![refresh(Some("sent"), Some("2026-11-14T00:00:00Z"), Some("t1"))], ..Read::default() };
        let mut after = Read { agents: vec![agent("a", "idle")],
            refreshes: vec![refresh(Some("refreshed"), Some("2026-11-14T00:00:00Z"), Some("t1"))], ..Read::default() };
        let found = notices(&before, &after);
        assert_eq!(found.len(), 1, "{found:#?}");
        assert_eq!((found[0].kind, found[0].title.as_str(), found[0].body.as_str()), (Kind::Finished, "“Daily news” refreshed", "Digest"));
        assert_eq!((found[0].tag.as_str(), found[0].agent.as_deref()), ("yuzuno:finished:refresh:p1:7", Some("a")));
        assert!(notices(&after, &after).is_empty(), "the same run again");

        after.refreshes[0].missed = 2;
        assert_eq!(notices(&before, &after)[0].body, "Digest · caught up, 2 missed");

        after.refreshes[0].state = Some("failed".into());
        after.refreshes[0].reason = Some("The Turn failed: it stopped".into());
        let failed = notices(&before, &after);
        assert_eq!(failed.len(), 1, "{failed:#?}");
        assert_eq!((failed[0].kind, failed[0].title.as_str(), failed[0].body.as_str()),
            (Kind::Failed, "“Daily news” didn’t refresh", "Digest · The Turn failed: it stopped"));

        // Running, or waiting: nothing yet.
        let running = Read { agents: vec![agent("a", "working")],
            refreshes: vec![refresh(Some("sent"), Some("2026-11-14T00:00:00Z"), Some("t1"))], ..Read::default() };
        assert!(notices(&Read::default(), &running).is_empty());
    }

    /// YN-113 R4: a pause Core made is one notice, also when the failed run
    /// that reached the limit was told of before; the user's or the owner's
    /// own pause is none.
    #[test]
    fn a_pause_core_made_is_one_notice_and_a_chosen_pause_is_none() {
        let mut before = refresh(Some("failed"), Some("2026-11-14T00:00:00Z"), Some("t1"));
        before.reason = Some("The Turn failed".into());
        let after = Read { refreshes: vec![RefreshState {
            enabled: false, version: 2, paused: Some("failures".into()),
            paused_message: Some("Paused after 3 failures in a row".into()), ..before.clone() }], ..Read::default() };
        let found = notices(&Read { refreshes: vec![before.clone()], ..Read::default() }, &after);
        assert_eq!(found.len(), 1, "{found:#?}");
        assert_eq!((found[0].kind, found[0].title.as_str(), found[0].body.as_str()),
            (Kind::Failed, "“Daily news” paused", "Digest · Paused after 3 failures in a row"));
        assert_eq!(found[0].event, "refresh-paused:p1:7:2");
        assert!(notices(&after, &after).is_empty(), "the same pause again");

        // The run and the pause found together are one notice: the run's.
        let before_run = RefreshState { state: Some("sent".into()), reason: None, ..before.clone() };
        let together = Read { refreshes: vec![RefreshState {
            state: Some("failed".into()), reason: Some("The Turn failed".into()), enabled: false, version: 2,
            paused: Some("failures".into()), ..before.clone() }], ..Read::default() };
        assert_eq!(notices(&Read { refreshes: vec![before_run], ..Read::default() }, &together).len(), 1);

        // Paused by the user or by its owner: no notice.
        for code in ["paused", "paused_by_owner", "restored"] {
            let chosen = Read { refreshes: vec![RefreshState {
                enabled: false, version: 3, paused: Some(code.into()), ..before.clone() }], ..Read::default() };
            assert!(notices(&Read { refreshes: vec![before.clone()], ..Read::default() }, &chosen).is_empty(), "{code}");
        }
    }

    /// YN-289 R6: a card with a published issue is not told of as
    /// refreshed (Home's main page shows the issue), nor is its Turn's end;
    /// its failed or skipped runs and a pause Core made still are, and a
    /// card without one is told of as before.
    #[test]
    fn a_refreshed_run_of_a_card_with_an_issue_is_no_notice_and_its_failures_and_pauses_still_are() {
        let issued = |state: &str| RefreshState { issued: true, ..refresh(Some(state), Some("2026-12-28T09:00:00Z"), Some("t1")) };
        let before = Read { agents: vec![agent("a", "working")], refreshes: vec![issued("sent")], ..Read::default() };
        let refreshed = Read { agents: vec![agent("a", "idle")], refreshes: vec![issued("refreshed")], ..Read::default() };
        assert!(notices(&before, &refreshed).is_empty(), "neither the run nor its Turn's end: {:#?}", notices(&before, &refreshed));
        for state in ["failed", "skipped"] {
            let mut after = issued(state);
            after.reason = Some("The Turn failed".into());
            let found = notices(&before, &Read { refreshes: vec![after], ..Read::default() });
            assert_eq!(found.iter().map(|n| (n.kind, n.title.as_str())).collect::<Vec<_>>(), [(Kind::Failed, "“Daily news” didn’t refresh")], "{state}");
        }
        let paused = RefreshState { enabled: false, version: 2, paused: Some("owner_left".into()),
            paused_message: Some("Its owner left the Project".into()), ..issued("refreshed") };
        let found = notices(&Read { refreshes: vec![issued("refreshed")], ..Read::default() }, &Read { refreshes: vec![paused], ..Read::default() });
        assert_eq!(found.iter().map(|n| (n.kind, n.title.as_str())).collect::<Vec<_>>(), [(Kind::Failed, "“Daily news” paused")]);
        // Without an issue: refreshed, as before.
        let plain = Read { refreshes: vec![refresh(Some("refreshed"), Some("2026-12-28T09:00:00Z"), Some("t1"))], ..Read::default() };
        let found = notices(&Read { refreshes: vec![refresh(Some("sent"), Some("2026-12-28T09:00:00Z"), Some("t1"))], ..Read::default() }, &plain);
        assert_eq!(found.iter().map(|n| (n.kind, n.title.as_str())).collect::<Vec<_>>(), [(Kind::Finished, "“Daily news” refreshed")]);
    }

    #[test]
    fn long_names_are_clipped() {
        let mut long = agent("a", "idle");
        long.name = "n".repeat(300);
        let found = notices(&read(vec![agent("a", "working")]), &read(vec![long]));
        let title = payload(&found[0], "w")["title"].as_str().unwrap().to_owned();
        assert_eq!(title.chars().count(), TITLE_CHARS);
        assert!(title.ends_with('…'));
    }
}
