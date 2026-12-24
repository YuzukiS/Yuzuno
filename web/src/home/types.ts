/**
 * What Home reads from Core (GET /api/home and its companions). Core owns
 * these facts. Section bodies are written by Agents and checked by the
 * brief contract (intelligent-ui/brief-contract.ts) before Core keeps them.
 */
import type { PendingRequest } from "../types";

export type SectionKind = "ask" | "report" | "status";

export type AskReply = {
  /** `detail` (R-107): what the option leads to, said under it. */
  options?: { id: string; label: string; detail?: string }[];
  freeText?: true | { prompt?: string };
  /** A small Clarification form (1–8 fields, 2–12 options each). */
  form?: unknown;
  /** Pick one of two approaches. */
  choice?: {
    a: { id: string; label: string; detail?: string };
    b: { id: string; label: string; detail?: string };
  };
};

export type SectionAttachment = {
  name: string;
  kind: "image" | "data" | "pdf" | "text" | "link";
  mime: string;
  size: number;
  /** Kept as it was when written; otherwise only a reference that may since have changed. */
  snapshot: boolean;
  mayChange: boolean;
  takenAt: string;
  caption?: string;
  /** External links only. */
  url?: string;
  /** Where a referenced (not snapshotted) file lives on its machine. */
  path?: string;
  /** A kept image's size as drawn, which Core read from the bytes it keeps
   * (T-19 HM:B14); absent when it could not, or for anything not kept. */
  width?: number;
  height?: number;
  /** What a kept file holds (R-107), derived from its content: two versions name the same file only when both kept
   * it and these match. Absent for a reference, and from older Cores. */
  contentId?: string;
};

/** The report a decision is about (R-107): its key, the version it was asked on and the blocks it rests on. */
export type AskAbout = { key: string; version: number; evidence?: string[] };

/**
 * A report's check as its author wrote it (R-107): a question of its own, when it has one. Without it, Home asks in
 * the user's language whether this version looks right.
 */
export type SectionCheck = { question?: string };

/**
 * A Live Reference as Core sees it now, keyed `${kind}:${id}`. Core reads
 * the current state; the Agent only names the item.
 */
export type LiveRefState = {
  kind: "task" | "pr" | "ci" | "job" | "run" | "review" | "agent" | "machine";
  id: string;
  /** Unknown when Core can't find it: shown as such, never guessed. */
  found: boolean;
  title?: string;
  /** Core's own state word, e.g. doing, running, passed, merged, idle. */
  state?: string;
  /** Attention: failed, changes requested, error, needs approval. */
  tone?: "ok" | "active" | "attention" | "neutral";
  url?: string;
  /** For a review: the task it belongs to, so Jobs can open it. */
  taskId?: string;
  /** For a task (T-56): the key it has now, which may differ from the one
   * the Agent wrote (an old key, or `T-<n>`); every key it had still names it. */
  key?: string;
  observedAt?: string;
  /** For a task (T-9): who has it, null when no one does. */
  assignee?: { kind: string; id: string; name: string } | null;
  /** For a task: when its record last changed. */
  updatedAt?: string;
  /** For a task: archived. */
  archived?: boolean;
  /** Core could not read the item: not the same as not found. */
  unavailable?: boolean;
  /** For a run of stages (YN-7): how many of its stages are done, of how many. */
  stages?: { done: number; total: number };
  /** For a run: the Job of its newest attempt, where Jobs shows the run with every stage. */
  jobId?: string;
  /** For a queued run (YN-30): what its first stage in the queue waits for,
   * e.g. gpu, memory, cpu, slot, disk, exclusive, budget or capacity. */
  waitingFor?: string;
};

export type Section = {
  /** Home's identity of the section (absent from older Cores): the same
   * through every put and edit of it; a section removed and written again
   * under the same key has another. */
  id?: number;
  key: string;
  kind: SectionKind;
  title: string;
  version: number;
  owner: { agentId: string; name: string; state: "active" | "closed" | "deleted" | "moved" };
  /** Who wrote this version (YN-212 C1): its owner, or a lead or the one who answers for its task writing a task's
   * card it does not own. Absent from older Cores, whose owner wrote every version. */
  author?: { agentId: string; name: string };
  /** Whether `author` is who Core recorded writing this version (R-87), not its owner taken in its place for a version
   * written before Core kept authors. Absent from older Cores: not known, so never said as the writer. */
  authorKnown?: boolean;
  /** A task's card's earlier versions history still keeps (YN-212 C2), newest first, each with who wrote it; absent
   * when it has none and from older Cores. Each opens on the report page by its identity and version. */
  revisions?: { version: number; author: { agentId: string; name: string }; at: string }[];
  updatedAt: string;
  updatedTurnId: string | null;
  /** A json-render spec: { root, elements } with a BriefBody root. */
  body: unknown;
  ask?: {
    question: string;
    reply: AskReply;
    state: "open" | "replied" | "resolved";
    repliedAt?: string;
    replyText?: string;
    /** The images the user's reply took (YN-134), by their IDs in the Project's images; only with any. */
    replyImages?: string[];
    /** The files the user's reply took (YN-145), as the Project's files saved them; only with any. */
    replyFiles?: import("./home-files").HomeFile[];
    deferredUntil?: string;
    /** An executor's gate (T-43 S4): the step of its task's template this asks you to approve. */
    gate?: AskGate;
    /** A lead's proposal of a new request (YN-237 ④), made under request R-`request`: what the new request would say.
     * Its options are new, merge and later; on "new" Core opens it. Absent from older Cores and for every other ask. */
    proposal?: AskProposal;
    /** A lead's proposal to designate one routing candidate, one model, for one dispatch of a task (R-112 M9): only the
     * user's "approve" on this version lets that dispatch use it, once. Absent from older Cores and for every other ask. */
    designation?: import("../designation").DesignationProposal;
    /** The user's notes on this ask (YN-213, "Wait, what?"), newest first, at most 5: words and what they
     * attached, sent to an Agent without answering. Kept apart from the reply; absent without any, and from
     * older Cores. */
    notes?: AskNote[];
    /** A replied ask's reply as the user gave it to this version (YN-223): the snapshot its receipt keeps (T-9
     * format 1), with the question and options they answered. Absent for a reply from before Core kept it, and
     * from older Cores. */
    replySnapshot?: import("../types").HomeReplySnapshot;
    /** A live replied ask's reply, as the receipt of its message says now (R-84 ②): queued for the Agent's running
     * Turn, delivered (its runtime took it, which says nothing of what the Agent did), unknown (never confirmed) or
     * failed; with the Agent it went to. Absent once resolved, for a reply from before Core kept which message it
     * is, and from older Cores. */
    delivery?: ReplyDelivery;
    /** A report's check of its own version (R-107): the section is the report, its replies Core's fixed ones (ok, or
     * the user's words). Absent from older Cores and for every other ask. */
    check?: true;
    /** A decision on a report (R-107): the report, the version it was asked on, and the blocks it rests on. */
    about?: AskAbout;
    /** The option its author recommends (R-107), by id. */
    recommend?: string;
    /** The round it was asked in (R-107): the Brief version that opened it. A new round asks it afresh. */
    round?: number;
    /** When this round of it was asked (R-118): the same value, from the same record, as its request's Ask line's `at`
     * for that round. A reply's whole answer leads to it, or says its reply, only while the two agree with the link.
     * Absent from Cores before it: then no reply leads to it. */
    since?: string;
  };
  /** A report's check as written (R-107), beside `ask.check`. */
  check?: SectionCheck;
  status?: { asOf: string; validFor: number; stale: boolean };
  time?: { due?: string; eta?: string; nextUpdate?: string };
  attachments: SectionAttachment[];
  /** Current state of every Live Reference in the body, keyed `${kind}:${id}`. */
  refs: Record<string, LiveRefState>;
  /** The version the user explicitly marked seen, never inferred. */
  seen: { version: number; at: string } | null;
  /** A live report: the newest version the user's browser showed whole on its
   * page (YN-86), by the section's id. A receipt of reading, apart from
   * `seen`: it never puts the report into History. Absent from older Cores. */
  opened?: { version: number; at: string } | null;
  /** A seen report kept for 30 days, or a removed section. */
  history: boolean;
  /** What Core changed to accept this version (YN-14), in Core's words;
   * absent when it was accepted as sent, and from older Cores. */
  repairs?: { code: string; path: string; reason: string }[];
  /** History entries on Home: why it is history; lead-left: the user no longer lists its owner as a lead (YN-195). */
  historyReason?: "seen" | "removed" | "resolved" | "archived" | "lead-left";
  /** History entries on Home: whether Home shows its source now (its owner may still edit Home). */
  currentSource?: boolean;
  /** The task this section is the card of and who answers for it (YN-86 S2a), as Core reads them now; absent for
   * a section that is no task's card, and from older Cores. */
  card?: CardBinding;
  /** A report that refreshes itself (YN-113 R2, R3): Core's schedule for it, on the one entry Home shows of its
   * identity. Absent from older Cores and for every card without one. */
  refresh?: SectionRefresh;
  /** A history entry in Home's history index (YN-221 S1): shown without its body, attachments and refs, which are
   * read by its id and version where it is shown (history-bodies.ts). Absent from older Cores, which send it whole. */
  bodyOmitted?: true;
  /** With bodyOmitted: how many attachments it has. */
  attachmentCount?: number;
  /** Set here, never by Core: History no longer keeps this entry, read whole after Home's read listed it. */
  bodyMissing?: true;
};

/** Why something did not happen, in Core's words for both languages (YN-113 §3.5). */
export type RefreshReason = { code: string; message: string; messageZh: string };

/** When a report refreshes itself: every day at `at`; every `hours` hours from `at` (00:00 when left out); every
 * week on `days` (1 is Monday) at `at`. */
export type RefreshCadence = { every: "day" | "hours" | "week"; at?: string; hours?: number; days?: number[] };

/** The last slot sent: `sent` until its Turn ends, then refreshed, failed or skipped (a newer slot came first). */
export type RefreshRun = {
  slot: string;
  /** Earlier slots this run makes up for. */
  missed: number;
  state: "sent" | "refreshed" | "failed" | "skipped";
  reason?: RefreshReason;
  agentId?: string;
  clientId?: string;
  turnId?: string;
  sentAt?: string;
  endedAt?: string;
  /** The user's "refresh now" it was, by its requestId. */
  manual?: string;
};

/** A slot due that was not sent: what it waits for (busy, offline, approval, or a send Core refused). */
export type RefreshWaiting = {
  slot: string;
  missed: number;
  reason: "busy" | "offline" | "approval" | "refused";
  agentId: string;
  agentName?: string | null;
  since: string;
  error?: string;
  manual?: string;
};

/** One of the last ten runs, drawn as a dot in the schedule panel. */
export type RefreshRecent = { slot: string; state: string; missed: number; reason?: RefreshReason };

/** A card's schedule as Core reads it now (GET /api/home's section.refresh, YN-113 §6.2). */
export type SectionRefresh = {
  version: number;
  cadence: RefreshCadence;
  /** `local` (the Core host's clock) or `UTC`. */
  zone: string;
  utcOffset: string;
  instruction: string;
  enabled: boolean;
  /** Why it is paused, in Core's words; null while it is on. */
  pausedReason: RefreshReason | null;
  /** The Turns it starts in a week. */
  weeklyRuns: number;
  nextAt: string | null;
  lastSlot: string | null;
  run: RefreshRun | null;
  recent: RefreshRecent[];
  /** Failures in a row. */
  failures: number;
  waiting: RefreshWaiting | null;
  /** The past issues Core keeps (30 days), for the card's link and the report page's list. */
  versions: number;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
};

/**
 * A card's task and its responsible Agent (YN-86 §3.1, Core's cards.rs): the task's newest executor not yet
 * released, else its assignee, else nobody. Read each time, never stored.
 */
export type CardBinding = {
  /** `id` is the key the task has now (YN-90, T-12). */
  task: { id: string; title: string; shortName?: string | null; status: string; archived: boolean };
  responsible: {
    agentId: string;
    name: string;
    kind: "executor" | "lead" | "agent";
    /** An executor's lifecycle state; another Agent's status, or closed. */
    state: string;
  } | null;
  /** Where the card came from (YN-86 S3a-2, project_requests::handoffs): the requests routed to it, each once, and
   * its routes and reassignments, oldest first. Never the user's words. Absent until a request was routed to it. */
  handoffs?: CardHandoffs;
  /** A route's placeholder card (YN-212 C3): the status project_route put before its task's card was written, still
   * as it put it. Absent from older Cores, and once anyone wrote the card. */
  placeholder?: boolean;
};

export type CardHandoffs = {
  /** `merged`: joined to the card by an existing route; `messageId` finds the request's words. */
  requests: { n: number; title: string | null; at: string; merged: boolean; messageId: string }[];
  events: import("./project-talk-api").RouteEvent[];
};

export type BriefOutcome =
  | "updated"
  | "noChange"
  | "missing"
  | "reminded"
  | "remindFailed"
  | "skipped";

export type HomeJob = {
  id: string;
  name: string;
  status: string;
  agentId: string | null;
  agentName: string | null;
  taskRef?: string | null;
};

export type ContentEditors = { version: number; editorAgentIds: string[] | null };

export type ProjectPanel = {
  project: { id: string; name: string };
  contentEditors?: ContentEditors;
  agents: {
    working: number;
    idle: number;
    waiting: number;
    error: number;
    offline: number;
    total: number;
  };
  errors: { agentId: string; agentName: string; message: string; at: string }[];
  pending: (PendingRequest & { agentName: string })[];
  jobs: HomeJob[];
  brief: {
    version: number;
    sections: Section[];
    teamSections?: Section[];
    history: Section[];
    /** Its history is an index (YN-221 S1): each entry with bodyOmitted. Absent from older Cores. */
    historyIndex?: true;
    /** Compact Home keeps only requested pin references; the rest is paged on demand. */
    historyCount?: number;
    historyRevision?: string;
  };
  /** Live sections changed since the user last read them: marked seen, or a
   * report opened whole (YN-86). */
  unseen: number;
  /** Recent turns that ended without an accepted Brief update. */
  missing: {
    agentId: string;
    agentName: string;
    turnId: string;
    at: string;
    outcome: BriefOutcome;
  }[];
};

/**
 * What a request waiting for acceptance delivered, in a line (YN-241, Core's project_requests/acceptance.rs): its
 * tasks' newest delivered report, answer, PR or release (`task` is the task that delivered it), or, answered with no
 * card, the front desk's answer (`note`).
 */
export type NeedsYouResult =
  | { kind: "report"; task: string; title: string; key: string; sectionId: number; version: number; currentVersion?: number | null }
  | { kind: "answer"; task: string; title?: string | null; text: string }
  | { kind: "pr"; task: string; title?: string | null; url?: string | null }
  | { kind: "release"; task: string; title?: string | null; url?: string | null }
  | { kind: "note"; text: string };

/**
 * What a request's newest delivery suggests the user may follow up (R-72, Core's project_requests/suggested.rs): up to
 * two of its author's concrete next steps, the same set on its project's page and in Needs you. Picking one fills the
 * request's follow-up in the composer, sending nothing. `task` is the task whose result gave them, or `note` the front
 * desk's note that answered the request with them.
 */
export type SuggestedFollowUps = {
  task?: string | null;
  resultId?: string | null;
  note?: number | null;
  reportedAt?: string | null;
  items: string[];
};

export type NeedsYouItem = {
  kind: "approval" | "ask" | "question" | "executor" | "request";
  projectId: string | null;
  agentId: string;
  agentName: string;
  requestId?: string;
  sectionKey?: string;
  /** A question's Turn and Item (T-42). */
  turnId?: string;
  itemId?: string;
  /** An executor the user dispatched (T-36 S3): its result waits for the
   * user's release, its start failed, or its task is blocked while it runs. */
  state?: "delivering" | "failed" | "blocked";
  taskId?: string;
  reason?: string | null;
  /** An ask that is an executor's gate (T-43 S4): its executor waits for your answer. */
  gate?: AskGate;
  /** A request that waits for the user to accept it (YN-241): its number in its Project, the Project's name, its title
   * (the first of the user's words while it has none: `untitled`) and what it delivered. Its agent is its front desk. */
  n?: number;
  projectName?: string;
  untitled?: boolean;
  result?: NeedsYouResult | null;
  /** A request's newest delivery (R-61), which its confirmation names; `since` is when it came. */
  deliveredAt?: string | null;
  /** What that delivery suggests the user may follow up (R-72), or null; none from an older Core. */
  suggestedFollowUps?: SuggestedFollowUps | null;
  /** An ask (R-107): a check of its report, a decision on a report, or an ask; the version it was listed at (a check's
   * is its report's), the report a decision is on, the round it was asked in, and the request it is part of. None from an
   * older Core. */
  mode?: "check" | "decide" | "ask";
  version?: number;
  about?: { key: string; version: number };
  round?: number;
  request?: number | null;
  /** That request's name (R-107): its title, or the first of the user's words while it has none. */
  requestTitle?: string | null;
  title: string;
  since: string;
};

/** One note on an ask (YN-213): the version it was written on, when, its words and who it went to. */
export type AskNote = {
  version: number;
  at: string;
  text: string;
  agentId: string;
  images?: string[];
  files?: import("./home-files").HomeFile[];
};

/** What a lead proposes to open as a new request (YN-237 ④): the request it was found in, and the new one's words. */
export type AskProposal = { request: number; title: string; text: string };

/** The step of its task's template an executor's ask is the approval of (T-43 S4), counted from 0. */
/** Whether a reply reached its Agent (Section.ask.delivery, R-84 ②). */
export type ReplyDelivery = { status: "queued" | "delivered" | "unknown" | "failed"; agentId: string };

export type AskGate = { taskId: string; step: number };

export type HomeData = {
  generatedAt: string;
  /** Project Priority: display order only. */
  order: string[];
  needsYou: NeedsYouItem[];
  projects: ProjectPanel[];
};

export type MachineLoad = {
  at: string;
  cpu: {
    cores: number;
    totalPct: number;
    jobsPct: number;
    agentsPct: number | null;
    otherPct: number | null;
  };
  memory: {
    totalMiB: number;
    usedMiB: number;
    availableMiB: number;
    jobsMiB: number;
    agentsMiB: number | null;
  };
  gpus:
    | {
        name: string;
        utilPct: number;
        memUsedMiB: number;
        memTotalMiB: number;
        attribution: "unknown";
      }[]
    | null;
  jobs: {
    id: string;
    name: string;
    agentId: string | null;
    agentName: string | null;
    projectId: string | null;
    cpuPct: number | null;
    memMiB: number | null;
  }[];
};

/**
 * GET /api/machine-live (YN-83 S1): each registered SSH machine's remote
 * session as Core has it now. Reading it records the user's interest and may
 * start a session, so Home reads it only while the machine card is expanded
 * and the page is visible. Unknown is null, never 0.
 */
export type MachineLiveState = "idle" | "connecting" | "online" | "offline" | "unavailable";

export type LiveMachine = {
  id: string;
  name: string;
  state: MachineLiveState;
  /** Offline: ssh_unreachable, link_lost, session_running, root_in_use or
   * silent. Unavailable: a transport code (host_changed among them). */
  code: string | null;
  since: string;
  /** Only during an offline backoff: when a session may start again. */
  retryAt: string | null;
  /** When Core made this answer. */
  observedAt: string;
  /** Linux or Darwin, from the hello of a session online now. */
  platform: "Linux" | "Darwin" | null;
  /** Display only: `local` for this Core host, else the first machine above
   * with the same account key. Never a shared connection. */
  sameAs: string | null;
  /** Null unless online. Each reading is null once it is no longer fresh. */
  load: {
    cpu: { pct: number; cores: number | null; observedAt: string } | null;
    memory: { totalMiB: number; usedMiB: number; availableMiB: number; estimate: boolean; observedAt: string } | null;
    disks:
      | {
          roles: string[];
          totalMiB: number | null;
          availableMiB: number | null;
          observedAt: string | null;
          error: string | null;
          permanent: boolean | null;
        }[]
      | null;
    gpu: { state: "off"; code: "not_enabled" };
  } | null;
};

export type MachineLive = { machines: LiveMachine[] };
