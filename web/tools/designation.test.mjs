// R-112 M9, pure: what a dispatch sends as `executor` (as before unless a designation is chosen), when one can be
// chosen, and how Core's records of a designation are read: a route's (older ones have none) and a lead's Ask's.
import test from "node:test";
import assert from "node:assert/strict";
import { designationOf, executorInput, notDesignatable, proposalExpired, proposalOf } from "../src/designation.ts";

test("the executor payload is as before without a designation, and carries one only when chosen", () => {
  assert.deepEqual(executorInput("", null), {}, "a general executor");
  assert.deepEqual(executorInput("builder", null), { templateId: "builder" });
  assert.deepEqual(executorInput("builder", { candidateId: "", mode: "preferred" }), { templateId: "builder" }, "no candidate, no designation");
  assert.deepEqual(executorInput("", { candidateId: "c-opus", mode: "required" }), { designation: { candidateId: "c-opus", mode: "required" } });
  assert.deepEqual(executorInput("builder", { candidateId: "c-opus", mode: "preferred", askKey: "x" }),
    { templateId: "builder", designation: { candidateId: "c-opus", mode: "preferred" } }, "the user's own names no askKey");
});

test("a designation needs routing read and on, a template that follows it, and an enabled candidate", () => {
  const on = { enabled: true, candidates: [{ enabled: true }] };
  assert.equal(notDesignatable(null, null), "unread");
  assert.equal(notDesignatable({ ...on, enabled: false }, null), "routingOff");
  assert.equal(notDesignatable(on, { routing: "fixed" }), "fixed");
  assert.equal(notDesignatable({ enabled: true, candidates: [{ enabled: false }] }, null), "noCandidate");
  assert.equal(notDesignatable({ enabled: true, candidates: [] }, { routing: "routed" }), "noCandidate");
  assert.equal(notDesignatable(on, null), null, "a general executor follows routing");
  assert.equal(notDesignatable(on, {}), null, "a template without routing follows it");
});

test("a route's designation is read as Core keeps it; a route from before, or a partial one, has none", () => {
  for (const route of [undefined, null, {}, { chosen: "c-1" }, { designation: null }, { designation: { candidate: "c-1", harness: "claude" } },
    { designation: { candidate: "c-1", harness: "claude", mode: "sometimes" } }])
    assert.equal(designationOf(route), null, JSON.stringify(route));
  assert.deepEqual(designationOf({ designation: { candidate: "c-1", harness: "claude", model: "opus", mode: "preferred", by: "user",
    approval: null, outcome: "fellBack", reason: "outside its time window", chosen: "c-2", waiting: false } }), {
    candidate: "c-1", harness: "claude", model: "opus", mode: "preferred", by: "user", approval: null, outcome: "fellBack",
    reason: "outside its time window", chosen: "c-2", waiting: false, unrouted: false,
  });
  const lead = designationOf({ designation: { candidate: "c-1", harness: "codex", mode: "required", by: "lead",
    approval: { askKey: "yn-9/model", askVersion: 3, policyVersion: 7, reason: "why", bogus: 1 } } });
  assert.equal(lead.by, "lead");
  assert.equal(lead.model, null, "its default model");
  assert.equal(lead.outcome, null, "not read by routing yet");
  assert.deepEqual(lead.approval, { askKey: "yn-9/model", askVersion: 3, policyVersion: 7, reason: "why" });
});

test("a lead's proposal is read whole or not at all, and its time is up at expiresAt", () => {
  const whole = { taskId: "YN-9", candidateId: "c-1", harness: "claude", model: "opus", policyVersion: 7, mode: "required",
    reason: "Strongest model for the design.", expiresAt: "2026-12-24T10:00:00Z" };
  assert.deepEqual(proposalOf({ designation: whole }), whole);
  const { model, ...noModel } = whole;
  assert.deepEqual(proposalOf({ designation: noModel }), noModel);
  for (const missing of ["taskId", "candidateId", "harness", "policyVersion", "mode", "reason", "expiresAt"]) {
    const { [missing]: _, ...partial } = whole;
    assert.equal(proposalOf({ designation: partial }), null, missing);
  }
  assert.equal(proposalOf({}), null);
  assert.equal(proposalOf(null), null);
  const at = Date.parse(whole.expiresAt);
  assert.equal(proposalExpired(whole, at - 1), false);
  assert.equal(proposalExpired(whole, at), true);
  assert.equal(proposalExpired({ ...whole, expiresAt: "soon" }, 0), true, "an unreadable time counts as passed");
});
