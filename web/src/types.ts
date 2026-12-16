export interface WorkSummary {
  requestParts?: import("./message-content").RequestPart[];
  text: string;
  kind: "task" | "progress" | "result" | "pending" | "error" | "interrupted";
  source: "user" | "agent" | "runtime";
  turnId?: string;
  itemId?: string;
  requestId?: string;
  /** A result's: how many calls of its Turn did not run (YN-267). */
  unrun?: number;
}
/** What an Agent's running Turn is stopped on (YN-51), as Core reads it from
 * the harness's records of its calls: a shell command or a sub-agent. */
export interface TurnWait {
  kind: "shell" | "subAgent";
  /** The call's Item: one call told from the next. */
  itemId: string;
  /** The command, or what the sub-agent was given to do; may be empty. */
  label: string;
}
export interface Agent {
  workSummary?: WorkSummary | null;
  /** Absent from a Core without it (before YN-51), and while nothing holds its Turn. */
  turnWait?: TurnWait | null;
  harness?: "codex" | "claude" | "opencode" | "dsh";
  claudeSessionId?: string;
  /** A DeepSeek Harness Agent's ACP session, once it has one (YN-119 S2a). */
  dshSessionId?: string;
  /** The dsh version Core found when it last started this Agent (design §5.1). */
  dshVersion?: string;
  opencodeSessionId?: string;
  /** The OpenCode version an OpenCode Agent's database was made with (T-32); none until it first starts, and none for one made with 1.19.3. */
  opencodeVersion?: string;
  /** That version's major as Core parsed it ("2"): what the web reads, never the version string. */
  opencodeMajor?: string;
  id: string;
  name: string;
  goal: string;
  cwd: string;
  model: string;
  settings?: AgentSettings;
  color: string;
  threadId?: string;
  status: "idle" | "working" | "waiting" | "offline" | "error" | "uncertain";
  createdAt: string;
  updatedAt: string;
  closedAt?: string | null;
  /** When the user disconnected this open Agent (T-184): nothing starts its
   * native session until they reconnect it. Its stop was confirmed unless
   * disconnectUnconfirmed. */
  disconnectedAt?: string | null;
  /** Disconnected, but its SSH machine's host didn't confirm the native
   * runtime stopped; held as disconnected all the same. */
  disconnectUnconfirmed?: boolean;
  unreadCount: number;
  /** What waits on the user: native requests and open async questions. */
  pendingCount: number;
  /** Open questions an Agent sent to be answered later (T-42), counted in
   * pendingCount without holding the Agent. */
  openQuestions?: number;
  /** How and where its last Turn ended, finished or failed (T-42). */
  lastTurnEnd?: { seq: number; outcome: "finished" | "failed"; at: string } | null;
  lastMessage?: string;
  lastSeq: number;
  reviewedSeq: number;
  error?: string;
  remote?: {
    machine: {
      id: string;
      name: string;
      target: string;
      codex: string;
      defaultCwd: string;
    };
    runtime?: {
      root: string;
      socket: string;
      pid: number;
      codex: string;
      instanceId: string;
    } | null;
  };
  connectionState?: "connecting" | "connected" | "disconnected" | "unconfirmed";
  /** This Core's revision of the record as read (see the event stream). */
  rev?: number | null;
  /** Explicit membership; absent means no project. */
  projectId?: string | null;
  /** A lead of its Project (an Agent the user made there, YN-2 S4) or a task's executor (T-33);
   * absent for a standing Agent. */
  kind?: "lead" | "executor" | null;
  /** When an executor was released (T-34): it stays closed. Absent otherwise. */
  releasedAt?: string | null;
  /** Who released it: `agent:<id>` or `user`. */
  releasedBy?: string | null;
  /** An executor's lifecycle (T-36 S3): its state, task and dispatcher. */
  executor?: import("./executor-lifecycle").ExecutorLifecycle | null;
  /** A released executor's row in a slim list (YN-221 S3): only what the
   * Agent list, search, Home's cards and the board read of it. Its full row
   * is read when it is opened (workspace-listing.ts). */
  listing?: "slim";
}
export interface Project {
  id: string;
  name: string;
  /** The prefix of its tasks' keys (T-56), such as `YN` for `YN-3`; absent
   * from a Core without keys. */
  key?: string;
  /** Machine ID to the folder that pre-fills new agents there. */
  defaultDirs: Record<string, string>;
  archivedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface ProjectUsage {
  agents: number;
  tasks: number;
}
export interface Workspace {
  workspace?: { id: string };
  /** A slim list (`?listing=slim`, YN-221 S3); an older Core sends every row whole. */
  listing?: "slim";
  projects?: Project[];
  projectUsage?: Record<string, ProjectUsage>;
  agents: Agent[];
  runtime: {
    connected: boolean;
    version?: string;
    account?: string;
    error?: string;
  };
  defaultCwd: string;
  /** Whether this Core creates OpenCode Agents: yes unless it was started
   * with `YUZUNO_EXPERIMENTAL_OPENCODE=0` (YN-27). They stay experimental. */
  opencode?: { enabled: boolean; version?: string };
  /** Whether this Core starts DeepSeek Harness Agents (YN-119): absent from a Core without them. */
  dsh?: import("./dsh").DshStatus;
}
export interface NativeItem {
  _yuzunoTextBlocks?: import("./message-content").TextBlock[];
  _yuzunoInputText?: string;
  /**
   * The files a user message carried (YN-145), as Core restored them from its
   * receipt: each with the path its Agent reads it at.
   */
  _yuzunoFiles?: (import("./file-input").SavedFile & { path: string })[];
  id: string;
  type: string;
  /** A particular collaboration reminder added to an existing turn, or
   * Yuzuno's reminder that a turn ended without a Brief update. */
  _yuzunoSource?: "peer" | "brief-reminder";
  /** Who a user message came from, as Core recorded it (T-6): yours ("you",
   * "home", "form", "answer"); another Agent's mail, a reminder, an
   * automatic continue or Claude's own ("peer", "reminder", "resume",
   * "native"); or no record says ("unconfirmed"). */
  _yuzunoInput?: InputOrigin;
  /** A reply from Home (T-9), from its receipt: the section and version it
   * answered and, when Core kept one, the reply as the user saw it then. */
  _yuzunoHome?: HomeReplyOrigin;
  /** A request's message, a follow-up's or a route's hand-off (R-73), from
   * its receipt and the words Core kept: which request it is, and where the
   * user's words begin in its text. */
  _yuzunoRequest?: ProjectRequestMark;
  /** On a `historyPreview`: the type of the Item it stands for, and that
   * Item's size as sent (conversation_window.rs `bounded_item`). */
  _yuzunoWindowPreview?: { type: string; bytes?: number };
  _yuzunoMailbox?: import("./MailboxNotice").MailboxSnapshot;
  /**
   * A follow-up sent while Claude worked: "queued" until Claude names it as
   * read, "unknown" if its connection ended first (it is not sent again).
   */
  _yuzunoDelivery?: "queued" | "unknown";
  /**
   * The message a new Claude Turn starts with, by its sender's client ID,
   * set with the Turn before Claude's bridge answers. Unlike `clientId` it
   * confirms nothing; see delivery-note's `sendingInTurn` (T-120).
   */
  _yuzunoClientMessageId?: string;
  /**
   * Core record of when a message first appeared, in Unix ms: "codex" is the
   * Harness's own item time, "core" is when Core received it live, "claude"
   * is the time Claude saved it with (filled in from its saved history). Not
   * a native field; history items usually have none.
   */
  _yuzunoTime?: { at: number; source: "codex" | "core" | "claude" };
  /** Filled in from what Claude saved after Core lost the connection (T-22). */
  _yuzunoSaved?: boolean;
  /** Reply text that streamed live but that Claude never saved: may be incomplete. */
  _yuzunoUnsaved?: boolean;
  /** The uuid a Claude prompt was sent with, which names it in Claude's saved history. */
  nativeUuid?: string;
  text?: string;
  /** Claude Code's own words for an API error (YN-283), not the model's reply:
   * the SDK's error kind, such as `authentication_failed`. */
  _yuzunoApiError?: string;
  /** Codex's own review (`/review`): on `enteredReviewMode` what it
   * reviews, on `exitedReviewMode` its findings. */
  review?: string;
  phase?: string;
  delivery?: string;
  questions?: { title: string; options?: string[] }[] | null;
  content?: { type: string; text?: string; url?: string; path?: string }[];
  command?: string;
  aggregatedOutput?: string;
  status?: string;
  exitCode?: number | null;
  changes?: { path: string; kind?: { type?: string }; diff?: string }[];
  summary?: string[];
  /** Fields Core sent as previews; the full values are fetched on request. */
  _yuzunoTruncated?: Record<string, TruncatedField>;
  /** A Claude call that did not run, and why, as Claude Code or the user
   * said (core/src/claude_permissions.rs, YN-267). */
  permission?: CallPermission;
  [key: string]: unknown;
}
/** Why a call did not run. `by`: who decided, as Claude Code names it
 * ("rule", "classifier", "mode", …), or "user" for a decline in Yuzuno;
 * `code`: Claude Code's code for it; `unchecked`: auto mode refused it
 * without a verdict ("no_check_in_session", "no_verdict"); `reason`: the
 * decider's or the user's words, plain text. Each is absent when nobody
 * said it. */
export interface CallPermission {
  outcome: "denied";
  by?: string;
  code?: string;
  unchecked?: string;
  reason?: string;
}
/** One call of a Turn that did not run: its result's own list, in order. */
export interface UnrunCall extends Omit<CallPermission, "outcome"> {
  toolUseId: string;
  name?: string;
}
/** A field Core shortened for the snapshot (see core/src/client_view.rs). */
export interface TruncatedField {
  /** Full size: a string's UTF-8 length, else its JSON size. */
  bytes: number;
  /** Line count of a string field. */
  lines?: number;
  /** Which end of the value the preview shows. */
  keep: "head" | "tail";
  /** File changes left out of the preview. */
  omitted?: number;
  /** Kept file changes whose diff is shortened or empty in the preview. */
  cutDiffs?: number[];
}
export interface NativeTurn {
  /** A turn dock entry standing for one input (input-dock.ts, T-6). */
  _yuzunoInputOf?: { turnId: string; itemId: string; turn: number; by: InputOrigin };
  _yuzunoIndex?: boolean;
  _yuzunoRequestCount?: number;
  /** Body slice in the saved history window; Copy turn loads the original. */
  _yuzunoSlice?: { start: number; total: number; index: number };
  /** Read-only evidence: this question-bearing Turn predates Codex import/fork. */
  _yuzunoImportedQuestions?: boolean;
  id: string;
  status: string;
  items: NativeItem[];
  error?: unknown;
  /** Set when you ended this Turn because Codex's own history didn't have it
   * (T-198): when it was found missing and when you ended it. */
  missingNative?: { checkedAt: string; endedAt: string } | null;
  /** Why a Turn ended with no run of its own (T-61 slice 3): an OpenCode
   * command that started none (`command_no_turn`, its name) or ran in a
   * background sub-agent (`command_subagent`, that sub-agent). Worded here;
   * a kind this version doesn't know shows nothing. */
  notice?: { kind: string; detail?: string } | null;
  /** Native turn start and completion, in Unix seconds. */
  startedAt?: number | null;
  completedAt?: number | null;
  /** Native turn duration in milliseconds, if the Harness knows it. */
  durationMs?: number | null;
  /** Core-observed turn/compaction starts, in Unix milliseconds. */
  _yuzunoStartedAt?: number | null;
  /** When Core saw this turn end live, in Unix milliseconds. */
  _yuzunoCompletedAt?: number | null;
  /** Claude SDK result duration_ms, kept by Core on its turn record. */
  _yuzunoDurationMs?: number | null;
  _yuzunoCompactionStartedAt?: number | null;
  /**
   * Provenance supplied by Core: "peer" from a recorded collaboration
   * delivery; "native" for a Claude turn no prompt of yours started;
   * "brief-reminder" for the turn Yuzuno started because a Codex turn
   * ended without a Brief update.
   */
  _yuzunoSource?: "peer" | "native" | "brief-reminder";
  _yuzunoMailbox?: import("./MailboxNotice").MailboxSnapshot;
  /** Claude SDK result origin.kind of a "native" turn, once it ends. */
  _yuzunoOrigin?: string;
  /**
   * A "native" turn whose output arrived while a message of yours was in
   * progress and that nothing matched to it or to Claude itself.
   */
  _yuzunoUnmatched?: boolean;
  /** Last plan from native turn/plan/updated, without inventing a conversation Item. */
  _yuzunoPlan?: { step: string; status: string }[];
  /** A Claude Turn's calls that did not run, by its result (YN-267). */
  unrun?: UnrunCall[];
  /** Live contextCompaction item ID; omitted when execution is unconfirmed. */
  _yuzunoCompactionId?: string | null;
  /** An OpenCode Agent's /compact (T-10, T-61 slice 4): what Core knows of it. */
  _opencodeCompact?: { state?: string; input?: string | null };
  /** An OpenCode Turn's model while it runs (YN-48): the one its message
   * went to, by ID and as shown; `default` when it is OpenCode's own
   * default; by ID only when OpenCode's answer named another. */
  _opencodeModel?: { id?: string; name?: string; default?: boolean };
  /** What OpenCode waits on before trying its provider again (YN-48): the
   * attempt next, when (Unix ms) and why the last one failed, as OpenCode
   * said it. Gone once its answer goes on. */
  _opencodeRetry?: { attempt?: number | null; next?: number | null; message?: string | null };
  /** Interactive results published in this Turn with result_publish: the
   * latest version of each, in publication order (see core/src/results.rs). */
  _yuzunoResults?: PublishedResultRef[];
}
export interface PublishedResultRef {
  /** This version's resultId; a version never changes. */
  id: string;
  chainId: string;
  version: number;
  createdAt: string;
}
export interface PendingRequest {
  id: string;
  agentId: string;
  method: string;
  params: Record<string, any>;
  createdAt: string;
  stale?: boolean;
}
export interface Artifact {
  path: string;
  name: string;
  kind: "text" | "image" | "file";
  sourceItemId?: string;
}
// Local preview state; line references are never sent to the Core API.
export interface ArtifactPreview extends Artifact {
  line?: number;
}
/**
 * Background shells the Harness reports for the live runtime connection.
 * "unknown" means an earlier count can no longer be confirmed; it is never 0.
 */
export type BackgroundShells =
  | { state: "known"; count: number; checkedAt: number }
  | { state: "unknown"; lastCount: number; checkedAt: number };
/** A Codex conversation's mode as its live connection's Codex reported it
 * (core/src/codex_plan.rs): from its resume answer or its settings report.
 * `switch` is the user's switch that Codex has not reported yet. */
export interface CodexPlanState {
  generation: number;
  reported: { mode: string; source: "resume" | "settings"; observedAt: string } | null;
  switch: { to: "plan" | "default"; state: "sending" | "accepted" | "unknown"; requestedAt: string } | null;
}
/** A call Core lists from outside the window while its task runs: its
 * preview, at its Turn's and its own position in the record. */
export interface RunningCall {
  turnId: string;
  position: [turn: number, item: number];
  item: NativeItem;
}
export type RunningSubAgent = RunningCall;
export type InputOrigin = "you" | "home" | "form" | "answer" | "unconfirmed" | "peer" | "reminder" | "resume" | "schedule" | "update" | "native";
/** A message Core sent for a request to a Project (R-73,
 * project_requests/conversation.rs `mark`): Core's head, then the user's
 * words as they are. `wordsAt` and `wordsLength` place the words in the
 * message's text, in UTF-16 code units; both are absent only for a
 * hand-off that did not carry them (they went to its task's description
 * or the front desk's mail). `projectName` is the Project's name now. */
export interface ProjectRequestMark {
  projectId: string;
  workspaceId: string | null;
  projectName?: string;
  request: number;
  kind: "request" | "followUp" | "handOff";
  followUp?: number;
  task?: string;
  opened?: { from: "proposal"; request: number } | { from: "split"; request: number; followUp: number };
  wordsAt?: number;
  wordsLength?: number;
}
/** Where a Home reply came from, as its receipt names it (T-9). `key` and
 * `version` are null for a reply to the whole Project; `workspaceId` is null
 * on receipts written before Core kept it. `snapshot` is absent on older
 * receipts, and on any Core does not read as its own: show the message text. */
export interface HomeReplyOrigin {
  projectId: string;
  key: string | null;
  version: number | null;
  workspaceId: string | null;
  /** The section's identity on Home (its `id`) when the user replied: what
   * tells it from another written later under the same key. Absent on
   * receipts written before Core kept it, and for a whole-Brief reply. */
  sectionId?: number;
  snapshot?: HomeReplySnapshot;
  /** A note on an ask (YN-213, "Wait, what?"): words that answer nothing. Absent for every reply. */
  intent?: "note";
}
/** A Home reply as the user saw it when sending it (T-9, format 1). */
export interface HomeReplySnapshot {
  format: 1;
  projectName: string;
  sectionKind: "ask" | "report" | "status" | null;
  title: string | null;
  /** An ask's question, whole. */
  question: string | null;
  /** The options an ask offered, its approaches included. */
  options: { id: string; label: string }[] | null;
  choice: { id: string; label: string } | null;
  /** The user's own words, whole; null when they only chose, or answered
   * a form (its answers are in `form`, and the message text says them). */
  text: string | null;
  /** A form's answers, an option's by its label. */
  form: {
    id: string;
    title: string;
    /** `options`: a choice's options as that version offered them, by label (YN-230); absent for words, and from
     * a reply kept before Core kept them that Core could not read them for from the very version answered. */
    fields: { id: string; label: string; type: "text" | "single" | "multi"; answer: string | string[]; options?: string[] }[];
  } | null;
}
/** One input a person wrote, or may have ("unconfirmed"), in the
 * conversation's inputs (GET /api/agents/{id}/conversation/inputs, T-6). */
export interface ConversationInput {
  turnId: string;
  itemId: string;
  /** [Turn, Item] in the whole conversation. */
  position: [number, number];
  by: InputOrigin;
  preview: string;
}
/** A page of them, oldest first; `total` counts them all. */
export interface ConversationInputs {
  inputs: ConversationInput[];
  hasBefore: boolean;
  total: number;
}
export interface AgentDetail {
  conversation?: {
    index: (NativeTurn & { number: number; itemCount: number })[];
    questions: NativeTurn[];
    /** Claude sub-agents still running whose calls are outside this window
     * (core/src/conversation_window.rs): each call's preview, at its Turn's
     * and its own position in the record. */
    runningSubAgents?: RunningSubAgent[];
    /** Claude's background tasks (shells, monitors) still running, starting
     * or paused whose calls are outside this window, likewise. */
    runningBackgroundTasks?: RunningCall[];
    nativeClientIds: string[];
    start: string | null;
    end: string | null;
    hasBefore: boolean;
    hasAfter: boolean;
    totalItems: number;
  };
  collaboration?: { ready: boolean; error?: string; reason?: string } | null;
  agent: Agent;
  turns: NativeTurn[];
  pending: PendingRequest[];
  artifacts: Artifact[];
  contextUsage?: ContextUsage | null;
  backgroundShells?: BackgroundShells;
  codexPlan?: CodexPlanState;
  messageReceipts?: MessageReceipt[];
  claudeRuntime?: ClaudeRuntime | null;
  codexHandoff?: CodexHandoff | null;
  history?: SessionHistory;
}
export interface SessionHistory {
  nextCursor: string | null;
  hasMore: boolean;
  loadedCount?: number;
  totalCount?: number;
}
/** Facts reported by the native Claude Code runtime, for display only. */
/** One side of an explicit official Codex fork between two Agents. */
export interface ForkLink {
  agentId: string;
  threadId: string;
  throughTurnId: string;
  turnCount: number;
  at: string;
}
export interface CodexHandoff {
  /** Another client's writer last refused to let Yuzuno continue. */
  writerConflictAt?: string | null;
  forkedTo?: ForkLink | null;
  forkedFrom?: ForkLink | null;
  /** Unfinished Turns the native history, read to its end, doesn't have
   * (T-198): Codex never saved them, so their result is unknown. */
  missingTurns?: MissingTurns | null;
}
export interface MissingTurns {
  turnIds: string[];
  threadId: string;
  /** The connection whose check found them; ending them names it. */
  generation: number;
  /** What Codex said the thread was doing then: "idle", "active", ... */
  nativeStatus: string;
  checkedAt: string;
}
export interface ForkPreview {
  sourceThreadId: string;
  throughTurnId: string | null;
  /** When the boundary Turn completed, in Codex seconds. */
  throughCompletedAt: number | null;
  includedTurns: number;
  excludedTurns: number;
  name: string;
  cwd: string;
  model: string;
  reasoningEffort: string | null;
  permissionPreset: string | null;
  projectId: string | null;
  forkedTo: ForkLink | null;
  warnings: string[];
}
export interface ForkOutcome {
  state: "completed" | "failed" | "uncertain";
  requestId: string;
  agent: Agent | null;
  connected: boolean;
  message: string | null;
  warnings: string[];
}
export interface ClaudeRuntime {
  account?: {
    email?: string;
    organization?: string;
    subscriptionType?: string;
    apiProvider?: string;
  } | null;
  version?: string | null;
  /** What this session's bridge started with (runtimes/claude/bridge.mjs runtimeProvenance). */
  provenance?: ClaudeProvenance | null;
  model?: string | null;
  /** Mode the live session reports; the user's choice is settings.permissionMode. */
  permissionMode?: string | null;
  contextWindow?: number | null;
  /** Native rate_limit_info, verbatim. */
  rateLimits?: Record<string, any> | null;
  rateLimitsAt?: string | null;
  /** Effort Claude Code reported for a turn; the choice is settings.reasoningEffort. */
  effort?: ClaudeEffort | null;
  /** Warnings Claude Code showed for this session, in its own words (YN-267). */
  notices?: { tag?: string; text: string }[];
}
export interface ClaudeProvenance {
  cli?: {
    path?: string;
    /** The PATH entry that matched, before symlinks were resolved. */
    found?: string;
    source?: "path" | "explicit";
    version?: string;
    versionSource?: "init" | "--version";
  };
  sdk?: { version?: string; builtInCli?: string };
  compatibility?: "built-in" | "verified" | "older" | "unverified" | "unknown";
}
export interface ClaudeEffort {
  level: string;
  turnId?: string | null;
}
export interface CodexContextSettings {
  supported: boolean;
  inheritedContextWindow?: number | null;
  inheritedAutoCompactTokenLimit?: number | null;
  settingsSubmitted: boolean;
  requestedWindowTokens?: number | null;
  canApply: boolean;
  needsFirstTurn?: boolean;
  needsReconnect?: boolean;
  observedWindowTokens?: number | null;
  observedStale: boolean;
}
export interface AgentSettings {
  contextWindow?: number | null;
  autoCompactTokenLimit?: number | null;
  reasoningEffort: string | null;
  approvalPolicy: "on-request" | "untrusted" | "never";
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  permissionPreset?: "config" | "ask" | "auto" | "full" | null;
  /** Claude Code native permission mode, as last selected or reported. */
  permissionMode?: string | null;
  /** A DeepSeek Harness Agent's permission level (YN-119 §3.6): ask, auto or full. */
  permissionLevel?: string | null;
}
export interface PermissionCatalog {
  presets: {
    id: NonNullable<AgentSettings["permissionPreset"]>;
    available: boolean;
    reason?: string;
    permissions?: {
      approvalPolicy: unknown;
      approvalsReviewer: string;
      sandbox: string;
      profile: string | null;
    };
  }[];
}
export interface ContextUsage {
  usedTokens: number;
  windowTokens: number;
  usedPercent: number;
  turnId: string;
  updatedAt: string;
  stale: boolean;
}
export interface QuestionSource {
  turnId: string;
  itemId: string;
}
/** A Codex skill a message invokes: its name and path on the Agent's machine. */
export interface SkillRef {
  name: string;
  path: string;
}
export interface MessageInput {
  textBlocks?: import("./message-content").TextBlock[];
  /** Codex only. Sent beside the input; Core keeps them on the receipt. */
  skills?: SkillRef[];
  /** Files attached to the message (YN-145), sent beside the input. */
  files?: import("./file-input").SavedFile[];
  clarification?: import("./intelligent-ui/clarification").ClarificationAnswer;
  images?: string[];
  clientMessageId: string;
  text: string;
  expectedTurnId: string | null;
  question: QuestionSource | null;
}
export interface MessageReceipt {
  binding?: { turnId: string; itemId: string; userIndex: number };
  input: MessageInput;
  skills?: SkillRef[];
  /** The files the message carried, and where each Agent reads it (YN-145). */
  files?: import("./file-input").SavedFile[];
  file_paths?: string[];
  /**
   * Claude adds "queued" (sent to Claude, not yet read) and "unknown" (its
   * connection ended before it said it read it; never sent again).
   */
  status: "sending" | "queued" | "accepted" | "rejected" | "uncertain" | "unknown";
  turnId: string | null;
  error: string | null;
}
export interface Model {
  inputModalities?: string[];
  id: string;
  model: string;
  displayName: string;
  description?: string;
  isDefault?: boolean;
  supportsAutoMode?: boolean;
  /** Claude: the full model id an alias row points to now ("opus" → "claude-opus-5-5"), when its CLI says (YN-57). */
  resolvedModel?: string;
  /** Codex: a model its list keeps out of pickers. */
  hidden?: boolean;
  /** Claude: whether the model takes a reasoning effort, and which levels. */
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
  defaultReasoningEffort?: string;
  /** OpenCode: the names of the model's variants (T-10). */
  variants?: string[];
  /** OpenCode (YN-47): its provider, its own name and status, its context window (null when none is listed), and
   * whether it reads images. */
  providerId?: string;
  providerName?: string;
  name?: string;
  status?: string;
  context?: number | null;
  image?: boolean;
  supportedReasoningEfforts?: {
    reasoningEffort: string;
    description: string;
  }[];
}
/** An OpenCode Agent's provider (YN-47): where its access comes from, a login (`credential`), an environment variable
 * OpenCode reads (`env`) or neither (`ready`); null when Core could not read it. */
export interface OpenCodeProvider {
  id: string;
  name: string;
  source: "credential" | "env" | "ready" | null;
}
export interface CatchupItem {
  id: string;
  agentId: string;
  agentName: string;
  kind: "pending" | "result" | "error" | "progress";
  title: string;
  body: string;
  turnId?: string;
  itemId?: string;
  seq: number;
  /** A result's: how many calls of its Turn did not run (YN-267). */
  unrun?: number;
}
export interface Catchup {
  generatedAt: string;
  items: CatchupItem[];
  summary?: string;
  source: "records" | "model";
  coverage: { fromSeq: number; toSeq: number };
}
