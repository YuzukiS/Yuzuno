import test from "node:test";
import assert from "node:assert/strict";
import { mailLine, requestLines } from "../src/request-receipt.ts";

// R-86 ②: a task write's receipt, as the conversation's capsule shows it, says per request whether it was delivered
// now and whether it is the user's to confirm, or what it waits on and who acts next; whom it mailed is a line apart.
// Read from Core's structured fields only (receipt.rs `entry`), never its English text. Synthetic names throughout.

const delivered = { n: 5, delivered: true, acceptable: true, confirmed: false, deliveredAt: "2026-12-08T02:03:41Z", waitingOn: [],
  next: { kind: "user" }, text: "R-5: ..." };

test("a self-claimed review that delivered says the request waits for the user, and that no one was mailed", () => {
  const answer = { requests: [delivered], notified: { state: "not_requested", reason: "unbound_result", text: "Mailed no one: ..." } };
  assert.deepEqual(requestLines(answer, "zh-Hans"), [{ label: "R-5", value: "本次算新交付 · 等你确认完成" }]);
  assert.deepEqual(requestLines(answer, "en"), [{ label: "R-5", value: "delivered now · waits for your Confirm done" }]);
  assert.deepEqual(mailLine(answer, "zh-Hans"), { label: "通知", value: "未通知任何人：这项任务没有派发者" });
  assert.deepEqual(mailLine(answer, "en"), { label: "Mail", value: "no one: this task has no dispatcher" });
});

test("a request still waiting names each card and who acts, and a follow-up the front desk answers", () => {
  const answer = {
    requests: [
      { n: 12, delivered: true, acceptable: false, confirmed: false, deliveredAt: "t",
        waitingOn: [{ kind: "card", task: "YN-31", status: "doing", agent: { agentId: "a", name: "Dev Lead" }, review: false }],
        next: { kind: "agent", agentId: "a", name: "Dev Lead" } },
      { n: 40, delivered: false, acceptable: false, confirmed: false, deliveredAt: null,
        waitingOn: [{ kind: "card", task: "YN-40", status: "review", agent: { agentId: "a", name: "Dev Lead" }, review: true }],
        next: { kind: "agent", agentId: "a", name: "Dev Lead" } },
      { n: 7, delivered: false, acceptable: false, confirmed: false, deliveredAt: "t",
        waitingOn: [{ kind: "followUp", followUp: 3, agent: { agentId: "d", name: "Desk" } }], next: { kind: "agent", agentId: "d", name: "Desk" } },
      { n: 2, delivered: false, acceptable: false, confirmed: true, deliveredAt: "t", waitingOn: [], next: null },
    ],
    notified: { state: "pending", recipient: { kind: "agent", id: "a", name: "Dev Lead" }, text: "Mailed Dev Lead ..." },
  };
  assert.deepEqual(requestLines(answer, "zh-Hans"), [
    { label: "R-12", value: "本次算新交付 · 还不能确认：YN-31 进行中（Dev Lead 负责） · 下一步：Dev Lead" },
    { label: "R-40", value: "还不能确认：YN-40 等 Dev Lead 审阅 · 下一步：Dev Lead" },
    { label: "R-7", value: "还不能确认：你的追问 #3 等 Desk 答复 · 下一步：Desk" },
    { label: "R-2", value: "你已确认，仍为已确认 · 本次不算新交付" },
  ]);
  assert.deepEqual(mailLine(answer, "zh-Hans"), { label: "通知", value: "已通知 Dev Lead（派发者）" });
  assert.deepEqual(mailLine({ notified: { state: "none", text: "A task update mails no one." } }, "en"), { label: "Mail", value: "a task update mails no one" });
});

test("a receipt from a Core before R-86 shows neither", () => {
  assert.deepEqual(requestLines({ task: { id: "T-1" } }, "en"), []);
  assert.equal(mailLine({ task: { id: "T-1" } }, "en"), null);
});

// R-124: Core closed the request on its own (receipt.rs `closed`, with `autoClosed`): said so, never as the user's
// confirmation, and a follow-up reopens it; a Core before it sends no `closed` and reads as before.
test("a request closed on its own says so, never as confirmed by the user", () => {
  const closed = { n: 9, delivered: true, acceptable: false, confirmed: false, closed: true, deliveredAt: "t",
    autoClosed: { at: "t", kind: "setting", task: "YN-9", setting: { kind: "executorTemplate", version: 33, template: "design" } },
    waitingOn: [], next: null };
  assert.deepEqual(requestLines({ requests: [closed, { ...closed, n: 10, delivered: false }] }, "zh-Hans"), [
    { label: "R-9", value: "本次算新交付 · 已自动结束，无需你确认；追问会重新打开" },
    { label: "R-10", value: "本次不算新交付 · 已自动结束，无需你确认；追问会重新打开" },
  ]);
  assert.deepEqual(requestLines({ requests: [closed] }, "en"),
    [{ label: "R-9", value: "delivered now · closed on its own, nothing for you to confirm; a follow-up reopens it" }]);
  const { closed: _, autoClosed: __, ...older } = closed;
  assert.deepEqual(requestLines({ requests: [{ ...older, acceptable: true }] }, "en"),
    [{ label: "R-9", value: "delivered now · waits for your Confirm done" }]);
});
