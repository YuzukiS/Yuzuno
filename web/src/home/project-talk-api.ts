/**
 * Talking to a Project (YN-86 §4.1–4.5): its front desk, the requests the
 * user made to it and what routing made of them, as Core's browser routes
 * give them (core/src/project_requests.rs and its progress.rs, routes.rs).
 * Core owns every fact; the page only sends what the user said, with the
 * client ID it keeps until Core gives a final answer, as Home's outbox does
 * for a reply (home-api.ts).
 */
import { api, HttpError, post } from "../api";
import type { TextBlock } from "../message-content";
import { randomId } from "../random-id";
import type { MessageReceipt } from "../types";
import { olderCoreAbout, outboxKey } from "./home-api";
import type { HomeFile } from "./home-files";
import { draftStore } from "./reply-drafts";
import type { SuggestedFollowUps } from "./types";

/** A Project's front desk (front_desk.rs): the lead chosen, and who requests go to now. */
export type FrontDesk = { version: number; agentId: string | null; effectiveAgentId: string | null };

/** An Agent as a route names it: its name as Core has it now ("" when gone). */
export type RouteAgent = { agentId: string; name: string };

/** How a message's receipt stands (MessageReceipt's status), or null without one. */
export type Delivery = MessageReceipt["status"] | null;

/** One route of a request, or the user's reassignment of one of its cards (routes.rs `json`). */
export type RouteEvent = {
  kind: "card" | "existing" | "answer" | "reassign";
  index: number | null;
  /** The request it routed, by number; null for a reassignment. */
  request: number | null;
  at: string;
  state: "pending" | "done" | "failed";
  why: string;
  /** Who made it: the front desk; null for the user. */
  by: RouteAgent | null;
  to: RouteAgent | null;
  /** The task's key now (YN-92). */
  task: string | null;
  cardKey: string | null;
  sectionId: number | null;
  /** A new card's title. */
  title?: string;
  /** A reassignment's earlier responsible Agent. */
  from?: RouteAgent | null;
  error?: string;
};

/**
 * One deliverable a card's task registered on a result (YN-208), as Core reads it now: its title and one-line note
 * as the result named them, and whether it can be opened. A report is the version the result named (`sectionId`
 * tells it from another report later under its key): live, in History, replaced by a newer version of the same
 * report (`currentVersion`), or no longer on Home. A PR's state is GitHub's as Core last read it.
 */
export type Deliverable =
  | { kind: "report"; title: string; note: string | null; key: string; version: number; sectionId: number;
      state: "live" | "history" | "replaced" | "gone"; currentVersion: number | null }
  | { kind: "pr"; title: string; note: string | null; url: string; repository: string; number: number;
      state: "open" | "merged" | "closed" | "unknown"; observedAt: string | null }
  | { kind: "release"; title: string; note: string | null; url: string; repository: string; tag: string }
  | { kind: "answer"; title: string | null; note: null; text: string; detail?: AnswerDetail | null };

/**
 * A short answer's whole answer (R-134, deliverables.rs): Markdown its author wrote for the user, opened in place under
 * the answer as a note's whole answer is. None for an answer alone, or from an older Core.
 */
export type AnswerDetail = { text: string };

/**
 * When a deliverable was first delivered on its task (R-87 §3.2 rule 4): the first result that named the same item (a
 * report by its identity and version, a PR or release by its link, an answer by its words), as Core keeps the task's
 * results. Absent from an older Core.
 */
export type DeliveredSince = { since?: string };

/** Who a record says did it (R-87): an Agent as Core recorded it then; null where no record says, never guessed. */
export type RecordedActor = { agentId: string; name: string; kind?: string } | null;

/**
 * A pull request a card's task links (R-38 §2.6, github/installed.rs), as Core last read it. `installed` is true
 * only once Core kept GitHub's compare saying its merge commit is in the release this Core runs, false once it kept
 * that it is not; null otherwise: not merged, its merge commit not read, no compare kept, a repository without the
 * release's commit, or a Core that runs no release. A milestone or version never decides it.
 */
export type RequestPull = {
  number: number;
  title: string | null;
  url: string;
  repository: string;
  state: "open" | "draft" | "closed" | "merged" | "unknown";
  mergedAt: string | null;
  installed: boolean | null;
  /** What Core keeps of delivering it, while neither merged nor closed (YN-274); absent from an older Core. */
  delivery?: PullDelivery;
};

/**
 * What Core knows of delivering an open PR (github/pull_stage.rs, YN-274), from its own records: the head it last read
 * and when (`observedAt`, not GitHub's updated_at); whether that read is old (`stale`) or its last refresh failed
 * (`readFailed`, when `lastAttemptAt`); that head's checks only (`checks`, null when none was read for it); the newest
 * review of that head (`review`, null with none; `earlierReview`: reviews of the PR exist, none of this head); and its
 * newest merge entry (`mergeQueue`).
 */
export type PullDelivery = {
  headSha: string | null;
  observedAt: string | null;
  stale: boolean;
  readFailed: boolean;
  lastAttemptAt: string | null;
  checks: PullChecks | null;
  review: PullReview | null;
  earlierReview: boolean;
  mergeQueue: { state: string; reason?: string | null; blocker?: { code?: string; detail?: string } | null } | null;
};

/** A head's checks as GitHub reported them when Core last read the PR: their one state, and by name those not passing. */
export type PullChecks = {
  state: "success" | "failure" | "pending" | "cancelled" | "neutral" | "none" | "unknown";
  complete?: boolean;
  observedAt?: string;
  failed: string[];
  cancelled: string[];
  pending: string[];
  passed: number;
};

/** A review of the head: its status, conclusion and its findings still standing by priority ("P2": 1). */
export type PullReview = {
  reviewId: string;
  round?: number;
  status: string;
  conclusion?: string | null;
  findings: Record<string, number>;
  finishedAt?: string;
  /** Why a round chosen by a review order stopped without a report (YN-291): its last attempt's failure class and code. */
  stopped?: { class: string; code: string } | null;
};

/** One card a request went to (progress.rs): as Home shows it, and who answers for it now. */
export type RequestCard = {
  sectionId: number | null;
  key: string | null;
  title: string | null;
  live: boolean;
  /**
   * `progress` and `blocker` (R-38): what its lead or executor wrote on the task, at most 280 characters each (a
   * longer one ends in "…"), null when unset; absent from an older Core. `progressAt`: when the progress was last
   * written, as the task's activity keeps it; null without one or when no record says (unknown, never guessed).
   * `awaitsAcceptance` (R-86 ①): its result waits for the user with nobody to review it first, so the card has
   * delivered though the task is not done; Confirm done completes it. Absent from an older Core.
   */
  task: { id: string; status: string; archived: boolean; progress?: string | null; progressAt?: string | null; blocker?: string | null;
    /** Who wrote the progress (R-87 §3.2 rule 3): the actor of the activity that wrote it; null without such a record,
     * absent from an older Core. */
    progressBy?: RecordedActor;
    /** R-86: its result waits for the user's acceptance. */
    awaitsAcceptance?: boolean };
  responsible: { agentId: string; name: string; kind: "executor" | "lead" | "agent"; state: string } | null;
  /** The task's newest result (YN-208), or null without one; absent from an older Core. */
  result?: { id: string; status: string; reportedAt: string; reportedBy?: RecordedActor } | null;
  /** What the newest result that named deliverables named (YN-208), or null; absent from an older Core. `reportedBy`:
   * who reported that result (R-87), null where no record says; each item's `since`, when it was first delivered. */
  deliverables?: { resultId: string; reportedAt: string; reportedBy?: RecordedActor; items: (Deliverable & DeliveredSince)[] } | null;
  /** The pull requests its task links, by repository and number (R-38); absent from an older Core. */
  prs?: { items: RequestPull[] };
};

/** Core's line in the conversation (progress.rs): an Ask on one of its cards, or a card's task that ended. */
export type RequestLine =
  | { kind: "ask"; sectionId: number; key: string; title: string; state: "open" | "replied" | "resolved"; at: string; task: string; cardSectionId: number | null }
  | { kind: "done"; task: string; status: "done" | "cancelled" | "archived"; at: string | null; cardSectionId: number | null; title: string | null };

export type RequestReply = {
  n: number;
  text: string;
  textBlocks: TextBlock[] | null;
  /** The images the user attached (YN-134), by their IDs in the Project's images; none from an older Core. */
  images: string[];
  /** The files the user attached (YN-145); none from an older Core. */
  files: HomeFile[];
  at: string;
  messageId: string;
  /** Who it went to and how each message stands; each one's name now (R-45), none from an older Core. */
  deliveredTo: { agentId: string; delivery: Delivery; name?: string }[];
  /** The request it was opened as (YN-248 ③), when the user asked for it as one of its own; null or none otherwise. */
  splitTo?: SplitLink | null;
  /** The report version the user was reading as they wrote it (YN-269, R-82); null, or none from an older Core, without one. */
  about?: RequestAbout | null;
};

/**
 * A report version as a follow-up names it (YN-269): its identity on Home (`sectionId`) and the version on the user's
 * screen. What the page sends.
 */
export type ReportAbout = { sectionId: number; version: number };

/** The report version a follow-up was written beside, as Core kept it then: with that version's key and title. */
export type RequestAbout = ReportAbout & { key: string; title: string };

/**
 * One end of a follow-up's link (YN-248 ③, split.rs): the other request by number, the follow-up by its number in the
 * first, and when the second was opened.
 */
export type SplitLink = { n: number; followUp: number; at: string };

/**
 * One of the front desk's notes (progress.rs `notes`): its number and the user's follow-ups it answers (`replyTo`,
 * R-45), as its author named them; null, or none from an older Core, when it named none. `answerOnly`: the front desk
 * declared it answers them as questions alone (R-86 ③), so they took back nothing delivered; absent otherwise.
 */
export type RequestNote = {
  n?: number; note: string; by: RouteAgent; at: string; replyTo?: number[] | null; answerOnly?: boolean;
  /** Its whole answer under it (R-118), as only the request's page reads it; none for a note alone, or from an older Core. */
  detail?: ReplyDetail | null;
};

/** A point of a whole answer (R-118): its number as the user answers by it, its title, its verdict when it has one. */
export type ReplyPoint = { n: number; title: string; verdict?: "yes" | "later" | "no"; text: string };

/**
 * The Ask a whole answer links (R-118, detail.rs `shown`): its key and identity on Home, the round it was linked in
 * (`since`, which that Ask's line on the request's page carries as `at`), its title in that round and where that round
 * stands now. `reasked`: a newer round asks something else; `gone`: no longer kept on Home.
 */
export type ReplyAskLink = {
  key: string; sectionId: number; since: string; title: string;
  state: "open" | "replied" | "resolved" | "reasked" | "gone";
};

/**
 * A front desk note's whole answer (R-118, design v3 §2), as Core kept it: Markdown text (as written, cleaned when drawn),
 * numbered points by number, one display-only yuzuno-ui block (checked again when drawn, so typed as read) and the Ask
 * where the decision is made. Any part may be missing.
 */
export type ReplyDetail = { text?: string; points?: ReplyPoint[]; ui?: unknown; ask?: ReplyAskLink };

/** A request as the Project's page reads it (project_requests.rs `view`). */
export type ProjectRequest = {
  id: string;
  n: number;
  text: string;
  textBlocks: TextBlock[] | null;
  /** The images the user attached (YN-134), by their IDs in the Project's images; none from an older Core. */
  images: string[];
  /** The files the user attached (YN-145); none from an older Core. */
  files: HomeFile[];
  /** The front desk's title for it; null until it gives one. */
  title: string | null;
  createdAt: string;
  frontAgentId: string;
  messageId: string;
  delivery: Delivery;
  replies: RequestReply[];
  notes: RequestNote[];
  routes: RouteEvent[];
  cards: RequestCard[];
  /**
   * ended (YN-184): every card's task ended or awaits the user's acceptance (R-86 ①), and the user has not confirmed it
   * since; answered (YN-136): no card, the
   * front desk answered it in its note, nothing was said since, and not confirmed since; done: the user confirmed it,
   * and nothing changed after, or (R-124) Core closed it on its own, which `autoClosed` says.
   */
  state: "waiting" | "doing" | "ended" | "answered" | "done";
  /**
   * The user's newest confirmation (YN-184), or null; none from an older Core. Only ever the user's own: a request
   * closed on its own (R-124) keeps the one from an earlier round, if any, which says nothing of this round.
   */
  confirmedAt?: string | null;
  /**
   * How Core closed it on its own (R-124, closing.rs), with no Confirm done of the user's: done, and what was delivered
   * since they last accepted it needs nothing of theirs. Null otherwise; absent from an older Core.
   */
  autoClosed?: AutoClosed | null;
  /**
   * Its newest delivery (progress.rs `round`, YN-241 R-61), or null, which a confirmation names; and the user's
   * follow-up after it, by number, or null. While one stands after its newest delivery, the request is not the user's
   * to accept, whatever the front desk replied. None from an older Core.
   */
  deliveredAt?: string | null;
  reopenedBy?: number | null;
  /** What its newest delivery suggests the user may follow up (R-72), as Needs you lists it; null or none otherwise. */
  suggestedFollowUps?: SuggestedFollowUps | null;
  progress: { cards: number; ended: number };
  lines: RequestLine[];
  /** The proposal it was opened from (YN-237 ④): the request it was made under, and the Ask; null for the user's own. */
  from?: ProposalLink | null;
  /** The requests opened from proposals made under it (YN-237 ④), oldest first; none from an older Core. */
  proposals?: ProposalLink[];
  /** The follow-up it was opened from (YN-248 ③): the request and its follow-up's number; null or none otherwise. */
  splitFrom?: SplitLink | null;
};

/**
 * A request Core closed on its own (R-124): `at`, its newest delivery (progress.rs `round`), null where Core has none;
 * `kind`, a question answered as one ("answer") or the one setting it asked for, saved and read back ("setting"), with
 * the card's task (`task`) and as little of the setting as says which. The page says only that it closed on its own,
 * and when; the setting's version stays on its task.
 */
export type AutoClosed = {
  at: string | null;
  kind: "answer" | "setting";
  task?: string;
  setting?: { kind: string; version: number; template?: string };
};

/**
 * One end of a proposal's link (YN-237 ④): the other request by number, and the Ask the user answered "new" on, by its
 * key, its identity on Home and the version answered.
 */
export type ProposalLink = { n: number; key: string; sectionId: number | null; version: number | null; at: string };

/** The release this Core runs (R-38 §2.6): its manifest's id, version and full commit. */
export type InstalledRelease = { releaseId: string; version: string; gitSha: string };

export type RequestPage = {
  requests: ProjectRequest[];
  hasMore: boolean;
  /**
   * On the first page, the older requests Core keeps beside it (YN-237): each going on (a task not ended, or never
   * routed and waiting for the front desk) or routed to a task a live card is of, newest first. Not the page's own:
   * `hasMore` and the next page go by `requests`. Absent from an older Core.
   */
  kept?: ProjectRequest[];
  /** The release this Core runs; null for a source build, absent from an older Core. */
  installedRelease?: InstalledRelease | null;
  /**
   * How many PRs linked to the Project's tasks are merged and kept as not in that release; null without a release
   * or while any merged one is not known yet, absent from an older Core.
   */
  mergedAfterInstalled?: number | null;
  /** This Core takes a follow-up's report version (`about`, YN-269); absent from an older Core, which refuses it. */
  followUpAbout?: boolean;
};

const base = (projectId: string) => `/projects/${encodeURIComponent(projectId)}`;

export const readFrontDesk = (projectId: string, signal?: AbortSignal) =>
  api<FrontDesk>(`${base(projectId)}/front-desk`, { signal });

/** The user's choice of front desk, or none (`null`), against the version read. */
export const saveFrontDesk = (projectId: string, expectedVersion: number, agentId: string | null) =>
  api<FrontDesk>(`${base(projectId)}/front-desk`, { method: "PUT", body: JSON.stringify({ expectedVersion, agentId }) });

/** A request as Core gives it: a Core from before Home's images (YN-134) lists none, and one from before its files (YN-145) either. */
const shown = (request: ProjectRequest): ProjectRequest => ({
  ...request,
  images: request.images ?? [],
  files: request.files ?? [],
  replies: request.replies.map((reply) => ({ ...reply, images: reply.images ?? [], files: reply.files ?? [] })),
});

/** The Project's requests, newest first: the newest page, or those numbered below `before`; `limit` of them (Core's
 * own default, 20, without it). `kept` is always a list here; `keptPresent` says whether Core's answer had one, which a
 * Core from before YN-237 never sends (R-115: such a page says nothing of the older requests it leaves out). */
export const readRequests = (projectId: string, before?: number, signal?: AbortSignal, limit?: number) => {
  const query = new URLSearchParams();
  if (before) query.set("before", String(before));
  if (limit) query.set("limit", String(limit));
  const search = query.toString();
  return api<RequestPage>(`${base(projectId)}/requests${search ? `?${search}` : ""}`, { signal }).then((page) => ({
    ...page,
    requests: page.requests.map(shown),
    kept: (page.kept ?? []).map(shown),
    keptPresent: Array.isArray(page.kept),
  }));
};

/** Request R-n alone (R-70): the one request numbered below n + 1, so n itself, or null where the Project has no R-n. */
export const readRequest = (projectId: string, n: number, signal?: AbortSignal) =>
  readRequests(projectId, n + 1, signal, 1).then((page) => page.requests.find((request) => request.n === n) ?? null);

/**
 * A deliverable as a result named it when it was submitted (R-87 §3.3; collaboration_store/deliverables.rs): never read
 * again, so what the result said then, without where it stands now.
 */
export type NamedDeliverable =
  | { kind: "report"; title: string; note: string | null; key: string; version: number; sectionId: number }
  | { kind: "pr"; title: string; note: string | null; url: string; repository: string; number: number }
  | { kind: "release"; title: string; note: string | null; url: string; repository: string; tag: string }
  | { kind: "answer"; title: string | null; text: string; detail?: AnswerDetail | null };

/**
 * What a request's tasks said and delivered on the way (R-87 §3.3, project_requests/updates.rs), each by the task's key
 * and who the record says did it (`by`, null where it names no one), `seq` its activity record's, so entries one record
 * wrote are known as one:
 * - progress: a write of the task's progress (`status`: the task's status that record set too, if any);
 * - status: a version of its status card, with its lead as plain text;
 * - result: a result submitted, what it named (`deliverables`, null when it named none) and the status it set;
 * - state: the task became done or cancelled, or went on again after (`from`, `to`).
 */
export type RequestUpdate =
  | { kind: "progress"; task: string; seq: number; at: string; by: RecordedActor; text: string; status: string | null }
  | { kind: "status"; task: string; seq?: undefined; at: string; by: RecordedActor; sectionId: number; key: string; version: number; title: string;
      lead: string; asOf: string | null }
  | { kind: "result"; task: string; seq: number; at: string; by: RecordedActor; resultId: string | null; status: string | null;
      deliverables: NamedDeliverable[] | null }
  | { kind: "state"; task: string; seq: number; at: string; by: RecordedActor; from: string | null; to: string };

/** A request's updates, oldest first; `more`: each task and kind with older ones than shown, which its task keeps. */
export type RequestUpdates = { items: RequestUpdate[]; more: { task: string; kind: RequestUpdate["kind"] }[] };

/** Request R-n's updates (R-87 §3.3), read when its conversation is opened; an older Core has no such read (404). */
export const readRequestUpdates = (projectId: string, n: number, signal?: AbortSignal) =>
  api<RequestUpdates>(`${base(projectId)}/requests/${n}/updates`, { signal }).then((page) => ({
    items: Array.isArray(page?.items) ? page.items : [],
    more: Array.isArray(page?.more) ? page.more : [],
  }));

/**
 * The request Core answered a new request with (project_requests.rs `submit`), as the page reads it: only one whole
 * enough to draw a block from, and the one these words made; else none, and the page reads its requests for it.
 */
function answered(value: unknown, clientMessageId: string): ProjectRequest | null {
  const request = value as Partial<ProjectRequest> | null | undefined;
  if (!request || typeof request !== "object" || typeof request.n !== "number" || typeof request.id !== "string") return null;
  if (request.messageId !== clientMessageId || typeof request.text !== "string" || typeof request.createdAt !== "string") return null;
  const lists = [request.replies, request.notes, request.routes, request.cards, request.lines];
  if (!lists.every(Array.isArray) || typeof request.state !== "string" || typeof request.progress !== "object" || !request.progress) return null;
  return shown(request as ProjectRequest);
}

/** The user's confirmation that request R-n is done (YN-184): only the user's page sends it. */
/** `deliveredAt`: the request's newest delivery as the page showed it (R-61): Core confirms nothing when another one is
 * newest, so a window left on an earlier round never confirms a later one. Left out where the page has none from Core. */
export const confirmRequest = (projectId: string, n: number, workspaceId: string, deliveredAt?: string | null) =>
  post<{ request: ProjectRequest }>(`${base(projectId)}/requests/${n}/confirm`, deliveredAt === undefined ? { workspaceId } : { workspaceId, deliveredAt });

/** Whether a message's receipt says it reached its Agent. */
export const delivered = (delivery: Delivery) => delivery === "accepted" || delivery === "queued";

/**
 * What the user sent and Core has not answered yet, kept in this browser
 * across reloads under Home's outbox slot (`outboxKey`) for a new request,
 * or for a follow-up to request `n`: the same words again go with the same
 * client ID, so Core never keeps or sends them twice.
 */
type Outbound = {
  text: string; textBlocks?: TextBlock[]; images?: string[]; files?: HomeFile[]; about?: ReportAbout; clientMessageId: string; at: string;
};
const outbox = draftStore<Outbound>("yuzuno.project-talk-outbox.v1");

export const talkSlot = (workspaceId: string, projectId: string, request?: number) =>
  outboxKey(workspaceId, projectId, request ? `request:${request}` : "request");

/** The words sent in this slot whose delivery is not confirmed. */
export const pendingWords = (slot: string): Outbound | undefined => outbox.load()[slot];

/**
 * What the user says: the words, their pasted blocks, the images attached (YN-134) by their IDs, and the files (YN-145);
 * for a follow-up, the report version they were reading (`about`, YN-269), when the page sends one.
 */
export type Words = { text: string; textBlocks?: TextBlock[]; images?: string[]; files?: HomeFile[]; about?: ReportAbout };

const sameIds = (a?: readonly string[], b?: readonly string[]) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);

const sameBlocks = (a?: readonly TextBlock[] | null, b?: readonly TextBlock[] | null) =>
  JSON.stringify(a ?? []) === JSON.stringify(b ?? []);

const sameFileRefs = (a?: readonly HomeFile[], b?: readonly HomeFile[]) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);

/** Forgets the words kept in `slot`: Core keeps them now (its request or follow-up is listed), or the user discarded them. */
export const forgetWords = (slot: string) => outbox.save(slot, null);

/**
 * Sends the user's words: a new request (`request` absent) or a follow-up to
 * request `request`. The words the slot kept are sent again under their
 * client ID; other words are a new message. Once Core answers it keeps the
 * message, listed with how its delivery stands and sent again from there
 * (`resendKept`), and the slot is cleared; so is it when Core refused it
 * before keeping it. Without an answer the words stay in the slot. A new
 * request comes back as Core answered it (`request`), when whole (YN-226);
 * the client ID is in the slot before anything is sent (`pendingWords`).
 *
 * A follow-up's report version (`about`, YN-269) is part of what the slot
 * keeps: the same words again go as kept, with the version they first went
 * with or none, whatever the page would send now, so a send whose answer was
 * lost is never sent again as something else. Only an older Core's explicit
 * refusal of the field (`olderCoreAbout`), which kept and sent nothing, takes
 * it out of the slot: the same message then goes once more without it, under
 * the same client ID (`aboutDropped`).
 */
export async function sendWords(slot: string, projectId: string, workspaceId: string, words: Words, request?: number) {
  const kept = pendingWords(slot);
  const same = kept && kept.text === words.text && sameBlocks(kept.textBlocks, words.textBlocks) && sameIds(kept.images, words.images) &&
    sameFileRefs(kept.files, words.files);
  let record: Outbound = same
    ? kept
    : {
        text: words.text,
        ...(words.textBlocks?.length ? { textBlocks: words.textBlocks } : {}),
        ...(words.images?.length ? { images: words.images } : {}),
        ...(words.files?.length ? { files: words.files } : {}),
        ...(request && words.about ? { about: { sectionId: words.about.sectionId, version: words.about.version } } : {}),
        clientMessageId: randomId(),
        at: new Date().toISOString(),
      };
  outbox.save(slot, record);
  const settle = () => {
    if (pendingWords(slot)?.clientMessageId === record.clientMessageId) forgetWords(slot);
  };
  const path = request ? `${base(projectId)}/requests/${request}/replies` : `${base(projectId)}/requests`;
  type Answer = { receipt?: MessageReceipt; receipts?: MessageReceipt[]; request?: unknown; reply?: { n?: unknown } };
  const go = (value: Outbound) => post<Answer>(path, {
    workspaceId,
    text: value.text,
    ...(value.textBlocks ? { textBlocks: value.textBlocks } : {}),
    // Only with images, files or a report version: words without go to an older Core as before.
    ...(value.images?.length ? { images: value.images } : {}),
    ...(value.files?.length ? { files: value.files } : {}),
    ...(value.about ? { about: value.about } : {}),
    clientMessageId: value.clientMessageId,
  });
  try {
    let answer: Answer;
    let aboutDropped = false;
    try {
      answer = await go(record);
    } catch (error) {
      if (!record.about || !olderCoreAbout(error)) throw error;
      // An older Core refused the version as it read the body, keeping and sending nothing: the same follow-up, under
      // the same client ID, once more without it.
      const without: Outbound = { ...record };
      delete without.about;
      record = without;
      outbox.save(slot, record);
      aboutDropped = true;
      answer = await go(record);
    }
    settle();
    return {
      clientMessageId: record.clientMessageId,
      receipts: answer.receipts ?? (answer.receipt ? [answer.receipt] : []),
      request: request ? null : answered(answer.request, record.clientMessageId),
      reply: request && typeof answer.reply?.n === "number" ? answer.reply.n : null,
      aboutDropped,
    };
  } catch (error) {
    // Core says nothing was kept or sent: sending again is a new message.
    if (error instanceof HttpError && error.code === "message_not_submitted") settle();
    throw error;
  }
}

/**
 * Sends again, exactly as kept, a request or follow-up Core keeps whose
 * delivery is not confirmed: its own words and client ID, so Core finds it
 * and sends only what did not arrive.
 */
export function resendKept(
  projectId: string,
  workspaceId: string,
  kept: { text: string; textBlocks: TextBlock[] | null; images?: string[]; files?: HomeFile[]; about?: RequestAbout | null; messageId: string },
  request?: number,
) {
  const path = request ? `${base(projectId)}/requests/${request}/replies` : `${base(projectId)}/requests`;
  return post<unknown>(path, {
    workspaceId,
    text: kept.text,
    ...(kept.textBlocks ? { textBlocks: kept.textBlocks } : {}),
    ...(kept.images?.length ? { images: kept.images } : {}),
    ...(kept.files?.length ? { files: kept.files } : {}),
    // The version it was kept with (YN-269): Core finds it only as it was.
    ...(request && kept.about ? { about: { sectionId: kept.about.sectionId, version: kept.about.version } } : {}),
    clientMessageId: kept.messageId,
  });
}

/** Who takes a card on its reassignment (reassign.rs): an open member of the Project, or a new executor from a template. */
export type ReassignTo = { agentId: string } | { executor: { templateId: string } };

/** What a reassignment answers: the route it recorded, and the earlier executor's release, if there was one to make. */
export type Reassigned = { route: RouteEvent; released: { agentId: string; note: string } | null };

/**
 * The user's reassignment of a card (YN-86 §4.2, §4.3): Core dispatches the
 * card's task to its new responsible Agent first, then releases the earlier
 * executor (archiving first, never cut off). The same client ID again is the
 * same reassignment: a release that failed is made then.
 */
export const reassignCard = (projectId: string, sectionId: number, input: { workspaceId: string; to: ReassignTo; why?: string; clientRequestId: string }) =>
  post<Reassigned>(`${base(projectId)}/cards/${sectionId}/reassign`, input);
