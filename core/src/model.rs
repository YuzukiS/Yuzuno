use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use crate::conversation_time;
use crate::remote::{RemoteMachine, RuntimeRef};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAgent {
    /// The machine as it was when the Agent was created, with the data root
    /// its runtime and image copies live in. A copy from before machines had
    /// one reads as the legacy root, where that Agent's runtime still is.
    #[serde(deserialize_with = "agent_machine")]
    pub machine: RemoteMachine,
    pub runtime: Option<RuntimeRef>,
    /// Core asked the machine to launch this Agent's runtime (Codex's
    /// `ensure`, Claude Code's host), recorded and committed before the
    /// request went (T-35 S3b, Lead 2 mail 5898). Until then a failed start
    /// launched nothing there.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub launch_requested: bool,
    /// The start attempt that set `launch_requested` when nothing had, while
    /// no other attempt has asked since (YN-280): only it may take the mark
    /// back, and only on the machine's structured answer to it that it
    /// started nothing (`remote::Ensured::NotStarted`). None for a mark
    /// another attempt also relies on, an older Core's, or once a host
    /// answered.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch_attempt: Option<String>,
    /// Claude Code: the host instance the machine answered that request
    /// with, as `runtime` is Codex's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_instance: Option<String>,
    /// Claude Code: the host its last connection reached keeps a dropped
    /// connection's Turn for the next one (host protocol 2, YN-279).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub host_resumable: bool,
    /// Claude Code: that host holds a Turn or approval of this Agent's for
    /// the next connection, as a connection that dropped without goodbye or
    /// a Core that restarted left it (YN-279). Set only then, and cleared
    /// once a connection reaches the host again or Claude ended there: what
    /// `Workspace::start_remote_recovery` connects by itself for.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub host_holds: bool,
}

impl RemoteAgent {
    /// A new Agent on `machine`, fixed to the data root the machine names now.
    pub fn new(mut machine: RemoteMachine) -> Self {
        machine.data_root = Some(machine.root().to_owned());
        Self { machine, runtime: None, launch_requested: false, launch_attempt: None, host_instance: None, host_resumable: false, host_holds: false }
    }
}

fn agent_machine<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<RemoteMachine, D::Error> {
    let mut machine = RemoteMachine::deserialize(deserializer)?;
    machine.data_root.get_or_insert_with(|| crate::remote::LEGACY_ROOT.to_owned());
    Ok(machine)
}

fn codex() -> String { "codex".into() }

fn disconnected() -> String { "disconnected".into() }

pub fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentSettings {
    /// Per-Agent Codex overrides. None inherits the native configuration.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_compact_token_limit: Option<u64>,
    pub reasoning_effort: Option<String>,
    pub approval_policy: String,
    pub sandbox: String,
    /// Codex permission preset. Missing keeps legacy per-Agent settings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_preset: Option<String>,
    /// Claude Code permission mode the user chose; sessions start and resume
    /// in it. What the live session reports is ClaudeRuntime::permission_mode.
    /// Codex Agents never carry one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
    /// A dsh Agent's permission level (YN-119 §3.6), as its start reads it
    /// from `agent_permission_levels`: shown here, decided there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_level: Option<String>,
}
impl Default for AgentSettings {
    fn default() -> Self {
        Self { context_window: None, auto_compact_token_limit: None, reasoning_effort: None, approval_policy: "on-request".into(), sandbox: "workspace-write".into(), permission_preset: None, permission_mode: None, permission_level: None }
    }
}

pub fn ensure_agent_open(agent: &Agent) -> anyhow::Result<()> {
    anyhow::ensure!(agent.closed_at.is_none(), "Agent 已关闭；请先重新打开，再继续对话");
    Ok(())
}

/// The most an Agent's name takes, in UTF-8 bytes as `str::len` counts them,
/// once its surrounding whitespace is trimmed (web/src/core-limits.ts
/// `agentName` reads this line).
pub const AGENT_NAME_MAX: usize = 100;

/// An Agent's name as Core keeps it: trimmed, 1 to `AGENT_NAME_MAX` bytes and
/// without control characters. Every way of making an Agent and a rename
/// check a name here, so one rule holds for all of them (YN-112). A name
/// saved before this rule is not checked again until it is changed.
pub fn agent_name(raw: &str) -> anyhow::Result<String> {
    let name = raw.trim();
    anyhow::ensure!(!name.is_empty() && name.len() <= AGENT_NAME_MAX && !name.chars().any(char::is_control),
        "请填写名称（最多 100 字节，不含控制字符）");
    Ok(name.to_owned())
}

/// Refuses to start an OpenCode Agent made with OpenCode 1.19.3 (T-32): it is
/// kept to read, and its database is never opened by 2.x, which would
/// migrate it in place (2.2.5 core/src/database/v1-migration.bun.ts). Its
/// conversation stays in Core's record.
pub fn ensure_opencode_current(agent: &Agent) -> anyhow::Result<()> {
    anyhow::ensure!(
        agent.harness != "opencode" || agent.opencode_session_id.is_none()
            || agent.opencode_major.as_deref() == Some(crate::opencode::MAJOR),
        "这个 OpenCode Agent 是用 OpenCode 1.19.3 创建的，只能阅读：Yuzuno 现在使用 OpenCode {}.x，不会用它打开这个 Agent 的数据库。要继续工作，请新建一个 OpenCode Agent。",
        crate::opencode::MAJOR
    );
    Ok(())
}

/// Refuses to start the native session of an Agent the user disconnected
/// (T-184): only their Reconnect does. Every connect-on-demand path checks it.
pub fn ensure_not_disconnected(agent: &Agent) -> anyhow::Result<()> {
    anyhow::ensure!(
        agent.disconnected_at.is_none(),
        "You disconnected this Agent; press Reconnect first. Nothing was sent or started."
    );
    Ok(())
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextUsage {
    pub used_tokens: u64,
    pub window_tokens: u64,
    pub used_percent: f64,
    pub turn_id: String,
    pub updated_at: String,
    pub stale: bool,
}

impl ContextUsage {
    /// Usage as reported at `at`, the time of the native event reporting it.
    pub fn measured(used: u64, window: u64, turn_id: &str, at: DateTime<Utc>) -> Option<Self> {
        (window > 0).then(|| Self {
            used_tokens: used, window_tokens: window,
            used_percent: ((used as f64 / window as f64) * 100.0).clamp(0.0, 100.0),
            turn_id: turn_id.into(), updated_at: at.to_rfc3339(), stale: false,
        })
    }
}

/// The newest answer of an OpenCode Agent's own session that was considered
/// for its context usage, measured or not, or a newer compaction's summary
/// (T-10, R5, R6): the boundary between newer and older answers, which
/// `ContextUsage` (shown) is not. Kept for the native `session` it was seen
/// in only: another one starts with none.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSeen {
    pub session: String,
    /// When the answer or summary completed (ms).
    pub at: i64,
    /// The answer's or summary's message ID.
    pub answer: String,
}

/// Facts the native Claude runtime reported, kept for display. Account
/// labels come from initialization; no credential or key source is stored.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeRuntime {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// What this session's bridge started with, as it reported it: the CLI's
    /// path, how it was found and its version; the Agent SDK's version and
    /// the CLI it ships; and how the two stand. Replaced on every start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provenance: Option<Value>,
    /// Main model as named by system/init, which keys result.modelUsage.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Mode the live session reports. It may differ from the user's choice
    /// in AgentSettings (e.g. accept edits granted for this session only) and
    /// is never used to start or resume a session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    /// Latest native rate_limit_info, verbatim, and when it arrived.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rate_limits: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rate_limits_at: Option<String>,
    /// The reasoning effort Claude reported for a turn, after its own
    /// downgrades: `{level, turnId}`. Not the choice in AgentSettings; a model
    /// that takes no effort reports none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<Value>,
    /// Warnings Claude Code showed for this session (`system/informational`
    /// of level warning, YN-267), `{tag?, text}`, one of each tag and the
    /// newest few (`claude_permissions::add_notice`). Cleared on every start.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notices: Vec<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuestionSource { pub turn_id: String, pub item_id: String }

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClarificationAnswer {
    pub result_id: String,
    pub form_id: String,
    pub answers: Value,
}

/// The longest text one message takes, in UTF-8 bytes (Rust's `str::len`):
/// a message typed in a conversation, and a reply from Home with Core's quote
/// of what it answers (project_brief/home.rs, MAX_REPLY). Longer, nothing is
/// sent (Workspace::send_message_from).
pub const MAX_MESSAGE_TEXT: usize = 100_000;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MessageInput {
    pub client_message_id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_blocks: Option<Vec<crate::message_content::TextBlock>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<String>,
    #[serde(default)]
    pub expected_turn_id: Option<String>,
    #[serde(default)]
    pub question: Option<QuestionSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clarification: Option<ClarificationAnswer>,
}

/// A Codex skill a message invokes, as the Agent's own Codex listed it
/// (`codex_skills`): its name and its path on the Agent's machine, an
/// identifier there, never interpreted here.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SkillRef {
    pub name: String,
    pub path: String,
}

/// What a Codex `/review` asks Codex to review: Codex's own `ReviewTarget`,
/// sent as given once `checked`. A commit's `title` is sent even when null,
/// as Codex's shape has it. Uncommitted changes is an empty struct, not a
/// unit, so that it too refuses fields it does not have.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum ReviewTarget {
    UncommittedChanges {},
    BaseBranch { branch: String },
    Commit { sha: String, title: Option<String> },
    Custom { instructions: String },
}

impl ReviewTarget {
    /// Trimmed, or why Codex would be asked for nothing: a branch or commit
    /// is one name, instructions are a message's length at most.
    pub fn checked(self) -> anyhow::Result<Self> {
        fn name(value: String, what: &str) -> anyhow::Result<String> {
            let value = value.trim();
            anyhow::ensure!(!value.is_empty() && value.len() <= 256 && !value.chars().any(char::is_whitespace),
                "{what} 应为一个名称（不含空白，至多 256 字节）；没有执行 /review");
            Ok(value.to_owned())
        }
        Ok(match self {
            Self::UncommittedChanges {} => Self::UncommittedChanges {},
            Self::BaseBranch { branch } => Self::BaseBranch { branch: name(branch, "基准分支")? },
            Self::Commit { sha, title } => Self::Commit { sha: name(sha, "提交")?,
                title: title.map(|t| t.trim().to_owned()).filter(|t| !t.is_empty()) },
            Self::Custom { instructions } => {
                let instructions = instructions.trim();
                anyhow::ensure!(!instructions.is_empty() && instructions.len() <= 100_000, "审查说明不能为空，也不能超过消息长度；没有执行 /review");
                Self::Custom { instructions: instructions.to_owned() }
            }
        })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageReceipt {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binding: Option<crate::message_content::MessageBinding>,
    pub input: MessageInput,
    /// The Codex skills the message invokes. Beside `input`, not in it:
    /// `MessageInput` refuses unknown fields, so a Core that predates this
    /// still reads a receipt that has them (and leaves them out when it
    /// writes the receipt again).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skills: Vec<SkillRef>,
    /// The files the user attached, as saved (`input_files`), and where this
    /// Agent reads them (`file_paths`, in the same order). Beside `input` for
    /// the same reason as `skills` (D7). Empty: a message without files.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<crate::input_files::FileRef>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub file_paths: Vec<String>,
    /// Where Core took the message from (T-6), set by Core only: `{"kind":
    /// "client"}` from a client's composer, `{"kind":"home","projectId",
    /// "key","version"}` a reply from Home, `{"kind":"resume"}` a Claude
    /// automatic continue; none on receipts written before. Beside `input`
    /// for the same reason as `skills`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<Value>,
    pub status: String,
    pub turn_id: Option<String>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkSummary {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_parts: Option<Vec<Value>>,
    pub text: String,
    pub kind: String,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    /// How many calls of a result's Turn did not run (its `unrun`, YN-267):
    /// the reply is the result, and these calls are not part of it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unrun: Option<u64>,
}

/// What an Agent's running Turn is stopped on (YN-51), for the rail's ring:
/// the foreground call it waits for, as its harness recorded it
/// (`rail::turn_wait`).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TurnWait {
    /// `shell` or `subAgent`.
    pub kind: String,
    /// The call's Item, so a client tells one call from the next.
    pub item_id: String,
    /// The command, or what the sub-agent was given to do, on one line and
    /// shortened; empty when the harness gave neither.
    pub label: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Agent {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub goal: String,
    // Derived only for API responses; never deserialize a stale projection.
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub work_summary: Option<WorkSummary>,
    /// Derived only for API responses, like `work_summary`.
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub turn_wait: Option<TurnWait>,
    /// Projected from `project_agents` for API responses. Older builds rewrite
    /// Agent JSON, so membership never lives in the record itself.
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    /// `lead` or `executor`, projected from `agent_roles` for API responses
    /// (T-33); absent for a standing Agent. Kept out of the record for the
    /// same reason as `project_id`.
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// When a released executor was released (T-34, `agent_roles.archived_at`),
    /// projected for API responses like `kind`; absent for every other Agent.
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub released_at: Option<String>,
    /// Who released it: `agent:<id>` or `user`, as `agent_roles.released_by`.
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub released_by: Option<String>,
    /// An executor's lifecycle (T-36 S3, executor_lifecycle.rs), projected
    /// for API responses like `kind`; absent for every other Agent.
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub executor: Option<Value>,
    pub cwd: String,
    pub model: String,
    #[serde(default)]
    pub settings: AgentSettings,
    pub color: String,
    #[serde(default = "codex")]
    pub harness: String,
    #[serde(default)]
    pub claude_session_id: Option<String>,
    /// The OpenCode session (`ses_…`) in this Agent's own OpenCode database.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opencode_session_id: Option<String>,
    /// The OpenCode version this Agent's database was made with (T-32), as
    /// its first 2.x server reported it; kept with its session when that is
    /// made. None for one not yet started, and for one made with 1.19.3 (a
    /// session but no version), which is kept to read only
    /// (`ensure_opencode_current`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opencode_version: Option<String>,
    /// That version's major as Core parsed it (`opencode::major`), kept with
    /// it: the gate and the web compare this, not the version string (R1
    /// 070d0f95 of #575).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opencode_major: Option<String>,
    /// A dsh Agent's ACP session (YN-119 §3.8), resumed by each later start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dsh_session_id: Option<String>,
    /// The dsh version its newest start found (§5.1).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dsh_version: Option<String>,
    pub thread_id: Option<String>,
    pub status: String,
    #[serde(default)]
    pub closed_at: Option<String>,
    /// When the user disconnected this open Agent (T-184): nothing starts its
    /// native session again (mail, auto-continue, recovery, a send) until
    /// their Reconnect, Close or Reopen clears this. Its stop was confirmed
    /// unless `disconnect_unconfirmed`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disconnected_at: Option<String>,
    /// The user disconnected this Agent, but its stop was not confirmed (an
    /// SSH machine's host didn't say its runtime had exited). It is held as
    /// disconnected all the same until their Reconnect, Close or Reopen.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub disconnect_unconfirmed: bool,
    pub created_at: String,
    pub updated_at: String,
    pub unread_count: u64,
    /// What waits on the user: the native requests (`pending`) and the open
    /// asynchronous questions (`open_questions`) together (T-42).
    pub pending_count: u64,
    /// Codex questions sent `delivery: "async"` that are still open: no answer
    /// to them accepted, not cancelled or expired, and not imported unanswered
    /// (T-42). They wait on the user without holding the Agent: an Agent
    /// with only these is idle, and mail still starts its Turns.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub open_questions: u64,
    /// The last Turn that ended finished or failed (T-42): its journal row, how
    /// it ended and when. An interrupted Turn, or one whose outcome is unknown,
    /// leaves it as it was. Devices compare it with what they have seen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_turn_end: Option<TurnEnd>,
    pub last_message: Option<String>,
    /// Journal position of the last event in this record, for read receipts
    /// and unread counts. Durable; streamed output (no journal row) leaves it.
    pub last_seq: i64,
    pub reviewed_seq: i64,
    /// This record already contains change `rev` (see store::Store::rev):
    /// every change to any Agent, streamed output included, takes the next
    /// value of one counter in this Core process. Unlike `last_seq` it means
    /// nothing across restarts and is never read back from disk.
    #[serde(default, skip_deserializing)]
    pub rev: u64,
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<RemoteAgent>,
    #[serde(default = "disconnected")]
    pub connection_state: String,
}

fn is_zero(n: &u64) -> bool {
    *n == 0
}

/// How and where an Agent's last Turn ended (T-42).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TurnEnd {
    /// The journal row of the change that ended it.
    pub seq: i64,
    /// `finished` or `failed`.
    pub outcome: String,
    pub at: String,
}

impl Agent {
    /// The native requests alone, without the open asynchronous questions:
    /// what holds the Agent waiting (T-42).
    pub fn native_requests(&self) -> u64 {
        self.pending_count.saturating_sub(self.open_questions)
    }
}

/// How a Turn ended, if it ended finished or failed: `finished` for a
/// completed one (T-42). Interrupted and unknown outcomes are neither.
pub fn turn_outcome(turn: &Value) -> Option<&'static str> {
    match turn["status"].as_str() {
        Some("completed") => Some("finished"),
        Some("failed") => Some("failed"),
        _ => None,
    }
}

/// How this change ended a Turn, finished or failed (T-42): one that was in
/// `before` and had not ended there, the newest when there are several. A
/// Turn the change brought in already ended (a snapshot of older ones) is
/// no Turn this change ended.
pub fn turn_ended(before: &[Value], after: &[Value]) -> Option<&'static str> {
    after.iter().rev().find_map(|turn| {
        let outcome = turn_outcome(turn)?;
        let id = turn["id"].as_str()?;
        let was = before.iter().find(|t| t["id"].as_str() == Some(id))?;
        (!matches!(was["status"].as_str(), Some("completed" | "failed" | "interrupted"))).then_some(outcome)
    })
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingRequest {
    pub id: String,
    pub agent_id: String,
    pub method: String,
    pub params: Value,
    pub created_at: String,
    #[serde(default)]
    pub stale: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Artifact {
    pub path: String,
    pub name: String,
    pub kind: String,
    pub source_item_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryWindow {
    pub next_cursor: Option<String>,
    pub has_more: bool,
    pub loaded_count: usize,
}

/// One side of an explicit official Codex fork between two Workspace Agents.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ForkLink {
    pub agent_id: String,
    pub thread_id: String,
    /// Last source Turn the fork includes.
    pub through_turn_id: String,
    pub turn_count: usize,
    pub at: String,
}

/// Local Codex ownership facts. Another client's writer can refuse a resume;
/// Yuzuno then only offers an explicit fork and never takes the session over.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexHandoff {
    /// When Codex last refused to resume because another client writes it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub writer_conflict_at: Option<String>,
    /// The Agent that continues this session from a fork.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_to: Option<ForkLink>,
    /// The Agent and session this fork was created from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_from: Option<ForkLink>,
    /// Turns Core holds as unfinished that the native history, read to its
    /// end, doesn't have (T-198): Codex never saved them, a power cut for
    /// one, so their result is unknown and no reconnect can confirm them.
    /// Only the user ends them (`Workspace::end_missing_native_turns`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub missing_turns: Option<MissingTurns>,
}

/// One check's finding of `CodexHandoff::missing_turns`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MissingTurns {
    /// Sorted, as compared with what the user confirms.
    pub turn_ids: Vec<String>,
    pub thread_id: String,
    /// The connection whose check found them.
    pub generation: u64,
    /// What Codex said the thread was doing then: `idle`, `active`, ...
    pub native_status: String,
    pub checked_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AgentDetail {
    pub agent: Agent,
    pub turns: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history: Option<HistoryWindow>,
    pub pending: Vec<PendingRequest>,
    pub artifacts: Vec<Artifact>,
    #[serde(default, rename = "contextUsage")]
    pub context_usage: Option<ContextUsage>,
    #[serde(default, rename = "messageReceipts")]
    pub message_receipts: Vec<MessageReceipt>,
    #[serde(default, rename = "claudeRuntime", skip_serializing_if = "Option::is_none")]
    pub claude_runtime: Option<ClaudeRuntime>,
    #[serde(default, rename = "codexHandoff", skip_serializing_if = "Option::is_none")]
    pub codex_handoff: Option<CodexHandoff>,
    #[serde(default, rename = "opencodeUsageSeen", skip_serializing_if = "Option::is_none")]
    pub opencode_usage_seen: Option<UsageSeen>,
}

impl AgentDetail {
    pub fn turn_mut(&mut self, id: &str) -> &mut Value {
        self.turn_at(id, Utc::now())
    }

    /// The Turn with this ID. One seen first here is recorded as in progress,
    /// started locally at `at`.
    pub fn turn_at(&mut self, id: &str, at: DateTime<Utc>) -> &mut Value {
        let index = self
            .turns
            .iter()
            .position(|t| t["id"] == id)
            .unwrap_or_else(|| {
                self.turns
                    .push(json!({"id":id,"status":"inProgress","items":[],
                        "_yuzunoStartedAt":at.timestamp_millis()}));
                self.turns.len() - 1
            });
        &mut self.turns[index]
    }

    pub fn apply(&mut self, method: &str, p: &Value) {
        self.apply_at(method, p, Utc::now());
    }

    /// The native events `apply_at` changes a record for. Every other kind
    /// only refreshes `updatedAt` and re-derives status, which a normalized
    /// record already has; store::route never applies those. Keep this list
    /// in step with the arms of `apply_at` below.
    pub fn acts_on(method: &str) -> bool {
        matches!(method, "thread/tokenUsage/updated" | "thread/compacted" | "turn/started" | "turn/completed"
            | "item/started" | "item/completed" | "turn/plan/updated"
            | "item/reasoning/summaryPartAdded" | "item/reasoning/summaryTextDelta"
            | "item/agentMessage/delta" | "item/plan/delta" | "item/commandExecution/outputDelta"
            | "serverRequest/resolved" | "error" | "thread/status/changed")
    }

    /// Applies a native event as of `at`, the time it was journaled. Nothing
    /// here reads the clock, so replaying the journal (see store::restore)
    /// rebuilds exactly the record the live event produced.
    pub fn apply_at(&mut self, method: &str, p: &Value, at: DateTime<Utc>) {
        let turn_id = p["turnId"].as_str().or_else(|| p["turn"]["id"].as_str());
        match method {
            "thread/tokenUsage/updated" => {
                // last is the most recent model request; total is cumulative
                // consumption and must never be used as context occupancy.
                self.context_usage = p["tokenUsage"]["last"]["totalTokens"].as_u64()
                    .zip(p["tokenUsage"]["modelContextWindow"].as_u64())
                    .and_then(|(used, window)| ContextUsage::measured(used, window, turn_id.unwrap_or_default(), at));
            }
            "thread/compacted" => {
                if let Some(usage) = &mut self.context_usage { usage.stale = true; }
                for turn in &mut self.turns {
                    if turn_id.is_none_or(|id| turn["id"] == id) {
                        turn.as_object_mut().unwrap().remove("_yuzunoCompactionId");
                        turn.as_object_mut().unwrap().remove("_yuzunoCompactionStartedAt");
                    }
                }
            }
            "turn/started" | "turn/completed" => {
                if let Some(id) = turn_id {
                    let incoming = &p["turn"];
                    let existing = self.turn_at(id, at);
                    // The RPC response can be scheduled after completion events.
                    // A terminal turn must never become inProgress again.
                    if method == "turn/started" && !starts(existing) {
                        return;
                    }
                    // Native completion payloads can contain only the final
                    // message. Merge by ID so earlier input and tool evidence
                    // survive partial snapshots, while final item bodies win.
                    if let Some(items) = incoming["items"].as_array() {
                        let saved = existing["items"].as_array_mut().unwrap();
                        for item in items {
                            if let Some(old) = saved.iter_mut().find(|i| i["id"] == item["id"]) {
                                conversation_time::replace_item(old, item);
                            } else {
                                saved.push(item.clone());
                            }
                        }
                    }
                    existing["status"] = incoming["status"].clone();
                    existing["error"] = incoming["error"].clone();
                    // Native timestamps are seconds. Retain them through partial
                    // lifecycle payloads; the local fallback is recorded only once.
                    conversation_time::merge_native_turn_times(existing, incoming);
                    if method == "turn/completed" {
                        existing.as_object_mut().unwrap().remove("_yuzunoCompactionId");
                        existing.as_object_mut().unwrap().remove("_yuzunoCompactionStartedAt");
                        conversation_time::mark_turn_completed(existing, at.timestamp_millis());
                    }
                    self.agent.status = if method == "turn/started" {
                        "working"
                    } else if incoming["status"] == "failed" {
                        "error"
                    } else {
                        "idle"
                    }
                    .into();
                    if method == "turn/completed" {
                        // Async questions may outlive their originating Turn.
                        // Only the harness's resolved event dismisses them.
                        self.pending.retain(|r| {
                            r.params["turnId"].as_str() != Some(id)
                                || (r.method == "item/tool/requestUserInput"
                                    && r.params["isBlocking"] == false)
                        });
                        self.agent.error = incoming["error"]["message"].as_str().map(str::to_owned);
                    } else {
                        self.agent.error = None;
                    }
                }
            }
            "item/started" | "item/completed" => {
                if let Some(tid) = turn_id {
                    let mut item = p["item"].clone();
                    if item["type"] == "contextCompaction" {
                        if let Some(usage) = &mut self.context_usage { usage.stale = true; }
                        // Native compaction Items have no status. Preserve the
                        // event phase separately without changing their body.
                        let turn = self.turn_at(tid, at);
                        if method == "item/started" && turn["status"] == "inProgress" {
                            if turn["_yuzunoCompactionId"] != item["id"] {
                                turn["_yuzunoCompactionStartedAt"] = at.timestamp_millis().into();
                            }
                            turn["_yuzunoCompactionId"] = item["id"].clone();
                        } else if turn["_yuzunoCompactionId"] == item["id"] {
                            turn.as_object_mut().unwrap().remove("_yuzunoCompactionId");
                            turn.as_object_mut().unwrap().remove("_yuzunoCompactionStartedAt");
                        }
                    }
                    if method == "item/completed" && item["type"] == "agentMessage" {
                        item["_yuzunoCompletedText"] = item["text"].clone();
                    }
                    let items = self.turn_at(tid, at)["items"].as_array_mut().unwrap();
                    let index = match items.iter().position(|x| x["id"] == item["id"]) {
                        Some(index) => {
                            conversation_time::replace_item(&mut items[index], &item);
                            index
                        }
                        None => {
                            items.push(item.clone());
                            items.len() - 1
                        }
                    };
                    // Prefer the Harness's own item time; otherwise the time
                    // this event was journaled, so a journal replay agrees.
                    let native = p[if method == "item/started" { "startedAtMs" } else { "completedAtMs" }]
                        .as_i64().filter(|t| *t > 0);
                    conversation_time::stamp_message(
                        &mut items[index],
                        native.or(Some(at.timestamp_millis())),
                        if native.is_some() { "codex" } else { "core" },
                    );
                    if item["type"] == "agentMessage" {
                        self.agent.last_message = item["text"].as_str().map(str::to_owned);
                    }
                    if item["type"] == "fileChange" {
                        for change in item["changes"].as_array().into_iter().flatten() {
                            if let Some(path) = change["path"].as_str() {
                                self.add_artifact(path, item["id"].as_str());
                            }
                        }
                    }
                }
            }
            "turn/plan/updated" => {
                if let Some(tid) = turn_id {
                    self.turn_at(tid, at)["_yuzunoPlan"] = p["plan"].clone();
                }
            }
            "item/reasoning/summaryPartAdded" | "item/reasoning/summaryTextDelta" => {
                if let (Some(tid), Some(item_id), Some(index)) = (
                    turn_id,
                    p["itemId"].as_str(),
                    p["summaryIndex"].as_u64().and_then(|n| usize::try_from(n).ok()),
                ) {
                    let items = self.turn_at(tid, at)["items"].as_array_mut().unwrap();
                    let idx = items.iter().position(|i| i["id"] == item_id).unwrap_or_else(|| {
                        items.push(json!({"id":item_id,"type":"reasoning","summary":[],"content":[]}));
                        items.len() - 1
                    });
                    let item = &mut items[idx];
                    if item["type"] == "reasoning" {
                        if !item["summary"].is_array() { item["summary"] = json!([]); }
                        let summary = item["summary"].as_array_mut().unwrap();
                        // A reconnect may start with a later section. Repeated
                        // part boundaries must not erase text already received.
                        while summary.len() <= index { summary.push(json!("")); }
                        // Appended in place, as a streamed text delta is
                        // below (T-140). A section that is not a string
                        // becomes the delta, as it did.
                        if method == "item/reasoning/summaryTextDelta" {
                            let delta = p["delta"].as_str().unwrap_or_default();
                            match &mut summary[index] {
                                Value::String(text) => text.push_str(delta),
                                other => *other = delta.into(),
                            }
                        }
                    }
                }
            }
            "item/agentMessage/delta" | "item/plan/delta" | "item/commandExecution/outputDelta" => {
                if let Some(tid) = turn_id {
                    let key = if method.contains("commandExecution") {
                        "aggregatedOutput"
                    } else {
                        "text"
                    };
                    let typ = if method.contains("commandExecution") {
                        "commandExecution"
                    } else if method.contains("plan") {
                        "plan"
                    } else {
                        "agentMessage"
                    };
                    let items = self.turn_at(tid, at)["items"].as_array_mut().unwrap();
                    let idx = items
                        .iter()
                        .position(|i| i["id"] == p["itemId"])
                        .unwrap_or_else(|| {
                            items.push(json!({"id":p["itemId"],"type":typ,key:""}));
                            items.len() - 1
                        });
                    // Appended in place: a copy of the text so far for each
                    // delta cost a long streamed message its whole length on
                    // every delta (T-140). A field that is not a string
                    // becomes the delta, as it did.
                    // The store moves a long field's start to its rows
                    // (`store::STREAM_HOLD`); nothing is dropped here.
                    let delta = p["delta"].as_str().unwrap_or_default();
                    match &mut items[idx][key] {
                        Value::String(text) => text.push_str(delta),
                        other => *other = delta.into(),
                    }
                }
            }
            "serverRequest/resolved" => resolve_request(&mut self.pending, p),
            "error" => {
                self.agent.error = p["error"]["message"]
                    .as_str()
                    .or_else(|| p["message"].as_str())
                    .map(str::to_owned);
                if !p["willRetry"].as_bool().unwrap_or(false) {
                    self.agent.status = "error".into();
                }
            }
            "thread/status/changed" => thread_status_changed(&mut self.agent, p),
            _ => {}
        }
        self.agent.pending_count = self.pending.len() as u64 + self.agent.open_questions;
        let turns = &self.turns;
        settle_status(&mut self.agent, &self.pending, || turns.iter().any(|t| t["status"] == "inProgress"));
        self.agent.updated_at = at.to_rfc3339();
        self.confirm_message_receipts();
    }

    pub fn confirm_message_receipts(&mut self) {
        crate::message_content::bind(&mut self.turns, &mut self.message_receipts);
        accept_receipts(self.turns.iter(), &mut self.message_receipts);
    }

    /// The last agent message and the changed files, read from the Items in
    /// place: copying every Item to read them cost a long history its whole
    /// size on each snapshot (T-120). The files are added in Item order.
    pub fn refresh_snapshot_evidence(&mut self) {
        let mut last_message = None;
        let mut changed: Vec<(String, Option<String>)> = Vec::new();
        for item in self.turns.iter().flat_map(|t| t["items"].as_array().into_iter().flatten()) {
            if item["type"] == "agentMessage" {
                last_message = Some(item);
            }
            if item["type"] == "fileChange" {
                for change in item["changes"].as_array().into_iter().flatten() {
                    if let Some(path) = change["path"].as_str() {
                        changed.push((path.to_owned(), item["id"].as_str().map(str::to_owned)));
                    }
                }
            }
        }
        if let Some(item) = last_message {
            self.agent.last_message = item["text"].as_str().map(str::to_owned);
        }
        for (path, item) in changed {
            self.add_artifact(&path, item.as_deref());
        }
    }

    pub(crate) fn add_artifact(&mut self, path: &str, item: Option<&str>) {
        if self.artifacts.iter().any(|a| a.path == path) {
            return;
        }
        let name = std::path::Path::new(path)
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .to_string();
        let extension = std::path::Path::new(path)
            .extension()
            .unwrap_or_default()
            .to_string_lossy()
            .to_lowercase();
        let kind = if ["png", "jpg", "jpeg", "webp", "gif"].contains(&extension.as_str()) {
            "image"
        } else {
            "text"
        };
        self.artifacts.push(Artifact {
            path: path.into(),
            name,
            kind: kind.into(),
            source_item_id: item.map(str::to_owned),
        });
    }
}

/// `serverRequest/resolved`: the request it names is no longer pending.
/// Resolution names its request and, since 0.162, the thread it was asked
/// on: a sub-agent's resolution never clears another thread's request.
pub(crate) fn resolve_request(pending: &mut Vec<PendingRequest>, p: &Value) {
    let wire_id = &p["requestId"];
    pending.retain(|r| r.params.get("_rpcId") != Some(wire_id)
        || (p.get("_runtimeGeneration").is_some()
            && r.params.get("_runtimeGeneration") != p.get("_runtimeGeneration"))
        || (p["threadId"].is_string()
            && r.params["threadId"].is_string()
            && r.params["threadId"] != p["threadId"]));
}

/// `thread/status/changed`: of its statuses only a system error changes the
/// Agent.
pub(crate) fn thread_status_changed(agent: &mut Agent, p: &Value) {
    if p["status"]["type"] == "systemError" {
        agent.status = "error".into();
    }
}

/// Whether `turn/started` changes this Turn: one already ended never becomes
/// inProgress again (see `AgentDetail::apply_at`).
pub(crate) fn starts(turn: &Value) -> bool {
    !turn["status"].as_str().is_some_and(|s| ["completed", "failed", "interrupted"].contains(&s))
}

/// `confirm_message_receipts`' acceptance: each receipt not yet accepted or
/// rejected is accepted by the first of `turns`, in order, with a user
/// message carrying its client ID.
pub(crate) fn accept_receipts<'a>(turns: impl Iterator<Item = &'a Value> + Clone, receipts: &mut [MessageReceipt]) {
    for receipt in receipts {
        if receipt.status == "accepted" || receipt.status == "rejected" { continue; }
        for turn in turns.clone() {
            if turn["items"].as_array().is_some_and(|items| items.iter().any(|item|
                // Native item IDs are generated independently. clientId
                // echoes turn/start or turn/steer's clientUserMessageId.
                item["type"] == "userMessage" && item["clientId"].as_str() == Some(&receipt.input.client_message_id))) {
                receipt.status = "accepted".into();
                receipt.turn_id = turn["id"].as_str().map(str::to_owned);
                receipt.error = None;
                break;
            }
        }
    }
}

/// The status every applied event leaves: waiting while a request blocks,
/// unless offline or uncertain; out of waiting, working while a Turn is in
/// progress (`running`, asked only then), else idle.
pub(crate) fn settle_status(agent: &mut Agent, pending: &[PendingRequest], running: impl FnOnce() -> bool) {
    if pending.iter().any(|r| {
        !r.stale
            && (r.method != "item/tool/requestUserInput" || r.params["isBlocking"] != false)
    }) && !["offline", "uncertain"].contains(&agent.status.as_str())
    {
        agent.status = "waiting".into();
    } else if agent.status == "waiting" {
        agent.status = if running() { "working" } else { "idle" }.into();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `refresh_snapshot_evidence` as it was before T-120: a copy of every
    /// Item, then the same reads.
    fn copied_evidence(d: &mut AgentDetail) {
        let items: Vec<Value> = d.turns.iter().flat_map(|t|
            t["items"].as_array().into_iter().flatten().cloned()).collect();
        for item in items {
            if item["type"] == "agentMessage" {
                d.agent.last_message = item["text"].as_str().map(str::to_owned);
            }
            if item["type"] == "fileChange" {
                for change in item["changes"].as_array().into_iter().flatten() {
                    if let Some(path) = change["path"].as_str() {
                        d.add_artifact(path, item["id"].as_str());
                    }
                }
            }
        }
    }

    fn detail(turns: Value, last_message: Option<&str>, artifacts: Value) -> AgentDetail {
        serde_json::from_value(json!({"agent":{"id":"a","name":"A","cwd":"/tmp","model":"m","color":"sage","status":"idle",
            "createdAt":"","updatedAt":"","unreadCount":0,"pendingCount":0,"lastSeq":0,"reviewedSeq":0,
            "lastMessage":last_message},"turns":turns,"pending":[],"artifacts":artifacts})).unwrap()
    }

    /// Reading the Items in place leaves what copying them left: the last
    /// agent message (or none, when the last one has no text), and each
    /// changed path once, in Item order, with its first Item and its kind.
    #[test]
    fn snapshot_evidence_read_in_place_matches_the_copied_reading() {
        let change = |id: &str, paths: &[&str]| json!({"id":id,"type":"fileChange",
            "changes":paths.iter().map(|p| json!({"path":p,"kind":"update"})).collect::<Vec<_>>()});
        let message = |id: &str, text: Value| json!({"id":id,"type":"agentMessage","text":text});
        let existing = json!([{"path":"/w/kept.rs","name":"kept.rs","kind":"text","sourceItemId":"old"}]);
        let cases = [
            ("empty", json!([]), None, json!([])),
            ("no items", json!([{"id":"t1","status":"completed"},{"id":"t2","status":"completed","items":null}]), Some("before"), json!([])),
            ("messages and files", json!([
                {"id":"t1","status":"completed","items":[message("m1", json!("first")), change("f1", &["/w/a.rs", "/w/pic.PNG"])]},
                {"id":"t2","status":"completed","items":[{"id":"u","type":"userMessage"}, change("f2", &["/w/a.rs", "/w/b.txt"]),
                    {"id":"f3","type":"fileChange","changes":[{"kind":"add"}, {"path":"/w/c.jpeg"}]}, message("m2", json!("last"))]},
            ]), Some("before"), existing.clone()),
            ("last message without text", json!([
                {"id":"t1","status":"completed","items":[message("m1", json!("said")), message("m2", Value::Null)]},
            ]), Some("before"), json!([])),
            ("files without IDs", json!([
                {"id":"t1","status":"inProgress","items":[{"type":"fileChange","changes":[{"path":"/w/kept.rs"}, {"path":"/w/new.webp"}]}]},
            ]), None, existing),
        ];
        for (case, turns, last, artifacts) in cases {
            let mut copied = detail(turns.clone(), last, artifacts.clone());
            copied_evidence(&mut copied);
            let mut in_place = detail(turns, last, artifacts);
            in_place.refresh_snapshot_evidence();
            assert_eq!(serde_json::to_value(&in_place).unwrap(), serde_json::to_value(&copied).unwrap(), "{case}");
        }
    }
    /// A streamed text delta's append as it was before T-140: a copy of the
    /// text so far, the delta pushed onto it, the copy set back.
    fn copied_append(d: &mut AgentDetail, method: &str, p: &Value, at: DateTime<Utc>) {
        let tid = p["turnId"].as_str().unwrap();
        let key = if method.contains("commandExecution") { "aggregatedOutput" } else { "text" };
        let typ = if method.contains("commandExecution") {
            "commandExecution"
        } else if method.contains("plan") {
            "plan"
        } else {
            "agentMessage"
        };
        let items = d.turn_at(tid, at)["items"].as_array_mut().unwrap();
        let idx = items.iter().position(|i| i["id"] == p["itemId"]).unwrap_or_else(|| {
            items.push(json!({"id":p["itemId"],"type":typ,key:""}));
            items.len() - 1
        });
        let mut value = items[idx][key].as_str().unwrap_or_default().to_owned();
        value.push_str(p["delta"].as_str().unwrap_or_default());
        items[idx][key] = value.into();
    }

    /// Appended in place, each delta leaves the Turns as the copying append
    /// did, for each method: an Item there or not, its field missing, a
    /// string, null, a number, an array or an object; a delta of text, empty,
    /// multi-byte, missing or not a string; a Turn not there yet.
    #[test]
    fn a_delta_appended_in_place_leaves_what_the_copying_append_left() {
        let at = Utc::now();
        let fields = [None, Some(json!("")), Some(json!("héllo 🌏 ")), Some(Value::Null), Some(json!(5)),
            Some(json!(["a"])), Some(json!({"x":1}))];
        let deltas = [Some(json!("x")), Some(json!("")), Some(json!("日本語 ✓")), None, Some(json!(7))];
        let mut checked = 0;
        for method in ["item/agentMessage/delta", "item/plan/delta", "item/commandExecution/outputDelta"] {
            let key = if method.contains("commandExecution") { "aggregatedOutput" } else { "text" };
            for field in &fields {
                for delta in &deltas {
                    for (turn, item) in [("t", true), ("t", false), ("new", false)] {
                        let mut before = detail(json!([{"id":"t","status":"inProgress","items":[]}]), None, json!([]));
                        if item {
                            let mut existing = json!({"id":"i","type":"agentMessage"});
                            if let Some(f) = field {
                                existing[key] = f.clone();
                            }
                            before.turns[0]["items"] = json!([existing]);
                        }
                        let mut p = json!({"turnId":turn,"itemId":"i"});
                        if let Some(d) = delta {
                            p["delta"] = d.clone();
                        }
                        let mut copied = before.clone();
                        copied_append(&mut copied, method, &p, at);
                        let mut appended = before;
                        appended.apply_at(method, &p, at);
                        assert_eq!(appended.turns, copied.turns, "{method} field={field:?} delta={delta:?} turn={turn} item={item}");
                        checked += 1;
                    }
                }
            }
        }
        assert_eq!(checked, 3 * 7 * 5 * 3);
    }

    /// Deltas to two Items of one Turn, interleaved, one of them reset to a
    /// non-string between them: each step leaves what the copying append
    /// left, and the texts are the deltas in order.
    #[test]
    fn interleaved_deltas_appended_in_place_leave_what_the_copying_append_left() {
        let at = Utc::now();
        let mut copied = detail(json!([{"id":"t","status":"inProgress","items":[]}]), None, json!([]));
        let mut appended = copied.clone();
        let steps = [("a", "Hello"), ("b", "Wor"), ("a", ", "), ("b", "ld"), ("a", "wörld 🌏"), ("b", "!")];
        for (n, (item, delta)) in steps.iter().enumerate() {
            if n == 3 {
                for d in [&mut copied, &mut appended] {
                    d.turns[0]["items"][1]["text"] = json!(42);
                }
            }
            let p = json!({"turnId":"t","itemId":item,"delta":delta});
            copied_append(&mut copied, "item/agentMessage/delta", &p, at);
            appended.apply_at("item/agentMessage/delta", &p, at);
            assert_eq!(appended.turns, copied.turns, "step {n}");
        }
        assert_eq!(appended.turns[0]["items"][0]["text"], "Hello, wörld 🌏");
        assert_eq!(appended.turns[0]["items"][1]["text"], "ld!");
    }

    /// A reasoning summary event as it was applied before T-140: a summary
    /// delta copied its section's text so far, pushed the delta onto the
    /// copy and set the copy back.
    fn copied_summary(d: &mut AgentDetail, method: &str, p: &Value, at: DateTime<Utc>) {
        let turn_id = p["turnId"].as_str().or_else(|| p["turn"]["id"].as_str());
        if let (Some(tid), Some(item_id), Some(index)) = (
            turn_id,
            p["itemId"].as_str(),
            p["summaryIndex"].as_u64().and_then(|n| usize::try_from(n).ok()),
        ) {
            let items = d.turn_at(tid, at)["items"].as_array_mut().unwrap();
            let idx = items.iter().position(|i| i["id"] == item_id).unwrap_or_else(|| {
                items.push(json!({"id":item_id,"type":"reasoning","summary":[],"content":[]}));
                items.len() - 1
            });
            let item = &mut items[idx];
            if item["type"] == "reasoning" {
                if !item["summary"].is_array() { item["summary"] = json!([]); }
                let summary = item["summary"].as_array_mut().unwrap();
                while summary.len() <= index { summary.push(json!("")); }
                if method == "item/reasoning/summaryTextDelta" {
                    let mut text = summary[index].as_str().unwrap_or_default().to_owned();
                    text.push_str(p["delta"].as_str().unwrap_or_default());
                    summary[index] = text.into();
                }
            }
        }
    }

    /// Appended in place, each reasoning summary event leaves the Turns as
    /// the copying append did: the Item there or not, not a reasoning Item,
    /// its summary missing, not an array, shorter than the index, or with a
    /// section that is a string, null, a number, an array or an object; an
    /// index of 0, 1 or 3, missing or not a number; a delta of text, empty,
    /// multi-byte, missing or not a string; a Turn not there yet, or no Turn
    /// ID.
    #[test]
    fn a_summary_delta_appended_in_place_leaves_what_the_copying_append_left() {
        let at = Utc::now();
        let sections = [None, Some(json!("")), Some(json!("héllo 🌏 ")), Some(Value::Null), Some(json!(5)),
            Some(json!(["a"])), Some(json!({"x":1}))];
        let mut items = vec![None, Some(json!({"id":"r","type":"agentMessage","text":"t"})),
            Some(json!({"id":"r","type":"reasoning"})), Some(json!({"id":"r","type":"reasoning","summary":"s"}))];
        for section in &sections {
            let mut summary = vec![json!("first")];
            if let Some(s) = section {
                summary.push(s.clone());
            }
            items.push(Some(json!({"id":"r","type":"reasoning","summary":summary,"content":[]})));
        }
        let indexes = [Some(json!(0)), Some(json!(1)), Some(json!(3)), None, Some(json!("1")), Some(json!(-1))];
        let deltas = [Some(json!("x")), Some(json!("")), Some(json!("日本語 ✓")), None, Some(json!(7))];
        let mut checked = 0;
        for method in ["item/reasoning/summaryTextDelta", "item/reasoning/summaryPartAdded"] {
            for item in &items {
                for index in &indexes {
                    for delta in &deltas {
                        for turn in [Some("t"), Some("new"), None] {
                            let mut before = detail(json!([{"id":"t","status":"inProgress","items":[]}]), None, json!([]));
                            if let Some(existing) = item {
                                before.turns[0]["items"] = json!([existing]);
                            }
                            let mut p = json!({"itemId":"r"});
                            if let Some(t) = turn {
                                p["turnId"] = t.into();
                            }
                            if let Some(i) = index {
                                p["summaryIndex"] = i.clone();
                            }
                            if let Some(d) = delta {
                                p["delta"] = d.clone();
                            }
                            let mut copied = before.clone();
                            copied_summary(&mut copied, method, &p, at);
                            let mut appended = before;
                            appended.apply_at(method, &p, at);
                            assert_eq!(appended.turns, copied.turns,
                                "{method} item={item:?} index={index:?} delta={delta:?} turn={turn:?}");
                            checked += 1;
                        }
                    }
                }
            }
        }
        assert_eq!(checked, 2 * 11 * 6 * 5 * 3);
    }

    /// Two reasoning Items of one Turn, their summary sections interleaved:
    /// a later section first (as after a reconnect), repeated part
    /// boundaries, and a section reset to a non-string between deltas. Each
    /// step leaves what the copying append left, and each section is its
    /// deltas in order.
    #[test]
    fn interleaved_summary_deltas_appended_in_place_leave_what_the_copying_append_left() {
        let at = Utc::now();
        let mut copied = detail(json!([{"id":"t","status":"inProgress","items":[]}]), None, json!([]));
        let mut appended = copied.clone();
        let text = "item/reasoning/summaryTextDelta";
        let part = "item/reasoning/summaryPartAdded";
        let steps = [
            (text, "a", 1, "Later"), (part, "a", 0, ""), (text, "a", 0, "First"), (text, "b", 0, "Ot"),
            (text, "a", 1, " sectión"), (part, "a", 1, ""), (text, "b", 0, "her 🌏"), (text, "a", 0, ", then"),
            (part, "b", 1, ""), (text, "b", 1, "Two"), (text, "a", 1, "!"),
        ];
        for (n, (method, item, index, delta)) in steps.iter().enumerate() {
            if n == 7 {
                for d in [&mut copied, &mut appended] {
                    d.turns[0]["items"][0]["summary"][0] = json!(42);
                }
            }
            let p = json!({"turnId":"t","itemId":item,"summaryIndex":index,"delta":delta});
            copied_summary(&mut copied, method, &p, at);
            appended.apply_at(method, &p, at);
            assert_eq!(appended.turns, copied.turns, "step {n}");
        }
        assert_eq!(appended.turns[0]["items"][0]["summary"], json!([", then", "Later sectión!"]));
        assert_eq!(appended.turns[0]["items"][1]["summary"], json!(["Other 🌏", "Two"]));
    }
}
