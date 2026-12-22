/** The review order (YN-291): a list of execution routing's candidates, by
 * id, that new full reviews choose their reviewer from, beside the fixed
 * reviewer, for the Workspace or for one project. Saved whole against the
 * version read; only the user's browser may write it (Core refuses any
 * Authorization header). The trial (`review-evaluate`) only reads: it starts
 * no review and calls no model. Reviews record the order they were chosen by
 * and each attempt (`attempts`), which PrReviews shows. */
import { API_BASE, HttpError, NetworkError, api } from "./api";
import type { Candidate } from "./executor-routing";
import type { Assume, RouteRecord } from "./routing-live";
import { routeRecord } from "./routing-live";

/** Whether a candidate can review: usable, blocked (never in this version),
 * or skipped (it can't be judged here, or its machine leaves out this host). */
export type ReviewEligibility = { state: "usable" | "blocked" | "skipped"; code: string; message: string; messageZh: string };
export type ReviewCandidate = Candidate & { review: ReviewEligibility };
export interface OrderItem { id: string; enabled: boolean }
/** What a save sends, and what an order holds besides its version. */
export interface OrderDraft { enabled: boolean; autoFallback: boolean; items: OrderItem[] }
export interface ReviewOrder extends OrderDraft { version: number; updatedAt: string | null }
export type Source = "project" | "workspace" | "builtin";
export interface FixedReviewer { harness: string; model: string; source?: Source }
export interface ReviewOrderView {
  scope: "workspace" | "project";
  projectId?: string;
  order: ReviewOrder | null;
  /** The Workspace's fixed reviewer; for a project its own, or null. */
  fixed: FixedReviewer | null;
  /** A project's: what it would use without an order or reviewer of its own. */
  inherited?: { mode: "order" | "fixed"; source: Source; order: ReviewOrder | null; fixed: FixedReviewer | null };
  effective: { mode: "order" | "fixed"; source: Source };
  policyVersion: number;
  limits: { items: number };
  candidates: ReviewCandidate[];
}

const text = (v: unknown): v is string => typeof v === "string";
const object = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null);
const sourceOf = (v: unknown): Source => (v === "project" || v === "workspace" ? v : "builtin");

function orderOf(v: unknown): ReviewOrder | null {
  const o = object(v);
  if (!o) return null;
  const items = Array.isArray(o.items) ? o.items.map(object).filter((i): i is Record<string, unknown> => !!i && text(i.id))
    .map((i) => ({ id: i.id as string, enabled: i.enabled !== false })) : [];
  return { version: typeof o.version === "number" ? o.version : 0, updatedAt: text(o.updatedAt) ? o.updatedAt : null,
    enabled: o.enabled === true, autoFallback: o.autoFallback === true, items };
}
function fixedOf(v: unknown): FixedReviewer | null {
  const f = object(v);
  return f && text(f.harness) && text(f.model) ? { harness: f.harness, model: f.model, ...(f.source ? { source: sourceOf(f.source) } : {}) } : null;
}
function eligibilityOf(v: unknown): ReviewEligibility {
  const r = object(v);
  const state = r?.state === "usable" || r?.state === "blocked" ? r.state : "skipped";
  const code = text(r?.code) ? r.code : "unknown";
  const message = text(r?.message) ? r.message : code;
  return { state, code, message, messageZh: text(r?.messageZh) ? r.messageZh : message };
}
function candidateOf(v: unknown): ReviewCandidate | null {
  const c = object(v);
  if (!c || !text(c.id)) return null;
  return { ...(c as unknown as Candidate), conditions: Array.isArray(c.conditions) ? c.conditions as Candidate["conditions"] : [],
    credential: (object(c.credential) ?? { kind: "login" }) as Candidate["credential"], enabled: c.enabled !== false, review: eligibilityOf(c.review) };
}

/** A view as this client reads it: lists and switches even from an answer without them. */
export function reviewOrderView(value: unknown): ReviewOrderView {
  const v = object(value) ?? {};
  const effective = object(v.effective);
  const inherited = object(v.inherited);
  const limit = object(v.limits)?.items;
  return {
    scope: v.scope === "project" ? "project" : "workspace",
    ...(text(v.projectId) ? { projectId: v.projectId } : {}),
    order: orderOf(v.order),
    fixed: fixedOf(v.fixed),
    ...(inherited ? { inherited: { mode: inherited.mode === "order" ? "order" : "fixed", source: sourceOf(inherited.source),
      order: orderOf(inherited.order), fixed: fixedOf(inherited.fixed) } } : {}),
    effective: { mode: effective?.mode === "order" ? "order" : "fixed", source: sourceOf(effective?.source) },
    policyVersion: typeof v.policyVersion === "number" ? v.policyVersion : 0,
    limits: { items: typeof limit === "number" && limit > 0 ? limit : 8 },
    candidates: Array.isArray(v.candidates) ? v.candidates.map(candidateOf).filter((c): c is ReviewCandidate => !!c) : [],
  };
}
/** Whether an answer is a review-order view at all: an older Core answers something else, or nothing. */
export const isReviewOrderView = (value: unknown) => !!object(object(value)?.effective) && Array.isArray(object(value)?.candidates);

const HARNESS_NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode", dsh: "DeepSeek Harness" };
/** A reviewer in a few words: "Codex · GPT-6.1 Sol", "Claude Code · opus". A Codex review always uses GPT-6.1 Sol. */
export const reviewerWords = (harness: string, model: string) =>
  [HARNESS_NAMES[harness] ?? harness, harness === "codex" && (!model || model === "gpt-6.1-sol") ? "GPT-6.1 Sol" : model].filter(Boolean).join(" · ");

const path = (projectId?: string) => (projectId ? `/projects/${encodeURIComponent(projectId)}/review-order` : "/routing/review-order");

/** The order of the Workspace, or with `projectId` of that project. Null
 * when this Core has no review order yet (no such route). */
export async function readReviewOrder(projectId?: string, signal?: AbortSignal): Promise<ReviewOrderView | null> {
  try {
    const answer = await api<unknown>(path(projectId), { signal });
    return isReviewOrderView(answer) ? reviewOrderView(answer) : null;
  } catch (e) {
    if (e instanceof HttpError && (e.status === 404 || e.status === 405)) return null;
    throw e;
  }
}

/** A save Core refused: a newer version was saved (`current`), or a field
 * isn't accepted (`path`, as "order.items[2]"). */
export class OrderRefused extends Error {
  constructor(message: string, readonly code: string, readonly path?: string, readonly current?: ReviewOrderView) {
    super(message);
    this.name = "OrderRefused";
  }
}

async function write(method: "PUT" | "DELETE", projectId: string | undefined, body?: unknown): Promise<ReviewOrderView> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}/api${path(projectId)}`, {
      method,
      headers: { "Content-Type": "application/json", "X-Yuzuno-Client": "desktop" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (error) {
    if (error instanceof TypeError) throw new NetworkError(error);
    throw error;
  }
  const raw = await response.text();
  let answer: Record<string, unknown> = {};
  try { answer = JSON.parse(raw); } catch { /* a plain HTTP error */ }
  if (response.ok) return reviewOrderView(answer);
  const message = text(answer.error) ? answer.error : raw || `HTTP ${response.status}`;
  const code = text(answer.code) ? answer.code : response.status === 409 ? "version_conflict" : "refused";
  const current = object(answer.current) ? reviewOrderView(answer.current) : undefined;
  throw new OrderRefused(message, code, text(answer.path) ? answer.path : undefined, current);
}

/** Replaces the whole order, checked against the version it was read at (0 when there is none). */
export const saveReviewOrder = (projectId: string | undefined, expectedVersion: number, order: OrderDraft) =>
  write("PUT", projectId, { expectedVersion, order: draftOf(order) });
/** Removes the order: new reviews go back to the fixed reviewer (a project's own, else what it inherits). */
export const deleteReviewOrder = (projectId?: string) => write("DELETE", projectId);

/** Where a refused field is: the item's place, from Core's path ("items[2]", "order.items[2].id"). */
export function itemPlace(path: string | undefined): number | undefined {
  const at = path?.match(/(?:^|\.)items\[(\d+)\]/);
  return at ? Number(at[1]) : undefined;
}

/** The draft of an order, or of none yet: off, no fallback, no items. */
export const draftOf = (order: OrderDraft | null | undefined): OrderDraft => ({
  enabled: order?.enabled === true,
  autoFallback: order?.autoFallback === true,
  items: (order?.items ?? []).map((i) => ({ id: i.id, enabled: i.enabled })),
});
export const sameDraft = (a: OrderDraft, b: OrderDraft) => JSON.stringify(draftOf(a)) === JSON.stringify(draftOf(b));

/** Whom a new review would get now, by a scope's order (a draft, or the saved one). */
export interface ReviewTrial {
  mode: "order" | "fixed";
  source: string;
  /** -1 for a draft. */
  orderVersion: number;
  fixed?: { harness: string; model: string };
  record: RouteRecord;
}
/** Null when this Core can't try a review order yet. */
export async function evaluateReview(input: { projectId?: string; order?: OrderDraft; assume?: Assume }, signal?: AbortSignal): Promise<ReviewTrial | null> {
  try {
    const answer = await api<Record<string, unknown>>("/routing/review-evaluate", { method: "POST", signal,
      body: JSON.stringify({ ...(input.projectId ? { projectId: input.projectId } : {}), ...(input.order ? { order: draftOf(input.order) } : {}),
        ...(input.assume ? { assume: input.assume } : {}) }) });
    const fixed = fixedOf(answer.fixed);
    return {
      mode: answer.mode === "fixed" ? "fixed" : "order",
      source: text(answer.source) ? answer.source : "",
      orderVersion: typeof answer.orderVersion === "number" ? answer.orderVersion : -1,
      ...(fixed ? { fixed: { harness: fixed.harness, model: fixed.model } } : {}),
      record: routeRecord({ ...answer, at: "preview" }),
    };
  } catch (e) {
    if (e instanceof HttpError && (e.status === 404 || e.status === 405)) return null;
    throw e;
  }
}

// ---- What a review records of its reviewers (YN-291 §2.8).

export type FailureClass = "before_prompt" | "auth_rejected" | "quota_rejected" | "codex_after_prompt" | "unclassified";
export const FAILURE_CLASSES: readonly FailureClass[] = ["before_prompt", "auth_rejected", "quota_rejected", "codex_after_prompt", "unclassified"];
export interface ReviewAttempt {
  n: number;
  candidateId: string | null;
  label: string | null;
  harness: string;
  model: string;
  account: { kind: "login" } | { kind: "codexHome"; id: string } | null;
  startedAt: string | null;
  promptSentAt: string | null;
  endedAt: string | null;
  outcome: "completed" | "failed" | "cancelled" | "unknown";
  failure: { class: FailureClass; stage: string; code: string } | null;
  reads: number;
  totalCostUsd: number | null;
  shutDown: boolean;
  /** `to`: the candidate taking the round, only when `why` is "taken". An unknown `why` reads as not handed on. */
  takeover: { allowed: boolean; why: string; to?: string } | null;
}
export const classOf = (v: unknown): FailureClass => (FAILURE_CLASSES.includes(v as FailureClass) ? v as FailureClass : "unclassified");
function attemptOf(v: unknown, i: number): ReviewAttempt | null {
  const a = object(v);
  if (!a) return null;
  const account = object(a.account);
  const failure = object(a.failure);
  const takeover = object(a.takeover);
  const outcome = a.outcome === "completed" || a.outcome === "failed" || a.outcome === "cancelled" ? a.outcome : "unknown";
  return {
    n: typeof a.n === "number" ? a.n : i + 1,
    candidateId: text(a.candidateId) ? a.candidateId : null,
    label: text(a.label) && a.label.trim() ? a.label : null,
    harness: text(a.harness) ? a.harness : "",
    model: text(a.model) ? a.model : "",
    account: account?.kind === "codexHome" && text(account.id) ? { kind: "codexHome", id: account.id } : account?.kind === "login" ? { kind: "login" } : null,
    startedAt: text(a.startedAt) ? a.startedAt : null,
    promptSentAt: text(a.promptSentAt) ? a.promptSentAt : null,
    endedAt: text(a.endedAt) ? a.endedAt : null,
    outcome,
    failure: failure ? { class: classOf(failure.class), stage: text(failure.stage) ? failure.stage : "", code: text(failure.code) ? failure.code : "" } : null,
    reads: typeof a.reads === "number" ? a.reads : 0,
    totalCostUsd: typeof a.totalCostUsd === "number" && Number.isFinite(a.totalCostUsd) ? a.totalCostUsd : null,
    shutDown: a.shutDown === true,
    takeover: takeover && typeof takeover.allowed === "boolean" ? { allowed: takeover.allowed, why: text(takeover.why) ? takeover.why : "",
      ...(text(takeover.to) ? { to: takeover.to } : {}) } : null,
  };
}
/** A review's attempts as this client reads them; none for a review from before them. */
export const attemptsOf = (v: unknown): ReviewAttempt[] =>
  Array.isArray(v) ? v.map(attemptOf).filter((a): a is ReviewAttempt => !!a) : [];
