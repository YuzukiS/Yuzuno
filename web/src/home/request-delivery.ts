import type { PullDelivery, RequestPull } from "./project-talk-api";

/**
 * A request's delivery line (YN-274, R-88): beside the bar of what its tasks' Agents marked done, what Yuzuno knows of
 * delivering the PRs those tasks link, each PR once (by repository and number), in Core's words and never an Agent's.
 * An open PR's stage is read from the head Core last read (github/pull_stage.rs): its merge entry while the queue
 * holds it; else that head's checks; else that head's review; a stopped merge entry only once checks and review no
 * longer stand in the way. Checks of another commit and a review of an earlier head are no facts of this head, so a
 * new head starts again at its checks. A merged PR is installed, not in the version the user runs, or not verified,
 * by commit only. A closed PR delivers nothing and is left out; so is a PR whose state Core could not tell, unless
 * Core kept facts of it. An older Core, which keeps none of these, says only that a PR has not merged.
 */
export type DeliveryStage =
  | "checksFailed"
  | "reviewChanges"
  | "queueStopped"
  | "reviewUnfinished"
  | "checksCancelled"
  | "checksUnknown"
  | "checksRunning"
  | "reviewRunning"
  | "reviewWaiting"
  | "queuePaused"
  | "queued"
  | "mergeReady"
  | "open"
  | "merged"
  | "notInstalled"
  | "installed";

/** The stages in the order the line says them: what needs a fix first, then what runs, waits, and what is delivered. */
const ORDER: readonly DeliveryStage[] = [
  "checksFailed", "reviewChanges", "queueStopped", "reviewUnfinished", "checksCancelled", "checksUnknown", "checksRunning",
  "reviewRunning", "reviewWaiting", "queuePaused", "queued", "mergeReady", "open", "merged", "notInstalled", "installed",
];

/** Stages of a merged PR: one line each, naming every PR in it. */
const SETTLED = new Set<DeliveryStage>(["merged", "notInstalled", "installed"]);

/**
 * Stages read from GitHub that move without anyone at Yuzuno doing anything: a read of one that Core says is old may
 * be out of date. A failed check, a review or a merge entry changes only once someone acts (a push, which a CI watch
 * reads again; a review or the queue, which are Core's own), so its time is said and it is not called out of date.
 */
const MOVING = new Set<DeliveryStage>(["checksRunning", "checksUnknown"]);

const QUEUE_ACTIVE = new Set(["queued", "waiting", "ready", "merging"]);
const REVIEW_RUNNING = new Set(["queued", "preparing", "running"]);
const REVIEW_PASSED = new Set(["no_findings", "approved_with_notes"]);

/** One PR on the line. */
export type DeliveryItem = {
  key: string;
  pr: RequestPull;
  stage: DeliveryStage;
  /** A draft PR: said before its stage. */
  draft: boolean;
  /** Its head's checks that failed or were cancelled, that still run, and how many passed. */
  failed: string[];
  pending: string[];
  passed: number;
  /** The findings of its head's review that block (P0–P2), by priority, highest first: [["P1", 1], ["P2", 2]]. */
  blocking: [string, number][];
  /** Its review is of an earlier head only: this head has none yet. */
  earlierReview: boolean;
  /** Why its merge entry stopped, as the queue says it. */
  reason: string | null;
  /** Why its unfinished review stopped (YN-291): the failure's class and code, when Core knows them. */
  stopped: { class: string; code: string } | null;
  /** When Core last read it (an open PR), and whether that may be out of date or the last read failed. */
  at: string | null;
  stale: boolean;
  readFailed: boolean;
};

/** One line: an open PR's stage, or every merged PR of one stage. */
export type DeliveryLine = { stage: DeliveryStage; items: DeliveryItem[] };

export type BlockDelivery = { lines: DeliveryLine[]; items: DeliveryItem[] };

/** How many of Core's facts a PR's record carries: of a PR several tasks link, the fullest is said. */
const facts = (pr: RequestPull) => (pr.delivery ? 1 + Number(!!pr.delivery.review) + Number(!!pr.delivery.mergeQueue) : 0);

/** An open PR's stage, from what Core keeps of its head (`DeliveryStage`). */
function openStage(d: PullDelivery): DeliveryStage {
  const queue = d.mergeQueue;
  if (queue && QUEUE_ACTIVE.has(queue.state)) {
    const code = queue.blocker?.code;
    return code === "queue_paused" || code === "queue_off" ? "queuePaused" : "queued";
  }
  // The queue merged it before Core read the PR merged: merged, its install not known yet.
  if (queue?.state === "merged") return "merged";
  const checks = d.checks;
  if (!checks || checks.state === "unknown") return "checksUnknown";
  if (checks.state === "failure") return "checksFailed";
  if (checks.state === "cancelled") return "checksCancelled";
  if (checks.state === "pending") return "checksRunning";
  // Passed, neutral or none at all: the checks are not in the way.
  const review = d.review;
  if (!review) return "reviewWaiting";
  if (REVIEW_RUNNING.has(review.status)) return "reviewRunning";
  if (review.status === "completed" && review.conclusion === "changes_requested") return "reviewChanges";
  if (review.status !== "completed" || !REVIEW_PASSED.has(review.conclusion ?? "")) return "reviewUnfinished";
  return queue?.state === "stopped" ? "queueStopped" : "mergeReady";
}

/** A PR's stage, or null when it delivers nothing to say (closed, or a state Core could not tell and no facts). */
function stageOf(pr: RequestPull): DeliveryStage | null {
  if (pr.state === "merged") return pr.installed === true ? "installed" : pr.installed === false ? "notInstalled" : "merged";
  if (pr.state === "closed") return null;
  if (pr.delivery) return openStage(pr.delivery);
  return pr.state === "open" || pr.state === "draft" ? "open" : null;
}

function itemOf(pr: RequestPull, stage: DeliveryStage): DeliveryItem {
  const d = pr.delivery;
  const checks = d?.checks ?? null;
  const findings = d?.review?.findings ?? {};
  const blocking = Object.entries(findings)
    .filter(([priority, count]) => /^P[0-2]$/.test(priority) && count > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  const open = pr.state !== "merged";
  return {
    key: `${pr.repository}#${pr.number}`,
    pr,
    stage,
    draft: pr.state === "draft",
    failed: checks ? [...checks.failed, ...checks.cancelled] : [],
    pending: checks?.pending ?? [],
    passed: checks?.passed ?? 0,
    blocking,
    earlierReview: !!d?.earlierReview,
    reason: d?.mergeQueue?.state === "stopped" ? d.mergeQueue.reason ?? d.mergeQueue.blocker?.code ?? null : null,
    stopped: stage === "reviewUnfinished" && typeof d?.review?.stopped?.class === "string"
      ? { class: d.review.stopped.class, code: typeof d.review.stopped.code === "string" ? d.review.stopped.code : "" } : null,
    at: open ? d?.observedAt ?? null : null,
    stale: open && !!d && (d.readFailed || (d.stale && MOVING.has(stage))),
    readFailed: open && !!d?.readFailed,
  };
}

/**
 * The delivery line of PRs `prs` (those of a request's own tasks, in their order), or null with nothing to say: each
 * PR once, an open one a line of its own, merged ones one line per stage; in `ORDER`, then by number.
 */
export function deliveryOf(prs: readonly RequestPull[]): BlockDelivery | null {
  const chosen = new Map<string, RequestPull>();
  for (const pr of prs) {
    const key = `${pr.repository}#${pr.number}`;
    const had = chosen.get(key);
    if (!had || facts(pr) > facts(had)) chosen.set(key, pr);
  }
  const items = [...chosen.values()]
    .flatMap((pr) => {
      const stage = stageOf(pr);
      return stage ? [itemOf(pr, stage)] : [];
    })
    .sort((a, b) => ORDER.indexOf(a.stage) - ORDER.indexOf(b.stage) || a.pr.number - b.pr.number);
  if (!items.length) return null;
  const lines: DeliveryLine[] = [];
  for (const item of items) {
    const last = lines.at(-1);
    if (last && SETTLED.has(item.stage) && last.stage === item.stage) last.items.push(item);
    else lines.push({ stage: item.stage, items: [item] });
  }
  return { lines, items };
}
