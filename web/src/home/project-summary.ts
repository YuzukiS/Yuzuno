/**
 * A project's requests as its card on the whole of Home counts them (R-115, design D §3–4): the project page's own
 * groups (pageBlocks), from the same first page Core gives that page, so the card's total is the page's Requests tab
 * and its "need you" the page's Needs you group. Requests, not Asks: a request with two Asks is one.
 */
import { blockCounts, pageBlocks } from "./request-blocks.ts";
import type { ProjectRequest, RequestPage } from "./project-talk-api";
import type { Section } from "./types";

/**
 * The most older requests Core lists beside its first page (`kept`): PAGE_MAX in core/src/project_requests.rs, which
 * caps `kept_below`. A page that lists this many may have left more out.
 */
export const KEPT_MAX = 50;

/** One read of a project's first page, as the card counts it. */
export type SummaryRead = {
  /** The page's requests and the older ones Core keeps beside it, each number once (as ProjectTalk joins them). */
  requests: ProjectRequest[];
  /**
   * Requests exist past these that may be open: Core has more pages and either did not say which older ones it keeps
   * (no `kept`, a Core from before YN-237) or listed as many as it lists at most. The card's open count is then the
   * least there is.
   */
  limited: boolean;
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const records = (value: unknown): value is Record<string, unknown>[] => Array.isArray(value) && value.every(isRecord);

/**
 * Why `request` cannot be counted as Core gives it (progress.rs `show`), or null when it can: what the card's count
 * (pageBlocks) reads of a request with no guard of its own. Its number and state; its lists, which Core always gives,
 * empty when nothing is in them (`notes: []` before the front desk wrote one); the task each card names; whom each
 * follow-up went to. Not a check of everything Core sends: only what the count would otherwise trip over or miscount.
 */
function notWhole(request: unknown): string | null {
  if (!isRecord(request) || !Number.isInteger(request.n)) return "a request without its number";
  const n = `R-${request.n as number}`;
  if (typeof request.state !== "string") return `${n} without its state`;
  for (const list of ["notes", "replies", "lines", "routes", "cards"] as const)
    if (!records(request[list])) return `${n} without its ${list}`;
  if (!(request.cards as Record<string, unknown>[]).every((card) => isRecord(card.task) && typeof card.task.id === "string"))
    return `${n} with a card without its task`;
  if (!(request.replies as Record<string, unknown>[]).every((reply) => Array.isArray(reply.deliveredTo)))
    return `${n} with a follow-up without whom it went to`;
  return null;
}

/** The first page `readRequests` gives, read for the card: its requests once each, and whether it may have left out
 * open ones. With no more pages every request was read, whatever `kept` says; with more, an explicit `kept: []` says
 * none of the older ones is going on. A request on the page or kept beside it that is not whole (`notWhole`) fails the
 * read, as a read Core refused does: the card says it could not read, or keeps what it read before, and counts none of
 * it, never as none and never only the rest (R-115 #16117, design D §4). */
export function summaryRead(page: Pick<RequestPage, "requests" | "hasMore" | "kept"> & { keptPresent: boolean }): SummaryRead {
  const kept = page.kept ?? [];
  for (const request of [...page.requests, ...kept]) {
    const why = notWhole(request);
    if (why) throw new Error(`The first page of requests is not as Core gives it: ${why}`);
  }
  const listed = new Set(page.requests.map((r) => r.n));
  const requests = [...page.requests];
  for (const request of kept) {
    if (listed.has(request.n)) continue;
    listed.add(request.n);
    requests.push(request);
  }
  return { requests, limited: page.hasMore && (!page.keptPresent || kept.length >= KEPT_MAX) };
}

/** What the card says of a project's requests. */
export type ProjectSummary = {
  /** Open requests: those that need the user and those in progress, the project page's Requests count. */
  open: number;
  needs: number;
  doing: number;
  /** Of those in progress, the ones waiting on a condition (a task's blocker). */
  waiting: number;
  /** The requests read and counted, done ones included. */
  read: number;
  /** Not every request was read: `open` is the least there is (SummaryRead.limited). */
  limited: boolean;
};

/**
 * The card's numbers from a read and the project's live sections (its leads' and its team's), as its page would group
 * them. History's entries are not needed: an archived card holds no open Ask or check, and a task's state, blocker
 * and who answers for it come with the request itself.
 */
export function projectSummary(read: SummaryRead, sections: readonly Section[]): ProjectSummary {
  const { blocks } = pageBlocks(read.requests, sections);
  const counts = blockCounts(blocks);
  return {
    open: counts.needs + counts.doing,
    needs: counts.needs,
    doing: counts.doing,
    waiting: blocks.filter((block) => block.group === "doing" && block.state === "condition").length,
    read: read.requests.length,
    limited: read.limited,
  };
}
