/** One dispatch's designated routing candidate (R-112 M9; docs/executor-routing.md, "A designated candidate"), as the
 * web reads Core's records of it: what a dispatch may name, what a lead's Ask proposes, and what became of it on the
 * executor's route. Core checks and decides all of it; nothing here does. This module imports nothing, so its unit
 * test runs straight from TypeScript. */

export type DesignationMode = "preferred" | "required";
export const DESIGNATION_MODES: readonly DesignationMode[] = ["preferred", "required"];

/** What `task_dispatch` takes as `executor.designation`: the user's own names no `askKey` (Core refuses one). */
export type DesignationInput = { candidateId: string; mode: DesignationMode };

/** A lead's Ask proposing one (`ask.designation`), as Core checked it when it was written. */
export type DesignationProposal = {
  taskId: string;
  candidateId: string;
  harness: string;
  model?: string;
  policyVersion: number;
  mode: DesignationMode;
  reason: string;
  expiresAt: string;
};

/** A lead's approval as the route keeps it: the Ask and its version, when the user replied, until when, why. */
export type DesignationApproval = {
  askKey?: string;
  askVersion?: number;
  repliedAt?: string;
  expiresAt?: string;
  policyVersion?: number;
  reason?: string;
  usedAt?: string;
};

/** What became of a designation, as the route (`executorSlot.route.designation`) keeps it. */
export type DesignationRecord = {
  candidate: string;
  harness: string;
  model: string | null;
  mode: DesignationMode;
  /** `user`: the user's own; `lead`: a lead's, as the user approved it on Home. */
  by: "user" | "lead";
  approval: DesignationApproval | null;
  /** Absent until routing read it. */
  outcome: "designated" | "fellBack" | "stopped" | null;
  reason: string | null;
  /** A fallback's: the candidate routing chose instead (by id), or a wait for one. One made without routing at all has
   * no route (dispatch.rs `route`: its designation is kept only in its dispatch materials), so no record here says so. */
  chosen: string | null;
  waiting: boolean;
};

const text = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const mode = (v: unknown): DesignationMode | null => (v === "preferred" || v === "required" ? v : null);

/** The designation a route record keeps, or null: a record from before M9, or one without, has none. */
export function designationOf(route: unknown): DesignationRecord | null {
  const d = (route as { designation?: Record<string, unknown> } | null | undefined)?.designation;
  if (!d || typeof d !== "object") return null;
  const m = mode(d.mode);
  if (!text(d.candidate) || !text(d.harness) || !m) return null;
  const a = d.approval as Record<string, unknown> | null | undefined;
  const approval: DesignationApproval | null = a && typeof a === "object"
    ? {
        ...(text(a.askKey) ? { askKey: a.askKey } : {}),
        ...(typeof a.askVersion === "number" ? { askVersion: a.askVersion } : {}),
        ...(text(a.repliedAt) ? { repliedAt: a.repliedAt } : {}),
        ...(text(a.expiresAt) ? { expiresAt: a.expiresAt } : {}),
        ...(typeof a.policyVersion === "number" ? { policyVersion: a.policyVersion } : {}),
        ...(text(a.reason) ? { reason: a.reason } : {}),
        ...(text(a.usedAt) ? { usedAt: a.usedAt } : {}),
      }
    : null;
  const outcome = d.outcome === "designated" || d.outcome === "fellBack" || d.outcome === "stopped" ? d.outcome : null;
  return {
    candidate: d.candidate,
    harness: d.harness,
    model: text(d.model) ? d.model : null,
    mode: m,
    by: d.by === "lead" ? "lead" : "user",
    approval,
    outcome,
    reason: text(d.reason) ? d.reason : null,
    chosen: text(d.chosen) ? d.chosen : null,
    waiting: d.waiting === true,
  };
}

/** A lead's proposal as an Ask carries it, or null when it is none (or not one this client can show whole). */
export function proposalOf(ask: unknown): DesignationProposal | null {
  const p = (ask as { designation?: Record<string, unknown> } | null | undefined)?.designation;
  if (!p || typeof p !== "object") return null;
  const m = mode(p.mode);
  if (!text(p.taskId) || !text(p.candidateId) || !text(p.harness) || typeof p.policyVersion !== "number" || !m
    || !text(p.reason) || !text(p.expiresAt)) return null;
  return {
    taskId: p.taskId, candidateId: p.candidateId, harness: p.harness, ...(text(p.model) ? { model: p.model } : {}),
    policyVersion: p.policyVersion, mode: m, reason: p.reason, expiresAt: p.expiresAt,
  };
}

/** Whether a proposal's time to be approved and used has passed (`now` in ms). An unreadable time counts as passed. */
export const proposalExpired = (p: DesignationProposal, now: number) => {
  const at = Date.parse(p.expiresAt);
  return !Number.isFinite(at) || at <= now;
};

/** Why a dispatch from a template can't designate a candidate, or null when it can: only through routing, while it is
 * on, for a template that follows it (a general executor does), with an enabled candidate to name. */
export type NotDesignatable = "unread" | "routingOff" | "fixed" | "noCandidate";
export function notDesignatable(
  policy: { enabled: boolean; candidates: { enabled: boolean }[] } | null,
  template: { routing?: string } | null,
): NotDesignatable | null {
  if (!policy) return "unread";
  if (!policy.enabled) return "routingOff";
  if (template?.routing === "fixed") return "fixed";
  if (!policy.candidates.some((c) => c.enabled === true)) return "noCandidate";
  return null;
}

/** The payload's `executor` for a dispatch to a new executor: as before without a designation (`{}` for a general one,
 * `{templateId}` for a template's), with `designation` only when one is chosen and the template can take it. */
export function executorInput(templateId: string, designation: DesignationInput | null): Record<string, unknown> {
  const executor: Record<string, unknown> = templateId ? { templateId } : {};
  if (designation && designation.candidateId) executor.designation = { candidateId: designation.candidateId, mode: designation.mode };
  return executor;
}

/** A reply's snapshot as Core keeps it (home.rs `snapshot`): the options and the choice with the labels the Ask's
 * author gave them, and the user's own words. */
type KeptReply = { options: { id: string; label: string }[] | null; choice: { id: string; label: string } | null; text: string | null };
type AnsweredAsk = { designation?: unknown; replySnapshot?: KeptReply; replyText?: string | null };
export type DesignationReplyId = "approve" | "decline";
/** What the user chose on a designation Ask, by its id as Core took it, with their own words; null for any other Ask,
 * or one whose reply kept no such choice. Never read from a label: the lead may have labelled the two either way. */
export function designationReply(ask: AnsweredAsk | null | undefined): { choice: DesignationReplyId; text: string | null } | null {
  if (!ask || !proposalOf(ask)) return null;
  const id = ask.replySnapshot?.choice?.id;
  if (id !== "approve" && id !== "decline") return null;
  return { choice: id, text: ask.replySnapshot?.text?.trim() || null };
}
/** An answered designation Ask as Home shows it (R-112 M9): its two replies labelled by id in Core's meaning, in the
 * kept options, the choice and the reply's text (Core's `label: words`, joined by `join`), the user's words as they
 * wrote them. Any other Ask is returned as it is. */
export function relabelAnswer<A extends AnsweredAsk>(ask: A, labels: Record<DesignationReplyId, string>, join = ": "): A {
  const kept = ask.replySnapshot;
  if (!kept || !proposalOf(ask)) return ask;
  const label = (o: { id: string; label: string }) => (o.id === "approve" || o.id === "decline" ? labels[o.id] : o.label);
  const said = designationReply(ask);
  return {
    ...ask,
    replySnapshot: {
      ...kept,
      options: kept.options ? kept.options.map((o) => ({ ...o, label: label(o) })) : kept.options,
      choice: kept.choice ? { ...kept.choice, label: label(kept.choice) } : kept.choice,
    },
    replyText: said ? [labels[said.choice], said.text].filter(Boolean).join(join) : ask.replyText,
  } as A;
}
