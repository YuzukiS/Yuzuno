import { designationReply, type DesignationReplyId } from "../designation.ts";
import { changedSinceSeen } from "./brief-layout.ts";
import { runsText, visibleRuns } from "./card-face.ts";
import { sectionSummary } from "./card-summary.ts";
import { summaryOf } from "./report/report-model.ts";
import { deliveryOf, type BlockDelivery } from "./request-delivery.ts";
import { answerDetail } from "./request-updates.ts";
export { answerDetail };
import type {
  AnswerDetail, AutoClosed, DeliveredSince, Deliverable, Delivery, ProjectRequest, RecordedActor, ReplyAskLink, ReplyDetail, ReplyPoint, RequestCard, RequestLine, RequestNote,
  RequestPull, RequestReply, RouteAgent,
} from "./project-talk-api";
import type { Section } from "./types";

/**
 * A Project's page read by request (YN-212, R-20: "按请求归并", one task one
 * card). Pure facts joined from Core's two reads, the requests
 * (project_requests.rs `view`, progress.rs) and the Brief (home.rs): nothing
 * here is an Agent's words but a card's own title, and that only where it is
 * newer than every Core fact about the same task, so text written before a
 * reply never outranks the reply.
 *
 * - Every request is one block. Its first look is one latest fact and one
 *   action, then what its tasks delivered, each openable.
 * - Every task is one row with one card, under the lowest-numbered request
 *   routed to it (progress.rs `first_request`); another request it serves
 *   names it in one line and shares its fact and deliverables.
 * - Every live section bound to no request's task is the Project's own block:
 *   its open Asks each stand in Needs you, its cards in a group of their own
 *   (R-27), and neither counts as a request.
 */

/** Needs you, in progress, done (confirmed by the user, YN-184). */
export type BlockGroup = "needs" | "doing" | "done";

/**
 * The one action a block's first look offers: answer > send again > confirm done > follow up. Answer is offered
 * only by a block whose open Ask is shown under another request it joined; an Ask of its own is shown in it, to
 * answer there (W5, R-20 follow-up). Confirm done has Follow up beside it (R-30), for a delivery not done enough.
 */
export type BlockAction = "answer" | "resend" | "confirm" | "follow";

/** Who answers for a task now, as Core reads it (cards.rs `responsible`). */
export type Who = NonNullable<RequestCard["responsible"]>;

/**
 * A block's latest fact, the first of these that holds (the design's §3.2
 * table, rows 1–7): what Core knows outranks what an Agent wrote before it.
 */
export type BlockFact =
  /** 1. The user's words are not confirmed delivered. */
  | { kind: "unconfirmed" }
  /**
   * 2. A task of the block has an open Ask: the oldest, and how many more. `home` is null when it is one of the
   * block's own tasks, whose Asks the block shows; else the request whose block shows it (a joined task).
   */
  | { kind: "ask"; title: string; key: string; count: number; task: string; at: string; home: number | null }
  /** 3. The front desk answered it itself (YN-136): in `note`'s words, with its whole answer when it has one (R-118). */
  | { kind: "answered"; text: string; at: string; note: FollowUpNote | null }
  /** 4. Its tasks delivered, and no task going on wrote its card since. */
  | { kind: "result"; count: number; task: string; ended: boolean; at: string; going: number }
  /** 5. Every task ended with nothing to open. */
  | { kind: "ended"; task: string; status: string; at: string | null }
  /** 6. No task yet: the front desk's newest note, or delivered and being looked at. */
  | { kind: "waiting"; note: string | null; at: string }
  /** 7. In progress, the newest task's newest: the user's reply when newer than its card… */
  | {
      kind: "replied"; title: string; reply: string; who: Who | null; task: string; at: string; taken: boolean;
      /** Whether the reply reached its Agent, as its receipt says now (R-84 ②); absent where Core does not say. */
      delivery?: import("./types").ReplyDelivery["status"];
      /** A lead's designation Ask's reply (R-112 M9) by the id chosen and the user's words: said in Core's meaning,
       * never by `reply`, which quotes the lead's label for it. */
      designation?: { choice: DesignationReplyId; text: string | null };
    }
  /** …else its card's title, by who wrote it… */
  | { kind: "card"; title: string; who: Who | null; author: string; task: string; at: string; stale: boolean }
  /** …else whom it went to. */
  | { kind: "working"; who: Who | null; task: string; at: string };

/** One task: its one card, the cards it had before (folded), its Asks and what it delivered. */
export type TaskRow = {
  task: RequestCard["task"];
  /** The task's card on Home: its newest status or report that is no route's placeholder; null before its first. */
  card: Section | null;
  /** The task's other statuses and reports, newest first (before YN-212: a second status, a report sub-topic). */
  earlier: Section[];
  /** A route's placeholder (C3 `card.placeholder`), kept for its words only, never shown as a card. */
  placeholder: Section | null;
  /** The task's Asks, newest first. */
  asks: Section[];
  responsible: Who | null;
  deliverables: Deliverable[];
  /** The PRs its task links (R-38), as Core last read them; none from an older Core. */
  prs: RequestPull[];
  /** Its task's newest result, or null; null from an older Core. */
  result: NonNullable<RequestCard["result"]> | null;
  /**
   * Why a task that ended shows nothing delivered (YN-208): cancelled, its result named nothing, or it ended with no
   * result. Null while it goes on, once it delivered something, and from an older Core, which reads no deliverables.
   */
  nothing: "cancelled" | "noDeliverable" | "noResult" | null;
  /** Whether the card's version is older than the user's newest reply to one of the task's Asks, while it goes on. */
  cardBeforeReply: boolean;
  /** The request it is shown under: the lowest-numbered one routed to it. */
  home: number;
  /** The other requests it serves, which name it in one line. */
  alsoFor: number[];
  title: string;
};

export type DeliveredGroup = { task: string; title: string; items: Deliverable[] };

/** An open Ask of a task the block joined, shown under the request that task is shown under. */
export type AskedElsewhere = { home: number; key: string; title: string; count: number };

export type RequestBlock = {
  kind: "request";
  key: string;
  request: ProjectRequest;
  group: BlockGroup;
  fact: BlockFact;
  /** None once the user confirmed it done, and none for an Ask the block shows itself. */
  action: BlockAction | null;
  /**
   * The Asks of the tasks shown here, each once, oldest first (W5): an open one is shown in the block's first look,
   * answerable there, not behind Answer; the view keeps one the user answered in this visit where it was.
   */
  asks: Section[];
  /** Open Asks of tasks it joined, shown in the block of the request they are under. */
  askedElsewhere: AskedElsewhere | null;
  /** What its tasks' newest results delivered, newest result first, each task once. */
  delivered: DeliveredGroup[];
  /** The tasks shown here in full. */
  tasks: TaskRow[];
  /** The tasks it joined that are shown under another request. */
  joined: TaskRow[];
  /** A card or Ask of its tasks changed since the user marked it seen. */
  unread: boolean;
  /** Its newest activity (ms): the order within a group, and when its head says it last changed (R-55). */
  last: number;
  /** Its status label (R-38 §2.3). */
  state: BlockState;
  /**
   * Its progress: the bar of its own tasks' outcomes, else its own task's progress, else none (R-38 §2.2, §3). A task
   * it only joined has its progress under the request it is shown under, never here too (YN-249).
   */
  now: BlockNow;
  /** The one real next step, or none (R-38 §2.3). */
  next: BlockNext | null;
  /** What it has and still lacks, by outcome; only with a bar. */
  details: BlockDetails | null;
  /**
   * What Yuzuno knows of delivering its own tasks' PRs (YN-274, R-88): each PR once, its current head's checks, review
   * and merge entry, or whether it merged and is installed; none without such a PR. Its bar says only what the tasks'
   * Agents marked done.
   */
  delivery: BlockDelivery | null;
  /** With no Plan to name its outcomes, the bar Core draws from its own tasks and PRs (YN-237 ③); none otherwise. */
  track: (BlockNow & { kind: "bar" }) | null;
  /**
   * What its first look's evidence line counts (R-38 §2.2): its own tasks' PRs, by whether the release has them. A PR
   * of a task it joined is not known to be its own (YN-249).
   */
  evidence: BlockEvidence;
  /**
   * When its progress was written before later facts Core knows (R-38 §2.5); none otherwise. Its bar is dimmed then;
   * no line says so above it (YN-245, R-60 #3).
   */
  stale: BlockStale | null;
  /** Who wrote the card its bar is read from, and when (the newest, with several); none without a bar. */
  by: { author: string; at: string } | null;
  /**
   * The front desk's newest reply, shown in its first look (R-43): only with tasks and no progress (no bar, no
   * task's own progress), and newer than every card of its tasks; none otherwise. Without a task, its fact says it.
   */
  reply: { text: string; by: RouteAgent; at: string; note: FollowUpNote } | null;
  /** The user's follow-ups and what came of each (R-45 §3.1); none without one. */
  follow: BlockFollowUp | null;
  /** Its first look's lines (YN-237): what goes on now, what needs the user, its newest result. */
  look: BlockLook;
};

/** Who wrote or did what a line says (R-87): the Agent a record names; null where none does, never its owner or who
 * answers for its task now. */
export type Actor = { agentId: string; name: string } | null;

/**
 * What goes on in a request now (YN-237 ②, the design's "现在"), with when it was so: the newest of its own tasks' live
 * statuses (`status`: its lead, else its title, as of its asOf; `stale` past its validity; its page opens from the
 * line) and their own progress (`progress`, by when it was written); with neither, or once a result came after it (R-55,
 * design A §4: the result takes its place, it is under Details with its date), the block's fact (`fact`), as Core
 * states it. `text` is its first sentence; `body` all of its lead as plain text, which
 * the block's first look shows up to three lines (R-55 §4 rule 1). `undelivered`: its task goes on and has delivered no
 * result yet, which the line says as Core's fact after the author's words, never rewriting them (§4 rule 7). `by`: who
 * wrote it (R-87 §3.2 rule 3), the status version's author Core recorded, or the actor of the activity that wrote the
 * progress; null where no record says.
 */
export type LookNow =
  | { kind: "status"; text: string; body: string; at: string; stale: boolean; section: Section; task: string; undelivered: boolean; by: Actor }
  | { kind: "progress"; text: string; body: string; at: string | null; task: string; undelivered: boolean; by: Actor }
  | { kind: "fact" };

/**
 * One thing a delivery delivered other than a short answer (R-87 §3.2 rule 4): a report (`section` as Home has it at
 * the version delivered, else none; `version` the one delivered), a PR or a release (`item`). `before`: delivered
 * before the user's newest follow-up (a report's version written then, a PR or release first delivered then), or not;
 * null with no follow-up.
 */
export type DeliveryItem = { item: (Deliverable & DeliveredSince) | null; section: Section | null; title: string; version: number | null; before: boolean | null };

/**
 * A request's newest delivery (R-87 §3.2 rule 4, replacing R-55's "结果"): of what its own tasks' newest results
 * delivered and the reports they wrote that no result named, the newest that has a report or an answer, else the
 * newest; who reported it (`by`, null where no record says) and when. `round`: "this" when it came after the user's
 * newest follow-up (or with none), "before" when before it. `items`: its reports, PRs and releases in the order named;
 * `answer`: its short answer, `same` when its words are the reply on the card's own words, spaces aside, and its whole
 * answer (`detail`, R-134) unless that reply already shows the same one; `lead`: in this round, the lead of the report it
 * newly delivered, as plain text. `id`: the result that delivered it, so a newer delivery draws its own whole answer.
 *
 * `text`, `body`, `title`, `section` and `item` say it in one: its report first, then its answer, then what it named
 * first (a report's first sentence, else its title; an answer's words), as R-55's result line did.
 */
export type LookDelivery = {
  id: string;
  task: string;
  at: string;
  by: Actor;
  round: "this" | "before";
  items: DeliveryItem[];
  answer: { title: string | null; text: string; same: boolean; detail: AnswerDetail | null } | null;
  lead: string | null;
  text: string;
  body: string;
  title: string;
  section: Section | null;
  item: Deliverable | null;
};

/** An open Ask the user decides on (YN-237 ②, "需要你"): the oldest of its own tasks', how many, and (`home`) the
 * request it is shown under when it is a task it joined. */
export type LookAsk = { key: string; title: string; count: number; home: number | null; check?: true };

/**
 * How a request's line names what it asks (R-107): an Ask by its question; a check by its author's question, else
 * its report's title, never Core's default words (which are for a Home that predates checks, in English).
 */
export const askTitle = (s: Section) => (s.ask?.check ? s.check?.question ?? s.title : s.ask?.question || s.title);

/**
 * A task a request only joined (YN-249, R-64 follow-up #1): its key, its title and the request it is shown under,
 * whose block has its whole progress.
 */
export type LookSource = { task: string; title: string; home: number };

/**
 * A request's first look (YN-237 ②): each line one step from the whole of it. `later`: what Core knows that came after
 * the now line (PRs merged, results, tasks ended, the user's follow-ups), said after it, at most three kinds. `source`:
 * with no task of its own, the tasks it joined, each one step to the request that shows its progress (YN-249); none
 * with a task of its own, whose progress it shows (the tasks it joined are under its Details). `reply`: the project's
 * reply to the newest follow-up (R-87 §3.2 rule 2), the newest note whose replyTo names it; none without.
 */
export type BlockLook = { now: LookNow; later: StaleFact[]; ask: LookAsk | null; delivery: LookDelivery | null; reply: FollowUpNote | null; source: LookSource[] };

/**
 * A request's status label (R-38 §2.3), the first of these that holds: done (the user confirmed it); its words'
 * delivery refused (deliveryFailed) or not confirmed; an open Ask of its own tasks (decide); settled, and followed up
 * after its newest delivery, its turn not the user's until something new is delivered (followUp, R-61; from a Core
 * that does not say so, while the newest follow-up is not answered yet, R-45 §3.3); settled and waiting for the
 * user's confirmation (accept); a task going on that waits for a condition (condition); one its team works on now
 * (team); else going on (going); no task yet (frontDesk).
 */
export type BlockState =
  "done" | "deliveryFailed" | "unconfirmed" | "decide" | "check" | "followUp" | "accept" | "condition" | "team" | "going" | "frontDesk";

/**
 * One outcome on a request's bar (R-38 §3): a step of the Plan its task's card names as `summary.progress`. Its text
 * before the first " — " is its name, the rest its detail. Its state is its author's (YN-274, R-88), only ever moved
 * forward by what Core knows: merged, when every PR it names is exactly one PR its task links and each is merged;
 * available, when each of those is also in the release (Core kept the commit ancestry); else done, doing, blocked or
 * todo as its author marked it, with what is known of each PR in `facts` (the lead's rule on YN-227, comment 12387).
 * A PR not merged yet is said by the block's delivery line, never by its steps. `asking`: its task has an open Ask, on
 * its first step not done.
 */
export type Segment = {
  id: string;
  task: string;
  name: string;
  detail: string | null;
  state: "available" | "done" | "merged" | "doing" | "blocked" | "todo";
  /** What is known of each PR it names, in its order. */
  facts: PullFact[];
  asking: boolean;
  /** A step of its author's Plan: not begun, it is planned, said so (R-55 §4 rule 7); Core's bar has none. */
  plan?: true;
};

/**
 * A PR a step names, as Core knows it: the one its task links by that number, with whether it merged and is in the
 * release (installed); or none (unlinked); or more than one, of other repositories (ambiguous).
 */
export type PullFact =
  | { number: number; kind: "linked"; pr: RequestPull }
  | { number: number; kind: "unlinked" | "ambiguous" };

/**
 * A block's progress. bar: its outcomes, `done` of `total` done (available, merged or done, whatever kind of work),
 * and apart from that how many are `available` (in the release, by commit) and how many `merged` and not known to be
 * installed. progress: no Plan, the first sentence of its task's own progress.
 */
export type BlockNow =
  | { kind: "bar"; done: number; total: number; available: number; merged: number; segments: Segment[] }
  | { kind: "progress"; text: string; task: string }
  | null;

/** The one real next step (R-38 §2.3): never a planned step of the user's, nor a guess. */
export type BlockNext =
  /** The open Ask its first look shows. */
  | { kind: "ask" }
  /** The user confirms it done, or follows up. */
  | { kind: "accept" }
  /** A task it joined has an open Ask, shown under request `home`. */
  | { kind: "elsewhere"; task: string; home: number; title: string }
  /** What a task going on waits for, as its blocker says. */
  | { kind: "condition"; text: string; task: string }
  /** The first step in progress, and who answers for its task. */
  | { kind: "step"; text: string; task: string; who: Who | null };

export type DetailItem = { task: string; name: string; detail: string | null; state: Segment["state"]; facts: PullFact[]; plan?: true };
/**
 * One hand-off its lead planned after the outcomes (R-38 §2.2): a step not done of the Plan its task's card names as
 * `summary.relay`, by task when several tasks have one. A plan, never a to-do: a step of the user's is words here.
 */
export type RelayStep = { task: string; text: string; state: PlanStep["state"] };
export type BlockDetails = { got: DetailItem[]; left: DetailItem[]; relay: RelayStep[] };

export type BlockEvidence = {
  /** Merged and in the release (Core kept the commit ancestry). */
  installed: RequestPull[];
  /** Merged, not known to be in the release. */
  pending: RequestPull[];
  /** Open or draft. */
  open: RequestPull[];
  /** Its tasks' Asks the user answered. The conversation is counted once, in the block's foot (R-45 §3.3). */
  answered: number;
};

/** A later fact Core knows than the progress (R-38 §2.5), at most three kinds. */
export type StaleFact =
  | { kind: "merged"; prs: number[] }
  | { kind: "result"; task: string }
  | { kind: "ended"; task: string }
  | { kind: "followUp"; count: number };
export type BlockStale = { at: string; facts: StaleFact[]; expired: boolean };

/** Who a follow-up went to (R-45 §3.1): by ID, with its name as Core says it, when it does; said only in a tip (§3.2). */
export type FollowUpTo = { agentId: string; name: string | null };

/**
 * A note of the front desk's as a follow-up reads it: its place among the request's notes (from 1), as Core lists them;
 * the follow-ups it names; and its whole answer (R-118), none for a note alone.
 */
export type FollowUpNote = { n: number; note: string; by: RouteAgent; at: string; replyTo?: number[] | null; detail?: ReplyDetail | null };

/** `note` of `request` as a follow-up reads it (FollowUpNote), at its place among the request's notes. */
export const followUpNote = (request: ProjectRequest, note: RequestNote): FollowUpNote => ({
  n: request.notes.indexOf(note) + 1, note: note.note, by: note.by, at: note.at, replyTo: note.replyTo ?? null, detail: note.detail ?? null,
});

/**
 * What came of one of the user's follow-ups (R-45 §3.1), the first of these that holds:
 * - answered: a note names it in its `replyTo` (the newest such note);
 * - unsent: none of its messages is known to have reached its Agent (`failed`: one was refused);
 * - waiting: none of these, its Agents named.
 * Only a note's replyTo answers it (R-87 §3.2 rule 1): a note naming none (an older Core's, or one written before
 * replyTo) answers no follow-up, whenever it came, and Core's lines, cards, reports, results and a task's progress never
 * do.
 */
export type FollowUpItem = {
  n: number;
  text: string;
  at: string;
  to: FollowUpTo[];
} & (
  | { state: "answered"; note: FollowUpNote }
  | { state: "unsent"; failed: boolean }
  | { state: "waiting" }
);

/** The lines a jump to follow-up `item` marks with it (R-45 §3.4): the note that answers it; none while it waits. */
export const followMarks = (item: FollowUpItem): string[] => (item.state === "answered" ? [`note:${item.note.n}`] : []);

/** A request's follow-ups (R-45 §3.1): each, oldest first; the newest; how many are answered and how many wait. */
export type BlockFollowUp = { latest: FollowUpItem; items: FollowUpItem[]; answered: number; waiting: number };

/**
 * Every live section bound to no task a request has: the lead's overview, standing statuses, their Asks. It is no
 * request (R-27 §2): its open Asks stand in Needs you each on its own, its cards in the page's Project cards group.
 */
export type ProjectBlock = {
  kind: "project";
  key: "project";
  sections: Section[];
  /** Its Asks, oldest first: an open one stands in Needs you, answerable there (W5). */
  asks: Section[];
  unread: boolean;
  last: number;
};

const time = (iso: string | null | undefined) => {
  const at = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(at) ? at : 0;
};

/** As project-talk-api.ts `delivered`, which this pure module does not import (it reaches the network). */
const reached = (delivery: Delivery) => delivery === "accepted" || delivery === "queued";

const ended = (status: string) => status === "done" || status === "cancelled";
/** A card that delivered: its task ended, or its result waits for the user's acceptance with nobody to review it first (R-86 ①). */
const handedOver = (task: { status: string; awaitsAcceptance?: boolean }) => ended(task.status) || task.awaitsAcceptance === true;

/** A follow-up's Agents as Core names them; an older Core names only their IDs. */
const toOf = (reply: RequestReply): FollowUpTo[] =>
  reply.deliveredTo.map((d) => ({ agentId: d.agentId, name: d.name || null }));

/**
 * The user's follow-ups to `request` and what came of each (R-45 §3.1), by the rules of `FollowUpItem`; null without
 * one. Only a note's own `replyTo` answers a follow-up: never its time, and never a card, a report, a result, a
 * task's progress or Core's lines.
 */
/**
 * The front desk's note that replies to follow-up `m` of `request` (R-87 §3.2 rule 2): of the notes whose replyTo names
 * it, the newest; none else. A note's time never makes it a reply.
 */
export function replyOf(request: ProjectRequest, m: number): FollowUpNote | null {
  let newest: FollowUpNote | null = null;
  request.notes.forEach((note, index) => {
    if (!Array.isArray(note.replyTo) || !note.replyTo.includes(m)) return;
    if (!newest || time(note.at) >= time(newest.at))
      newest = { n: index + 1, note: note.note, by: note.by, at: note.at, replyTo: note.replyTo, detail: note.detail ?? null };
  });
  return newest;
}

export function followUpsOf(request: ProjectRequest): BlockFollowUp | null {
  const replies = [...request.replies].sort((a, b) => a.n - b.n);
  if (!replies.length) return null;
  const items = replies.map((reply): FollowUpItem => {
    const base = { n: reply.n, text: reply.text, at: reply.at, to: toOf(reply) };
    const answer = replyOf(request, reply.n);
    if (answer) return { ...base, state: "answered", note: answer };
    if (!reply.deliveredTo.some((d) => reached(d.delivery)))
      return { ...base, state: "unsent", failed: reply.deliveredTo.some((d) => d.delivery === "rejected") };
    return { ...base, state: "waiting" };
  });
  return {
    latest: items.at(-1)!,
    items,
    answered: items.filter((item) => item.state === "answered").length,
    waiting: items.filter((item) => item.state === "waiting").length,
  };
}

/**
 * The front desk's note a request's first look says (R-45 §3.3): its newest before the user's first follow-up, so
 * that what came after is said once, by the follow-ups; with no follow-up, its newest.
 */
function noteBefore(request: ProjectRequest) {
  if (!request.replies.length) return request.notes.at(-1) ?? null;
  const first = Math.min(...request.replies.map((reply) => time(reply.at)));
  return request.notes.filter((note) => time(note.at) < first).at(-1) ?? null;
}

const taskOf = (section: Section) => section.card?.task.id ?? null;

/** A route's placeholder card, as Core marks it (YN-212 C3); an older Core marks none and shows it as a card. */
export const isPlaceholder = (section: Section) => section.card?.placeholder === true;

/**
 * An Agent's name where its task's key is said already (R-55, design A §4 rule 2): an executor is named `{task} · {its
 * label}` (Core's executor_templates.rs), so the label alone; any other name as it is.
 */
export const withoutTask = (name: string, task: string) => (name.startsWith(`${task} · `) && name.length > task.length + 3 ? name.slice(task.length + 3) : name);

/** Who wrote a card's version (YN-212 C1), else its owner, as an older Core says. */
export const authorOf = (section: Section) => section.author?.name || section.owner.name;

/**
 * The sections a task's rows read: each section once by its identity on Home, the live one before its history
 * entries, then the newest; an entry without an identity (an older Core) by its key.
 */
function unique(sections: readonly Section[]) {
  const kept = new Map<string, Section>();
  for (const section of sections) {
    const id = section.id === undefined ? `k:${section.key}` : `i:${section.id}`;
    const had = kept.get(id);
    if (!had || (had.history && !section.history) || (had.history === section.history && section.version > had.version)) kept.set(id, section);
  }
  return [...kept.values()];
}

const newestFirst = (a: Section, b: Section) => Number(a.history) - Number(b.history) || time(b.updatedAt) - time(a.updatedAt);

/** An Ask the user has not answered, live; or a report's check of its version (R-107), which asks as one. */
export const openAsk = (section: Section) => !section.history && section.ask?.state === "open";

/** A report's check of its own version (R-107), which its task's Asks hold beside the report as its card. */
const checking = (section: Section) => section.kind === "report" && !!section.ask?.check && !section.history && section.ask.state !== "resolved";

/** The live report among `sections` that the decision `ask` is on (R-107), if it is one of them. */
export function decidedReport(sections: readonly Section[], ask: Section): Section | undefined {
  const about = ask.kind === "ask" ? ask.ask?.about?.key : undefined;
  return about ? sections.find((s) => s.key === about && s.kind === "report" && !s.history) : undefined;
}

/**
 * Asks as Home draws them (R-107 §2.5): a decision on a report one of `reports` is, in that report's card with the other
 * decisions on it, where the first of them stands; any other Ask, and a report's check, as itself.
 */
export function askUnits(asks: readonly Section[], reports: readonly Section[]): { lead: Section; decisions: Section[] }[] {
  const units: { lead: Section; decisions: Section[] }[] = [];
  const byReport = new Map<string, { lead: Section; decisions: Section[] }>();
  for (const ask of asks) {
    const report = decidedReport(reports, ask);
    if (!report) {
      units.push({ lead: ask, decisions: [] });
      continue;
    }
    const unit = byReport.get(report.key);
    if (unit) unit.decisions.push(ask);
    else {
      const made = { lead: report, decisions: [ask] };
      byReport.set(report.key, made);
      units.push(made);
    }
  }
  return units;
}

/** A deck's cards as Home draws them (R-107): each once, a report with decisions on it where the first of them stands. */
export function deckUnits(sections: readonly Section[]) {
  const units = askUnits(sections, sections);
  const decided = new Set(units.filter((unit) => unit.decisions.length).map((unit) => unit.lead.key));
  return units.filter((unit) => unit.decisions.length || !decided.has(unit.lead.key));
}

/**
 * Asks in the order they were put, oldest first: by Home's identity, which a new section gets in turn and a new
 * version keeps, so an answer moves none of them; an older Core's, without one, by when it was last written.
 */
const asked = (a: Section, b: Section) =>
  a.id !== undefined && b.id !== undefined ? a.id - b.id : time(a.updatedAt) - time(b.updatedAt);

function rowsOf(requests: readonly ProjectRequest[], sections: readonly Section[]) {
  const all = unique(sections);
  const rows = new Map<string, TaskRow>();
  // Oldest request first: the first to name a task is the one it is shown under (Core's `first_request`).
  for (const request of [...requests].sort((a, b) => a.n - b.n)) {
    for (const routed of request.cards) {
      const id = routed.task.id;
      const row = rows.get(id);
      if (row) {
        if (row.home !== request.n && !row.alsoFor.includes(request.n)) row.alsoFor.push(request.n);
        continue;
      }
      const bound = all.filter((s) => taskOf(s) === id);
      // Removed and resolved entries are no card of the task; an archived or seen report still is (YN-195).
      const cards = bound
        .filter((s) => s.kind !== "ask" && s.historyReason !== "removed")
        .sort(newestFirst);
      const placeholder = cards.find(isPlaceholder) ?? null;
      const real = cards.filter((s) => !isPlaceholder(s));
      // A report asking for a check of its version is one of them too (R-107), as well as its card.
      const asks = bound.filter((s) => s.kind === "ask" || checking(s)).sort(newestFirst);
      const card = real[0] ?? null;
      const replied = Math.max(0, ...asks.map((a) => time(a.ask?.repliedAt)));
      rows.set(id, {
        task: routed.task,
        card,
        earlier: real.slice(1),
        placeholder,
        asks,
        responsible: routed.responsible,
        deliverables: routed.deliverables?.items ?? [],
        prs: routed.prs?.items ?? [],
        result: routed.result ?? null,
        nothing: nothingDelivered(routed),
        cardBeforeReply: !!card && !ended(routed.task.status) && replied > time(card.updatedAt),
        home: request.n,
        alsoFor: [],
        title: card?.title || routed.title || placeholder?.title || id,
      });
    }
  }
  return rows;
}

/** Why an ended task delivered nothing (`TaskRow.nothing`), as the request's card said it before YN-212. */
function nothingDelivered(card: RequestCard): TaskRow["nothing"] {
  const over = card.task.archived || ended(card.task.status);
  if (card.deliverables === undefined || card.deliverables?.items.length || !over) return null;
  return card.task.status === "cancelled" ? "cancelled" : card.result ? "noDeliverable" : "noResult";
}

/** The newest of what the user replied and what the card says, for one task going on (§3.2 row 7). */
function progressOf(row: TaskRow, request: ProjectRequest): { fact: BlockFact; at: number } {
  const replied = row.asks
    .filter((a) => a.ask && a.ask.state !== "open" && a.ask.repliedAt)
    .sort((a, b) => time(b.ask?.repliedAt) - time(a.ask?.repliedAt))[0];
  const repliedAt = time(replied?.ask?.repliedAt);
  const cardAt = time(row.card?.updatedAt);
  if (replied?.ask && repliedAt >= cardAt) {
    return {
      fact: {
        kind: "replied",
        title: askTitle(replied),
        reply: replied.ask.replyText ?? "",
        who: row.responsible,
        task: row.task.id,
        at: replied.ask.repliedAt!,
        taken: replied.ask.state === "resolved",
        ...(replied.ask.state === "replied" && replied.ask.delivery ? { delivery: replied.ask.delivery.status } : {}),
        ...(designationReply(replied.ask) ? { designation: designationReply(replied.ask)! } : {}),
      },
      at: repliedAt,
    };
  }
  if (row.card) {
    return {
      fact: {
        kind: "card",
        title: row.card.title,
        who: row.responsible,
        author: authorOf(row.card),
        task: row.task.id,
        at: row.card.updatedAt,
        stale: !!row.card.status?.stale,
      },
      at: cardAt,
    };
  }
  const routed = request.routes.filter((r) => r.task === row.task.id).map((r) => time(r.at));
  const at = Math.max(time(request.createdAt), ...routed);
  return { fact: { kind: "working", who: row.responsible, task: row.task.id, at: new Date(at).toISOString() }, at };
}

/** The open Asks of `rows`, oldest first, each with its row. */
const openAsks = (rows: readonly TaskRow[]) =>
  rows.flatMap((row) => row.asks.filter(openAsk).map((ask) => ({ ask, row }))).sort((a, b) => asked(a.ask, b.ask));

/**
 * The block's latest fact and its one action (§3.2), from its tasks (shown here or joined) and what they delivered.
 * An open Ask of its own tasks is shown in the block (W5): no action leads to it.
 */
function factOf(request: ProjectRequest, rows: readonly TaskRow[], delivered: readonly DeliveredGroup[]): { fact: BlockFact; action: BlockAction | null } {
  if (!reached(request.delivery)) return { fact: { kind: "unconfirmed" }, action: "resend" };
  const own = openAsks(rows.filter((row) => row.home === request.n));
  const open = own.length ? own : openAsks(rows);
  if (open.length) {
    const { ask, row } = open[0];
    const home = own.length ? null : row.home;
    return {
      fact: { kind: "ask", title: askTitle(ask), key: ask.key, count: open.length, task: row.task.id, at: ask.updatedAt, home },
      action: home === null ? null : "answer",
    };
  }
  // What came after the user's first follow-up is said by the follow-ups (R-45 §3.3), not again here.
  const note = noteBefore(request) ?? request.notes.at(-1);
  // Answered with no card, and done (R-124): its answer is still what the project said, whether the user confirmed it
  // or Core closed it on its own; no task ended, so no line says one did.
  if (request.state === "answered" || (request.state === "done" && !request.cards.length && note))
    return { fact: { kind: "answered", text: note?.note ?? "", at: note?.at ?? request.createdAt, note: note ? followUpNote(request, note) : null }, action: "confirm" };
  const going = rows.filter((row) => !handedOver(row.task) && !row.task.archived);
  const finished = request.state === "ended" || request.state === "done";
  if (delivered.length) {
    const newest = delivered[0];
    const routed = request.cards.find((c) => c.task.id === newest.task);
    const at = routed?.deliverables?.reportedAt ?? request.createdAt;
    // A result is the newest fact unless a task still going on wrote its card after it.
    if (!going.some((row) => row.card && time(row.card.updatedAt) > time(at))) {
      return {
        fact: {
          kind: "result",
          count: delivered.reduce((n, d) => n + d.items.length, 0),
          task: newest.task,
          ended: !!routed && handedOver(routed.task),
          at,
          going: going.length,
        },
        action: request.state === "ended" ? "confirm" : "follow",
      };
    }
  }
  if (finished) {
    const line = request.lines.filter((l) => l.kind === "done").at(-1);
    const row = rows.find((r) => r.task.id === line?.task) ?? rows[0];
    return {
      fact: { kind: "ended", task: row?.task.id ?? "", status: line?.kind === "done" ? line.status : row?.task.status ?? "done", at: line?.at ?? null },
      action: request.state === "ended" ? "confirm" : "follow",
    };
  }
  if (!rows.length) return { fact: { kind: "waiting", note: note?.note ?? null, at: note?.at ?? request.createdAt }, action: "follow" };
  let best: { fact: BlockFact; at: number } | null = null;
  for (const row of going.length ? going : rows) {
    const candidate = progressOf(row, request);
    if (!best || candidate.at > best.at) best = candidate;
  }
  return { fact: best!.fact, action: "follow" };
}

/**
 * Needs you only for what is the user's to do here (R-38 §2.4): an open Ask of its own tasks, words not delivered,
 * or a settled request to confirm. An Ask of a task it joined counts under the request that task is shown under.
 */
const groupOf = (request: ProjectRequest, fact: BlockFact, state: BlockState): BlockGroup => {
  if (request.state === "done") return "done";
  // Its turn is not the user's while their follow-up waits for an answer (R-45 §3.3).
  if (state === "followUp") return "doing";
  if ((fact.kind === "ask" && fact.home === null) || fact.kind === "unconfirmed" || request.state === "ended" || request.state === "answered")
    return "needs";
  return "doing";
};

type PlanStep = { id: string; text: string; state: "todo" | "doing" | "done" | "blocked"; prs: number[] };
const STEP_STATES = new Set(["todo", "doing", "done", "blocked"]);
type Body = { elements?: Record<string, { type?: unknown; props?: Record<string, unknown> }> } | null | undefined;

/** The steps of the Plan `id` of a section's body, as its author wrote them; none when it is no Plan. */
function stepsOf(section: Section, id: string): PlanStep[] {
  const node = (section.body as Body)?.elements?.[id];
  if (node?.type !== "Plan" || !Array.isArray(node.props?.steps)) return [];
  return (node.props.steps as Record<string, unknown>[]).flatMap((step) =>
    step && typeof step.id === "string" && typeof step.text === "string" && STEP_STATES.has(step.state as string)
      ? [{ id: step.id, text: step.text, state: step.state as PlanStep["state"],
          prs: Array.isArray(step.prs) ? [...new Set((step.prs as unknown[]).filter((n): n is number => Number.isInteger(n)))] : [] }]
      : []);
}

/**
 * A task's progress card (R-38 §2.3): of its live cards and Asks, the newest whose summary names a Plan as its
 * progress, with that Plan's steps; null with none. An Ask is shown as it always is: only where the steps come from
 * changes.
 */
export function progressCard(row: TaskRow): { section: Section; steps: PlanStep[] } | null {
  const candidates = [row.card, ...row.earlier, ...row.asks].filter((s): s is Section => !!s && !s.history);
  let best: { section: Section; steps: PlanStep[] } | null = null;
  for (const section of candidates) {
    const named = summaryOf(section)?.progress;
    const steps = named ? stepsOf(section, named) : [];
    if (steps.length && (!best || time(section.updatedAt) > time(best.section.updatedAt))) best = { section, steps };
  }
  return best;
}

/**
 * A task's planned relay (R-38 §2.2): of its live cards and Asks, the newest whose summary names a Plan as its relay,
 * that Plan's steps not done; none without one. Only what its lead wrote there: nothing is read from words or events.
 */
function relayOf(row: TaskRow): PlanStep[] {
  const candidates = [row.card, ...row.earlier, ...row.asks].filter((s): s is Section => !!s && !s.history);
  let best: { section: Section; steps: PlanStep[] } | null = null;
  for (const section of candidates) {
    const named = summaryOf(section)?.relay;
    const steps = named ? stepsOf(section, named) : [];
    if (steps.length && (!best || time(section.updatedAt) > time(best.section.updatedAt))) best = { section, steps };
  }
  return best?.steps.filter((step) => step.state !== "done") ?? [];
}

/** A step's text as its name and, after the first " — ", its detail. */
function split(text: string) {
  const at = text.indexOf(" — ");
  return at < 0 ? { name: text.trim(), detail: null } : { name: text.slice(0, at).trim(), detail: text.slice(at + 3).trim() || null };
}

/** What is known of each PR a step names, by number among those its task links (R-38, the lead's rule). */
function factsOf(step: PlanStep, linked: readonly RequestPull[]): PullFact[] {
  return step.prs.map((number) => {
    const matches = linked.filter((pr) => pr.number === number);
    return matches.length === 1 ? { number, kind: "linked", pr: matches[0] } : { number, kind: matches.length ? "ambiguous" : "unlinked" };
  });
}

/**
 * A step's state (YN-274, R-88): its author's, moved only forward by what Core knows of the PRs it names. When each PR
 * it names is one PR its task links and each is merged: available, each also in the release (by commit); else merged.
 * Otherwise as its author marked it, whatever an open PR says: several outcomes delivered by one PR are each as done
 * as their author says, and that PR's checks, review and merge are the block's delivery line (`deliveryOf`), once.
 */
function stepState(marked: PlanStep["state"], facts: readonly PullFact[]): Segment["state"] {
  const prs = facts.flatMap((fact) => (fact.kind === "linked" ? [fact.pr] : []));
  if (!facts.length || prs.length !== facts.length || !prs.every((pr) => pr.state === "merged")) return marked;
  return prs.every((pr) => pr.installed === true) ? "available" : "merged";
}

const TEAM_STATES = new Set(["queued", "starting", "running", "delivering"]);
const going = (row: TaskRow) => !handedOver(row.task) && !row.task.archived;
const shortOf = (row: TaskRow) => row.card?.card?.task.shortName || row.task.id;

/** The bar of `rows`' outcomes (R-38 §3), their steps in order, named by task when several tasks have one. */
function barOf(rows: readonly TaskRow[]): { now: BlockNow & { kind: "bar" }; sources: Section[] } | null {
  const planned = rows.flatMap((row) => {
    const card = progressCard(row);
    return card ? [{ row, card }] : [];
  });
  if (!planned.length) return null;
  const several = planned.length > 1;
  const segments: Segment[] = planned.flatMap(({ row, card }) => {
    let asking = row.asks.some(openAsk);
    return card.steps.map((step) => {
      const { name, detail } = split(step.text);
      const facts = factsOf(step, row.prs);
      const state = stepState(step.state, facts);
      const ask = asking && step.state !== "done";
      if (ask) asking = false;
      return { id: `${row.task.id}:${step.id}`, task: row.task.id, name: several ? `${shortOf(row)} · ${name}` : name, detail, state,
        facts, asking: ask, plan: true as const };
    });
  });
  const count = (...states: Segment["state"][]) => segments.filter((s) => states.includes(s.state)).length;
  return {
    now: { kind: "bar", done: count("available", "merged", "done"), total: segments.length, available: count("available"), merged: count("merged"),
      segments },
    sources: planned.map(({ card }) => card.section),
  };
}

/** A PR's segment state, by what Core knows of it (YN-237 ③): in the release, merged, open or a draft. */
function pullState(pr: RequestPull): Segment["state"] | null {
  if (pr.state === "merged") return pr.installed === true ? "available" : "merged";
  if (pr.state === "open") return "doing";
  if (pr.state === "draft") return "todo";
  return null;
}

/** A task's segment state by its own record, when it links no PR: done, waiting on a condition, going on, not begun. */
function taskState(row: TaskRow): Segment["state"] | null {
  if (row.task.status === "cancelled") return null;
  if (row.task.status === "done") return "done";
  if (row.task.blocker || row.task.status === "blocked") return "blocked";
  return row.task.status === "todo" ? "todo" : "doing";
}

/**
 * The bar Core draws for a request none of whose tasks names a Plan (YN-237 ③, "进度条由 Core 按任务、PR、发布和安装记录画
 * 出"): one segment per PR a task links (its title, by what Core knows of it, closed ones left out), and one per task
 * linking none (its short name, by its own record); none with fewer than two, where a bar says no more than its line.
 */
function trackOf(rows: readonly TaskRow[]): (BlockNow & { kind: "bar" }) | null {
  if (rows.some((row) => progressCard(row))) return null;
  const several = rows.length > 1;
  const segments: Segment[] = rows.flatMap((row): Segment[] => {
    const prs = row.prs.flatMap((pr) => {
      const state = pullState(pr);
      return state ? [{ pr, state }] : [];
    });
    if (prs.length)
      return prs.map(({ pr, state }) => ({ id: `${row.task.id}:#${pr.number}`, task: row.task.id,
        name: `${several ? `${shortOf(row)} · ` : ""}#${pr.number}${pr.title ? ` ${pr.title}` : ""}`, detail: null, state,
        facts: [{ number: pr.number, kind: "linked" as const, pr }], asking: false }));
    const state = taskState(row);
    return state ? [{ id: row.task.id, task: row.task.id, name: row.card?.card?.task.shortName || row.title, detail: null, state, facts: [],
      asking: row.asks.some(openAsk) }] : [];
  });
  if (segments.length < 2) return null;
  const count = (...states: Segment["state"][]) => segments.filter((s) => states.includes(s.state)).length;
  return { kind: "bar", done: count("available", "merged", "done"), total: segments.length, available: count("available"), merged: count("merged"),
    segments };
}

/** One cell of a drawn bar: a segment, or (more than `BAR_CELLS` of them) a run of adjacent ones of one state. */
export type BarCell = { key: string; state: Segment["state"]; segments: Segment[] };

/**
 * Most cells a bar draws one per outcome (R-38 §3): a Plan's own most steps, which at five a row (R-64) is six rows.
 * Past it (several tasks' Plans together), adjacent outcomes of one state share a cell.
 */
export const BAR_CELLS = 30;

/** Most cells in one row of a bar (R-64): past it the cells go on in the next row, each as wide as above. */
export const BAR_ROW = 5;

/** How many columns a bar of `cells` cells draws: one per cell up to BAR_ROW, else BAR_ROW, in as many rows as it takes. */
export function barColumns(cells: number): number {
  return Math.max(1, Math.min(cells, BAR_ROW));
}

/** The cells a bar draws: one per segment, or past BAR_CELLS, adjacent segments of one state (and not asking) merged. */
export function barCells(segments: readonly Segment[], most = BAR_CELLS): BarCell[] {
  if (segments.length <= most) return segments.map((segment) => ({ key: segment.id, state: segment.state, segments: [segment] }));
  const cells: BarCell[] = [];
  for (const segment of segments) {
    const last = cells.at(-1);
    if (last && last.state === segment.state && !segment.asking && !last.segments.some((s) => s.asking)) last.segments.push(segment);
    else cells.push({ key: segment.id, state: segment.state, segments: [segment] });
  }
  return cells;
}

/**
 * The step a bar's line under it names (R-113 §2.1): of its author's Plan, the first step in progress in plan order,
 * `more` the others in progress; with none in progress, the first waiting on a condition, `more` the others waiting.
 * None for a Plan only planned or all done, and none for the bar Core draws from PRs and tasks, whose open PRs the
 * delivery line says and whose tasks going on the work line does. Plan order, never the newest update: the line keeps
 * its words as progress is written.
 */
export type BarNow = { segment: Segment; state: "doing" | "blocked"; more: number } | null;

export function barNow(now: BlockNow & { kind: "bar" }): BarNow {
  const planned = now.segments.filter((segment) => segment.plan);
  for (const state of ["doing", "blocked"] as const) {
    const on = planned.filter((segment) => segment.state === state);
    if (on.length) return { segment: on[0], state, more: on.length - 1 };
  }
  return null;
}

/** The block's status label (R-38 §2.3), from its own tasks (`own`) and those it joined. */
function stateOf(request: ProjectRequest, own: readonly TaskRow[], joined: readonly TaskRow[], follow: BlockFollowUp | null): BlockState {
  if (request.state === "done") return "done";
  if (request.delivery === "rejected") return "deliveryFailed";
  if (!reached(request.delivery)) return "unconfirmed";
  // Only checks of a report's version (R-107): said as such, apart from a decision.
  const mine = openAsks(own);
  if (mine.length) return mine.every(({ ask }) => ask.ask?.check) ? "check" : "decide";
  if (request.state === "ended" || request.state === "answered") {
    // Followed up after its newest delivery (R-61): what came before is taken back until something new is delivered;
    // the front desk's reply delivers nothing. Core says so; an older Core, only while that follow-up waits (R-45 §3.3).
    if (request.reopenedBy !== undefined) return request.reopenedBy === null ? "accept" : "followUp";
    const latest = follow?.latest.state;
    return latest === "waiting" || latest === "unsent" ? "followUp" : "accept";
  }
  const rows = [...own, ...joined];
  if (!rows.length) return "frontDesk";
  const on = rows.filter(going);
  if (on.some((row) => row.task.blocker)) return "condition";
  if (on.some((row) => row.responsible && (row.responsible.kind !== "executor" || TEAM_STATES.has(row.responsible.state)))) return "team";
  return "going";
}

/** The recorded conditions that account for all unfinished work on a passive request. */
export function passiveConditions(block: RequestBlock): Extract<BlockNext, { kind: "condition" }>[] {
  if (block.state !== "condition" || block.next?.kind !== "condition" || block.group === "needs" ||
      (block.follow && block.follow.latest.state !== "answered")) return [];
  const active = [...block.tasks, ...block.joined].filter(going);
  const conditions: Extract<BlockNext, { kind: "condition" }>[] = [];
  for (const { task } of active) {
    const text = task.blocker?.trim();
    if (!text) return [];
    if (!conditions.some((condition) => condition.text === text)) {
      conditions.push({ kind: "condition", text, task: task.id });
    }
  }
  return conditions;
}

/** The one real next step (R-38 §2.3), the first of these that holds. */
function nextOf(state: BlockState, own: readonly TaskRow[], joined: readonly TaskRow[], segments: readonly Segment[]): BlockNext | null {
  if (state === "decide" || state === "check") return { kind: "ask" };
  if (state === "accept") return { kind: "accept" };
  // The follow-up zone says whom its follow-up waits for (R-45 §3.3).
  if (state === "done" || state === "unconfirmed" || state === "deliveryFailed" || state === "followUp") return null;
  const elsewhere = openAsks(joined)[0];
  if (elsewhere)
    return { kind: "elsewhere", task: elsewhere.row.task.id, home: elsewhere.row.home, title: askTitle(elsewhere.ask) };
  const rows = [...own, ...joined];
  const waiting = rows.find((row) => going(row) && row.task.blocker);
  if (state === "condition" && waiting) return { kind: "condition", text: waiting.task.blocker!, task: waiting.task.id };
  const step = segments.find((segment) => segment.state === "doing");
  if (step) return { kind: "step", text: step.name, task: step.task, who: rows.find((row) => row.task.id === step.task)?.responsible ?? null };
  return null;
}

const DONE_STATES = new Set<Segment["state"]>(["available", "done", "merged"]);

/** Each PR once, by repository and number, as its evidence counts it. */
function evidenceOf(rows: readonly TaskRow[]): BlockEvidence {
  const seen = new Map<string, RequestPull>();
  for (const pr of rows.flatMap((row) => row.prs)) seen.set(`${pr.repository}#${pr.number}`, pr);
  const all = [...seen.values()];
  return {
    installed: all.filter((pr) => pr.state === "merged" && pr.installed === true),
    pending: all.filter((pr) => pr.state === "merged" && pr.installed !== true),
    open: all.filter((pr) => pr.state === "open" || pr.state === "draft"),
    answered: rows.flatMap((row) => row.asks).filter((a) => a.kind === "ask" && a.ask && a.ask.state !== "open").length,
  };
}

/**
 * Whether the progress was written before later facts Core knows (R-38 §2.5): PRs merged, results reported, tasks
 * ended and the user's follow-ups after it was written, at most three kinds. `written` is when: for a bar, the newest
 * card it was read from, `expired` when such a card is a status past its validity; for a task's own progress, when
 * the task's activity says it was written. None when that is not known.
 */
function staleOf(request: ProjectRequest, rows: readonly TaskRow[], written: string | null | undefined, expired: boolean): BlockStale | null {
  const at = time(written);
  if (!written || !at) return null;
  const facts: StaleFact[] = [];
  const merged = [...new Set(rows.flatMap((row) => row.prs).filter((pr) => pr.state === "merged" && time(pr.mergedAt) > at).map((pr) => pr.number))];
  if (merged.length) facts.push({ kind: "merged", prs: merged });
  for (const row of rows) if (row.result && time(row.result.reportedAt) > at) facts.push({ kind: "result", task: row.task.id });
  for (const line of request.lines) if (line.kind === "done" && time(line.at) > at) facts.push({ kind: "ended", task: line.task });
  const followUps = request.replies.filter((reply) => time(reply.at) > at).length;
  if (followUps) facts.push({ kind: "followUp", count: followUps });
  const kinds = [...new Set(facts.map((fact) => fact.kind))].slice(0, 3);
  const kept = facts.filter((fact) => kinds.includes(fact.kind));
  return kept.length || expired ? { at: written, facts: kept, expired } : null;
}

/**
 * The task whose own progress a block shows (R-38 §2.3): of those going on, else of all, the one whose progress was
 * written last; one with no known time counts as older than any known, ties kept in order.
 */
function progressRow(rows: readonly TaskRow[]): TaskRow | undefined {
  const written = rows.filter((row) => splitLead(row.task.progress)?.head);
  const pool = written.some(going) ? written.filter(going) : written;
  return pool.reduce<TaskRow | undefined>((best, row) => (!best || time(row.task.progressAt) > time(best.task.progressAt) ? row : best), undefined);
}

/** `rows`' planned relays in their order, each step named by its task when several tasks plan one. */
function relayed(rows: readonly TaskRow[]): RelayStep[] {
  const planned = rows.map((row) => ({ row, steps: relayOf(row) })).filter(({ steps }) => steps.length);
  return planned.flatMap(({ row, steps }) =>
    steps.map((step) => ({ task: row.task.id, text: planned.length > 1 ? `${shortOf(row)} · ${step.text}` : step.text, state: step.state })));
}

/**
 * A block's progress parts (R-38 §2): from its own tasks only (YN-249). A task several requests share has its Plan,
 * its bar, its count, its next step and its PRs under the request it is shown under, once: which of its steps or PRs
 * another request it serves is owed is not known, so that request says none of them, only where they are
 * (`BlockLook.source`). Its front desk's reply (R-43) reads the tasks it went to, its own else those it joined.
 */
function requestProgress(request: ProjectRequest, own: readonly TaskRow[], joined: readonly TaskRow[], follow: BlockFollowUp | null) {
  const rows = own;
  const bar = barOf(rows);
  const state = stateOf(request, own, joined, follow);
  let now: BlockNow = bar?.now ?? null;
  const written = bar ? undefined : progressRow(rows);
  if (!now && written) now = { kind: "progress", text: splitLead(written.task.progress)!.head, task: written.task.id };
  const segments = bar?.now.segments ?? [];
  const newest = bar?.sources.reduce((a, b) => (time(b.updatedAt) > time(a.updatedAt) ? b : a));
  // R-43's reply is from before the user's first follow-up; what came after is the follow-up zone's (R-45 §3.3).
  const note = noteBefore(request);
  const told = own.length ? own : joined;
  const reply =
    !now && told.length && note?.note.trim() && told.every((row) => !row.card || time(row.card.updatedAt) < time(note.at))
      ? { text: note.note.trim(), by: note.by, at: note.at, note: followUpNote(request, note) }
      : null;
  return {
    by: newest ? { author: authorOf(newest), at: newest.updatedAt } : null,
    reply,
    state,
    now,
    next: nextOf(state, own, joined, segments),
    details: bar
      ? {
          got: segments.filter((s) => DONE_STATES.has(s.state)).map(({ task, name, detail, state, facts }) => ({ task, name, detail, state, facts })),
          left: segments.filter((s) => !DONE_STATES.has(s.state)).map(({ task, name, detail, state, facts, plan }) => ({ task, name, detail, state, facts,
            ...(plan ? { plan } : {}) })),
          relay: relayed(rows),
        }
      : null,
    evidence: evidenceOf(rows),
    delivery: deliveryOf(rows.flatMap((row) => row.prs)),
    stale: bar
      ? staleOf(request, rows, newest?.updatedAt, bar.sources.some((section) => !!section.status?.stale))
      : written
        ? staleOf(request, rows, written.task.progressAt, false)
        : null,
    follow,
  };
}

/** Markdown as one line of plain text: its first sentence (splitLead), else all of it. */
const lineOf = (markdown: string | null | undefined) => splitLead(markdown)?.head ?? null;

/** Markdown as plain text, its runs' words in one paragraph (R-55: a lead written into the request as it is). */
const plainOf = (markdown: string | null | undefined) => (markdown ? runsText(visibleRuns(markdown)).replace(/\s+/g, " ").trim() : "");

/** A report's line: its conclusion's first sentence, else its title. Home's Needs you says a request's result by it too. */
export const reportLine = (section: Section) => lineOf(sectionSummary(section)) || section.title;

/** A card's lead whole, as plain text, else its title (R-55, design A §4 rule 1). */
const leadOf = (section: Section) => plainOf(sectionSummary(section)) || section.title;

/**
 * The version a delivered report opens at (YN-208), wherever it is opened from: the version its result named while
 * Home keeps it (live, or in History with a newer one current), the current one once that version was replaced, none
 * once the report is gone (its task opens instead).
 */
export const reportOpens = (item: Deliverable & { kind: "report" }): number | null =>
  item.state === "replaced" ? item.currentVersion : item.state === "gone" ? null : item.version;

/**
 * The section a delivered report is, as Home has it: by its identity and version, else by its key and version; the
 * current one only once the version named was replaced. While that version is still read (in History), never another
 * (R-55): the result says and opens the version delivered.
 */
function deliveredSection(item: Deliverable & { kind: "report" }, sections: readonly Section[]): Section | null {
  const version = reportOpens(item);
  return version === null ? null
    : sections.find((s) => s.id === item.sectionId && s.version === version)
      ?? sections.find((s) => s.key === item.key && s.version === version)
      ?? null;
}

/** A recorded actor as a line names it (R-87): its Agent and name; none without both. */
const actorOf = (recorded: RecordedActor | undefined): Actor =>
  recorded && recorded.agentId && recorded.name ? { agentId: recorded.agentId, name: recorded.name } : null;

/** Who wrote a card's version as Core recorded it (R-87): never its owner taken in its place, nor on an older Core. */
export const writerOf = (section: Section): Actor =>
  section.authorKnown === true && section.author ? { agentId: section.author.agentId, name: section.author.name } : null;

/** Whether two texts are the same words, spaces aside (R-87 §5: only the same words, never alike ones). */
export const sameWords = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.replace(/\s+/g, "") === b.replace(/\s+/g, "");

/**
 * A request's newest delivery (`LookDelivery`): of what its own tasks' newest results delivered, and the reports they
 * wrote that no result named, the newest with a report or an answer (what the user reads), else the newest. Each item
 * is said delivered before the newest follow-up or new (R-87 §3.2 rule 4): a report by when the version delivered was
 * written, a PR or release by when it was first delivered (`since`). Its short answer is said as the same as the
 * project's reply only in the same words.
 */
function deliveredOf(own: readonly TaskRow[], request: ProjectRequest, sections: readonly Section[], follow: BlockFollowUp | null,
  reply: FollowUpNote | null): LookDelivery | null {
  type Found = { id: string; task: string; at: string; by: Actor; items: (Deliverable & DeliveredSince)[]; report: Section | null; read: boolean };
  const found: Found[] = [];
  const named = new Set<string>();
  const ids = new Set(own.map((row) => row.task.id));
  for (const card of request.cards) {
    if (!ids.has(card.task.id) || !card.deliverables?.items.length) continue;
    const items = card.deliverables.items;
    for (const d of items) if (d.kind === "report") named.add(`${d.sectionId}:${d.version}`);
    found.push({ id: `result:${card.deliverables.resultId}`, task: card.task.id, at: card.deliverables.reportedAt, by: actorOf(card.deliverables.reportedBy),
      items, report: null,
      read: items.some((d) => d.kind === "report" || d.kind === "answer") });
  }
  for (const row of own) {
    for (const report of [row.card, ...row.earlier].filter((s): s is Section => s?.kind === "report")) {
      if (named.has(`${report.id}:${report.version}`)) continue;
      found.push({ id: `report:${report.id}:${report.version}`, task: row.task.id, at: report.updatedAt, by: writerOf(report), items: [], report, read: true });
    }
  }
  const pool = found.some((one) => one.read) ? found.filter((one) => one.read) : found;
  const newest = pool.reduce<Found | null>((best, one) => (!best || time(one.at) > time(best.at) ? one : best), null);
  if (!newest) return null;
  const asked = follow ? time(follow.latest.at) : null;
  const before = (at: string | null | undefined) => (asked === null ? null : time(at) <= asked);
  const items: DeliveryItem[] = newest.report
    ? [{ item: null, section: newest.report, title: newest.report.title, version: newest.report.version, before: before(newest.report.updatedAt) }]
    : newest.items.filter((d) => d.kind !== "answer").map((d) => {
        if (d.kind !== "report") return { item: d, section: null, title: d.title, version: null, before: before(d.since ?? newest.at) };
        const section = deliveredSection(d, sections);
        const written = section && section.version === d.version ? section.updatedAt : d.since ?? newest.at;
        return { item: d, section, title: section?.title ?? d.title, version: d.version, before: before(written) };
      });
  const round = asked !== null && time(newest.at) <= asked ? "before" : "this";
  const said = newest.items.find((d): d is Extract<Deliverable, { kind: "answer" }> => d.kind === "answer");
  const fresh = round === "this" ? items.find((one) => one.section && one.before !== true) : undefined;
  // As R-55's result line said it: its report first, then its answer, then what it named first.
  const first = newest.report ? null : newest.items.find((d) => d.kind === "report") ?? said ?? newest.items[0];
  const section = newest.report ?? (first?.kind === "report" ? deliveredSection(first, sections) : null);
  const text = section ? reportLine(section) : first?.kind === "answer" ? first.text : first?.title || "";
  const same = !!said && sameWords(said.text, reply?.note);
  return {
    id: newest.id,
    task: newest.task,
    at: newest.at,
    by: newest.by,
    round,
    items,
    answer: said ? { title: said.title, text: said.text, same, detail: answerDetail(said.detail, same ? reply : null) } : null,
    lead: fresh?.section ? plainOf(sectionSummary(fresh.section)) || null : null,
    text,
    body: section ? leadOf(section) : text,
    title: section?.title ?? first?.title ?? newest.task,
    section,
    item: section ? null : first ?? null,
  };
}

/** What goes on now (`LookNow`): the newest of its own tasks' live statuses and own progress, those going on first. */
function nowOf(own: readonly TaskRow[]): LookNow {
  const rows = own.some(going) ? own.filter(going) : own;
  let best: { now: LookNow; at: number } | null = null;
  for (const row of rows) {
    // Core's fact after the author's words (R-55 §4 rule 7): going on, and no result of its task yet.
    const undelivered = going(row) && !row.result && !row.deliverables.length;
    const status = [row.card, ...row.earlier].find((s) => s?.kind === "status" && !s.history);
    if (status) {
      const at = status.status?.asOf ?? status.updatedAt;
      const text = lineOf(sectionSummary(status)) || status.title;
      if (!best || time(at) > best.at)
        best = { now: { kind: "status", text, body: leadOf(status), at, stale: !!status.status?.stale, section: status, task: row.task.id, undelivered,
          by: writerOf(status) }, at: time(at) };
    }
    const progress = splitLead(row.task.progress)?.head;
    if (progress) {
      const at = row.task.progressAt ?? null;
      // A progress with no known time counts as older than any known one (progressRow).
      if (!best || time(at) > best.at)
        best = { now: { kind: "progress", text: progress, body: plainOf(row.task.progress), at, task: row.task.id, undelivered,
          by: actorOf(row.task.progressBy) }, at: time(at) };
    }
  }
  return best?.now ?? { kind: "fact" };
}

/** A request's first look (YN-237 ②): `BlockLook`, from its own tasks, else (none of its own) those it joined. */
function lookOf(request: ProjectRequest, own: readonly TaskRow[], joined: readonly TaskRow[], sections: readonly Section[],
  follow: BlockFollowUp | null): BlockLook {
  const rows = own.length ? own : joined;
  const reply = follow?.latest.state === "answered" ? follow.latest.note : null;
  const delivery = deliveredOf(rows, request, sections, follow, reply);
  // A delivery after what was said to go on takes its place (R-55, design A §4): the older status or progress is under
  // Details with its date, never said beside the delivery as if it were still so.
  const said = nowOf(rows);
  const now: LookNow = said.kind !== "fact" && delivery && time(delivery.at) >= time(said.at) ? { kind: "fact" } : said;
  const at = now.kind === "fact" ? null : now.at;
  const later = at ? staleOf(request, rows, at, false)?.facts ?? [] : [];
  const mine = openAsks(own);
  const open = mine.length ? mine : openAsks(joined);
  const ask = open.length
    ? { key: open[0].ask.key, title: askTitle(open[0].ask), count: open.length, home: mine.length ? null : open[0].row.home,
        ...(open[0].ask.ask?.check ? { check: true as const } : {}) }
    : null;
  const source = own.length ? [] : joined.map((row) => ({ task: row.task.id, title: row.title, home: row.home }));
  return { now, later, ask, delivery, reply, source };
}

/**
 * How request R-n closed on its own (R-124), as Core says it, only while it is done that way: null for one the user
 * confirmed, and from an older Core, which never sends it. `at` is null where Core gives no time.
 */
export function autoClosedOf(request: Pick<ProjectRequest, "state" | "autoClosed">): AutoClosed | null {
  const closed = request.autoClosed;
  if (request.state !== "done" || !closed || typeof closed !== "object") return null;
  return { ...closed, at: typeof closed.at === "string" && closed.at ? closed.at : null };
}

/** Within Needs you: an Ask first, then words not delivered, then what waits for a confirmation. */
const RANK: Record<BlockFact["kind"], number> = {
  ask: 0, unconfirmed: 1, result: 2, answered: 2, ended: 3, replied: 4, card: 4, working: 4, waiting: 4,
};
const ORDER: Record<BlockGroup, number> = { needs: 0, doing: 1, done: 2 };

/**
 * The page's blocks (YN-212 §2–3): each request once, in three groups (needs
 * you, in progress, done), and the Project's own block for every live section
 * bound to no request's task, or null without any. Within Needs you: what to
 * answer first, then the newest; in the other groups the newest first.
 */
export function pageBlocks(requests: readonly ProjectRequest[], sections: readonly Section[]): { blocks: RequestBlock[]; project: ProjectBlock | null } {
  const rows = rowsOf(requests, sections);
  const all = unique(sections);
  const blocks: RequestBlock[] = [];
  for (const request of requests) {
    const mine = [...new Set(request.cards.map((c) => c.task.id))].map((id) => rows.get(id)!);
    const delivered = request.cards
      .filter((c) => c.deliverables?.items.length)
      .filter((c, index, all) => all.findIndex((other) => other.task.id === c.task.id) === index)
      .sort((a, b) => time(b.deliverables?.reportedAt) - time(a.deliverables?.reportedAt))
      .map((c) => ({ task: c.task.id, title: rows.get(c.task.id)?.title ?? c.task.id, items: c.deliverables!.items }));
    const { fact, action } = factOf(request, mine, delivered);
    const own = mine.flatMap((row) => [row.card, ...row.asks]).filter((s): s is Section => !!s && !s.history);
    const tasks = mine.filter((row) => row.home === request.n);
    const joined = mine.filter((row) => row.home !== request.n);
    const elsewhere = openAsks(joined);
    const follow = followUpsOf(request);
    const progress = requestProgress(request, tasks, joined, follow);
    const group = groupOf(request, fact, progress.state);
    blocks.push({
      kind: "request",
      key: `r${request.n}`,
      request,
      group,
      fact,
      // Followed up (R-61): nothing to confirm until something new is delivered, only more to say.
      action: group === "done" ? null : progress.state === "followUp" && action === "confirm" ? "follow" : action,
      asks: tasks.flatMap((row) => row.asks).sort(asked),
      askedElsewhere: elsewhere.length
        ? { home: elsewhere[0].row.home, key: elsewhere[0].ask.key, title: askTitle(elsewhere[0].ask), count: elsewhere.length }
        : null,
      delivered,
      tasks,
      joined,
      unread: own.some(changedSinceSeen),
      ...progress,
      look: lookOf(request, tasks, joined, all, follow),
      track: trackOf(tasks),
      last: Math.max(
        time(request.createdAt),
        ...own.map((s) => time(s.updatedAt)),
        ...request.lines.map((l) => time(l.at)),
        ...request.notes.map((n) => time(n.at)),
        ...request.replies.map((r) => time(r.at)),
        // What its tasks said or delivered since (R-55: the head's time is its last change).
        ...tasks.map((row) => time(row.task.progressAt)),
        ...request.cards.map((c) => time(c.deliverables?.reportedAt)),
      ),
    });
  }
  const taken = new Set(rows.keys());
  // A lead's proposal (YN-237 ④) is asked in the request it was made under, whatever task it is bound to (if any): one
  // bound to none is that request's, not the Project's, open, answered or resolved (review 4d93b1ad): its asks, where
  // the block draws it up front while it is the user's to decide, else as an Answered line under Details, once. Open,
  // the request is in Needs you whatever its own state; one the user confirmed done stays done (its state, its
  // confirmation), only listed in Needs you until they decide. Its request not on the page, it stays the Project's.
  const proposed = new Map<string, number>();
  for (const s of all) {
    const n = s.kind === "ask" ? s.ask?.proposal?.request : undefined;
    const block = n === undefined ? undefined : blocks.find((b) => b.request.n === n);
    if (!block || taken.has(taskOf(s) ?? "")) continue;
    proposed.set(s.key, n!);
    block.asks = [...block.asks, s].sort(asked);
    if (!openAsk(s)) continue;
    block.look = { ...block.look, ask: block.look.ask && block.look.ask.home === null
      ? { ...block.look.ask, count: block.look.ask.count + 1 }
      : { key: s.key, title: s.ask?.question || s.title, count: 1, home: null } };
    block.group = "needs";
    block.next = { kind: "ask" };
    if (block.request.state === "done") continue;
    block.state = "decide";
    if (block.action === "follow") block.action = null;
  }
  blocks.sort((a, b) =>
    ORDER[a.group] - ORDER[b.group] ||
    (a.group === "needs" ? RANK[a.fact.kind] - RANK[b.fact.kind] : 0) ||
    b.last - a.last ||
    b.request.n - a.request.n);
  // A report a request's task delivered is that request's (YN-237 ①): its result line opens it, so the Project's own
  // block never shows it again, whatever task it is bound to.
  const delivered = new Set(requests.flatMap((r) => r.cards.flatMap((c) => c.deliverables?.items ?? []))
    .flatMap((d) => (d.kind === "report" ? [`i:${d.sectionId}`, `k:${d.key}`] : [])));
  const deliveredHere = (s: Section) => s.kind === "report" && (s.id !== undefined ? delivered.has(`i:${s.id}`) : delivered.has(`k:${s.key}`));
  const rest = all.filter((s) => !s.history && !isPlaceholder(s) && !taken.has(taskOf(s) ?? "") && !deliveredHere(s) && !proposed.has(s.key));
  // A report asking for a check (R-107) is one of its Asks, drawn as one, never a second time among its cards.
  const asks = rest.filter((s) => s.kind === "ask" || checking(s)).sort(asked);
  const project: ProjectBlock | null = rest.length
    ? {
        kind: "project",
        key: "project",
        sections: rest.filter((s) => s.kind !== "ask" && !checking(s)),
        asks,
        unread: rest.some(changedSinceSeen),
        last: Math.max(0, ...rest.map((s) => time(s.updatedAt))),
      }
    : null;
  return { blocks, project };
}

/**
 * How many requests each group has: the group heads, "Requests N" and "n need you". The Project's own block is no
 * request (R-27 §3.7): the page counts its Asks on their own.
 */
export function blockCounts(blocks: readonly RequestBlock[]) {
  const counts: Record<BlockGroup, number> = { needs: 0, doing: 0, done: 0 };
  for (const block of blocks) counts[block.group] += 1;
  return counts;
}

/** Whether `key` is an open Ask shown up front: the Project's own, in Needs you, which a jump lands on opening nothing.
 * A request's open Ask is in its unfolded block (YN-237 ②): a jump to it opens the block. */
export function askUpFront(key: string, _blocks: readonly RequestBlock[], project: ProjectBlock | null) {
  return (project?.asks ?? []).some((ask) => ask.key === key && openAsk(ask));
}

/** The block a section is shown in (a card link, a jump to an Ask): its task's home request's, else the Project's. */
export function blockOfSection(key: string, blocks: readonly RequestBlock[], project: ProjectBlock | null): string | null {
  for (const block of blocks) {
    for (const row of block.tasks) {
      if ([row.card, row.placeholder, ...row.earlier, ...row.asks].some((s) => s?.key === key)) return block.key;
    }
    // A report its tasks delivered is in its delivery (YN-237 ①), shown unfolded; a lead's proposal is asked in it (YN-237 ④).
    if (block.look.delivery?.items.some((one) => one.section?.key === key) || block.asks.some((s) => s.key === key)) return block.key;
  }
  if (project && [...project.sections, ...project.asks].some((s) => s.key === key)) return project.key;
  return null;
}

/**
 * The lead's card across requests (R-27 §3.1, YN-237 ①): of the Project's own cards, those bound to no task and
 * written by a lead (any, when the project names none) still open, the newest status, stale or not; null with none.
 * The first of two written at the same time. It no longer leads the page (R-70): it is a card under Other like the
 * rest, and only the tasks it names as common items (`commonTasks`) are read from it, so a request waiting on one
 * points to it.
 */
export function projectLine(cards: readonly Section[], editors: readonly string[] | null): Section | null {
  // A lead's current word: by an open Agent (one closed keeps no line up to date; its card stays a card).
  const ours = cards.filter((section) => !section.card && !section.history && section.owner.state !== "closed" && section.owner.state !== "deleted"
    && (!editors || editors.includes(section.owner.agentId)));
  return ours.filter((section) => section.kind === "status")
    .reduce<Section | null>((best, section) => (best && time(section.updatedAt) <= time(best.updatedAt) ? best : section), null);
}

/**
 * A card's lead split into the banner's heading and the rest (R-27 §3.2): a bold opening is the heading; else its
 * first sentence (to 。！？!? or a full stop and a space); else all of it. The heading is plain text, the rest Markdown
 * as written; null without a lead (the banner then heads with the card's title).
 */
export function splitLead(lead: string | null | undefined): { head: string; rest: string | null } | null {
  const text = lead?.trim();
  if (!text) return null;
  const plain = (markdown: string) => runsText(visibleRuns(markdown)).replace(/\s+/g, " ").trim();
  const bold = /^\*\*([\s\S]+?)\*\*/.exec(text);
  const end = bold ? null : /[。！？!?]|\.(?=\s)/.exec(text);
  const cut = bold ? bold[0].length : end ? end.index + 1 : text.length;
  const head = plain(bold ? bold[1] : text.slice(0, cut));
  const rest = text.slice(cut).trim();
  return head ? { head, rest: rest || null } : { head: plain(text), rest: null };
}

/**
 * The tasks a project card names as its common items (R-38 §2.4): its LiveRefs' task items, by key, in order. Only
 * these relate the card to requests: never a task or request named in its words.
 */
export function commonTasks(section: Section | null): string[] {
  const elements = (section?.body as Body)?.elements;
  if (!elements) return [];
  const tasks = Object.values(elements).flatMap((node) =>
    node?.type === "LiveRefs" && Array.isArray(node.props?.items)
      ? (node.props.items as { kind?: unknown; id?: unknown }[]).filter((item) => item?.kind === "task" && typeof item.id === "string").map((item) => item.id as string)
      : []);
  return [...new Set(tasks)];
}

/**
 * A whole answer's points by what they advise (R-118, design v3 §2): do it, later, not, then those with no verdict
 * (points alone), each group by number; a group without points is left out.
 */
export type DetailGroup = { verdict: ReplyPoint["verdict"] | null; points: ReplyPoint[] };

const VERDICTS: readonly (ReplyPoint["verdict"] | null)[] = ["yes", "later", "no", null];

export function detailIndex(points: readonly ReplyPoint[] | undefined): DetailGroup[] {
  const valid = (points ?? []).filter((point) => Number.isInteger(point.n) && typeof point.title === "string");
  return VERDICTS.map((verdict) => ({
    verdict,
    points: valid.filter((point) => (VERDICTS.includes(point.verdict ?? null) ? point.verdict ?? null : null) === verdict)
      .sort((a, b) => a.n - b.n),
  })).filter((group) => group.points.length > 0);
}

/**
 * Where the Ask a whole answer links stands (R-118; comments 15936 and 16019). A link leads to an Ask, or says its
 * reply, only in the round it was linked in, as three reads agree: the link's (`sectionId`, `since`), the request's own
 * Ask line's (`sectionId`, `at`) and the Ask Home shows under its key (`id`, `ask.since`), each the same values from the
 * same record, compared as they are, never by a title or a time of writing; with the same key, and the same state and
 * title on the line and on Home. Then it is to decide (open), decided (replied, with the user's reply as Home has it)
 * or handled (resolved, from the request's line alone). Asked again (`reasked`), or shown in another round or as
 * another section by the request or by Home: `stale`. Anything missing (no id or round on Home's Ask, as from Cores
 * before Home said its round; no line for it; a link that is not whole) or reads that disagree: `unsure`. Gone from
 * Home: `gone`. None of these leads anywhere, says an answer, or says there is nothing to decide. A reply with no link
 * is said for information (`none`) only while neither the request's lines nor the Asks Home shows under it have one
 * open; while one is open, nothing is said of deciding (`unlinked`).
 */
export type DetailAsk =
  | { kind: "none" }
  | { kind: "unlinked" }
  | { kind: "decide"; key: string; title: string }
  /** `jump`: Home still has its section in the request's block to land on; one its task's end archived is said only. */
  | { kind: "decided"; key: string; title: string; section: Section; jump: boolean }
  | { kind: "handled"; title: string }
  | { kind: "stale"; title: string }
  | { kind: "unsure"; title: string }
  | { kind: "gone"; title: string };

type AskLine = Extract<RequestLine, { kind: "ask" }>;

export function detailAsk(request: ProjectRequest, link: ReplyAskLink | null | undefined, sections: readonly Section[]): DetailAsk {
  const lines = request.lines.filter((one): one is AskLine => one.kind === "ask");
  if (link === undefined || link === null)
    return lines.some((one) => one.state === "open") || sections.some((one) => !one.history && one.ask?.state === "open")
      ? { kind: "unlinked" } : { kind: "none" };
  const title = typeof link.title === "string" ? link.title : "";
  if (typeof link.key !== "string" || typeof link.sectionId !== "number" || typeof link.since !== "string" || !link.since)
    return { kind: "unsure", title };
  if (link.state === "gone") return { kind: "gone", title };
  if (link.state === "reasked") return { kind: "stale", title };
  if (link.state !== "open" && link.state !== "replied" && link.state !== "resolved") return { kind: "unsure", title };
  // The request's own line for it: of that section in that round. The section or its key in another round, or another
  // section under its key, is a round the reply was not written for.
  const line = lines.find((one) => one.sectionId === link.sectionId && one.at === link.since);
  if (!line)
    return lines.some((one) => one.sectionId === link.sectionId || one.key === link.key) ? { kind: "stale", title } : { kind: "unsure", title };
  if (line.key !== link.key || line.state !== link.state) return { kind: "unsure", title: line.title };
  if (line.state === "resolved") return { kind: "handled", title: line.title };
  // The Ask Home shows under its key, as Home read it, maybe later than the request: the same section in the same round,
  // by its id and its round, or it is not this reply's to lead to or to say the answer of.
  const under = sections.filter((one) => one.key === link.key && !!one.ask);
  const section = under.find((one) => one.id === link.sectionId) ?? under[0];
  if (!section || section.id === undefined || typeof section.ask?.since !== "string") return { kind: "unsure", title: line.title };
  if (section.id !== link.sectionId || section.ask.since !== link.since) return { kind: "stale", title: line.title };
  if (section.ask.state !== line.state || section.title !== line.title) return { kind: "unsure", title: line.title };
  // An open one is decided only live; a replied one may be one its task's end archived (R-84 ③), its reply still said.
  if (line.state === "open") return section.history ? { kind: "unsure", title: line.title } : { kind: "decide", key: link.key, title: line.title };
  return { kind: "decided", key: link.key, title: line.title, section, jump: !section.history };
}

/** The display kinds a whole answer's ui block holds that its tools line names (R-118): metrics, a chart, a table. */
export type DetailKind = "Metrics" | "BarChart" | "Table";

export function detailKinds(ui: unknown): DetailKind[] {
  const elements = ui && typeof ui === "object" ? (ui as { elements?: unknown }).elements : null;
  if (!elements || typeof elements !== "object" || Array.isArray(elements)) return [];
  const types = new Set(Object.values(elements).map((element) => (element && typeof element === "object" ? (element as { type?: unknown }).type : null)));
  return (["Metrics", "BarChart", "Table"] as const).filter((kind) => types.has(kind));
}

/** Whether a note has a whole answer to show (R-118): text, points or a ui block; a link alone is none. */
export const hasDetail = (detail: ReplyDetail | null | undefined): detail is ReplyDetail =>
  !!detail && typeof detail === "object" &&
  ((typeof detail.text === "string" && detail.text.trim() !== "") || (Array.isArray(detail.points) && detail.points.length > 0) ||
    (!!detail.ui && typeof detail.ui === "object"));
