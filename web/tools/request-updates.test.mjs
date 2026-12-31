// R-87 §3.3 (YN-273 C): what a request's tasks said and delivered on the way, joined to its conversation by time.
// Only the same record, an explicit reference or the same words make one entry of two. Synthetic records in R-79's and
// R-85's shapes.
import test from "node:test";
import assert from "node:assert/strict";
import { PROGRESS_SHOWN, threadEntries, updateEntries } from "../src/home/request-updates.ts";

const T0 = Date.parse("2026-12-08T03:00:00Z");
const at = (minutes) => new Date(T0 + minutes * 60_000).toISOString();
const lead = { agentId: "lead", name: "Dev Lead", kind: "agent" };
const exec = { agentId: "x266", name: "YN-266 · executor", kind: "executor" };
const request = (notes = []) => ({ n: 79, notes, replies: [], lines: [], cards: [] });
const fact = { kind: "fact" };
const progress = (seq, minutes, text, by = lead, status = null) => ({ kind: "progress", task: "YN-266", seq, at: at(minutes), by, text, status });
const state = (seq, minutes, from, to, by = lead) => ({ kind: "state", task: "YN-266", seq, at: at(minutes), by, from, to });
const result = (seq, minutes, deliverables, by = lead, status = null) =>
  ({ kind: "result", task: "YN-266", seq, at: at(minutes), by, resultId: `r${seq}`, status, deliverables });
const v8 = { kind: "report", title: "换版报告", note: null, key: "yn-266", version: 8, sectionId: 41 };
const v9 = { ...v8, version: 9 };
const pr = { kind: "pr", title: "Host", note: null, url: "https://example.test/pull/12", repository: "o/r", number: 12 };
const answer = (text, title = null) => ({ kind: "answer", title, text });
const status = (version, minutes, lead, by = exec) =>
  ({ kind: "status", task: "YN-266", at: at(minutes), by, sectionId: 50, key: "yn-266", version, title: "进展", lead, asOf: at(minutes) });
const kinds = (entries) => entries.map((e) => [e.kind, e.text ?? e.to ?? e.task]);

test("R-79 #6's records: the closing words go with Done, the reopening's with its progress, the result with Done", () => {
  const updates = { items: [
    result(14192, -14, [v8], exec),
    state(14196, -12, "doing", "done"), progress(14196, -12, "已完成隔离验证。"),
    state(14200, -2.4, "done", "doing"), progress(14200, -2.4, "复核第 8 版。"),
    result(14201, -2.1, [answer("可以开始。", "可以"), v8], lead, "done"), state(14201, -2.1, "doing", "done"),
  ], more: [] };
  const notes = [{ note: "可以。", by: lead, at: at(-8.9), replyTo: [6] }];
  const entries = updateEntries(updates, request(notes), fact);
  assert.deepEqual(entries.map((e) => e.kind), ["result", "state", "progress", "result"]);
  const [first, done, reopened, second] = entries;
  assert.deepEqual([first.listed, first.reused, first.by, first.done], [[v8], [], { agentId: "x266", name: "YN-266 · executor" }, false]);
  assert.deepEqual([done.to, done.closing], ["done", "已完成隔离验证。"], "R2: its closing words are the Done record's");
  assert.deepEqual([reopened.text, reopened.reopened], ["复核第 8 版。", true], "R2: the reopening is its progress, said so");
  assert.deepEqual([second.listed, second.reused, second.answer, second.done, second.same], [[], [v8], { title: "可以", text: "可以开始。", detail: null }, true, null],
    "R3: version 8 again, Task done; its answer in other words than the note");
});

test("R1 the same words again are no progress; a status version is one only when its lead changed; R6 marks Now", () => {
  const updates = { items: [
    progress(1, 0, "开 PR 等 CI。"), progress(2, 1, "开 PR  等 CI。"), progress(3, 2, "CI 通过，开审查。"),
    status(1, 3, "两行已分开。"), status(2, 4, "两行已分开。"), status(3, 5, "PR #1195 等 CI。"),
  ], more: [] };
  const now = { kind: "progress", text: "CI 通过，开审查。", body: "CI 通过，开审查。", at: at(2), task: "YN-266", undelivered: true, by: null };
  const entries = updateEntries(updates, request(), now);
  assert.deepEqual(kinds(entries), [["progress", "开 PR 等 CI。"], ["progress", "CI 通过，开审查。"], ["progress", "两行已分开。"], ["progress", "PR #1195 等 CI。"]]);
  assert.deepEqual(entries.map((e) => e.now), [false, true, false, false], "R6: the progress Now shows, by its time");
  assert.deepEqual(entries[2].status, { sectionId: 50, key: "yn-266", version: 1, title: "进展" });
  assert.deepEqual(entries[2].by, { agentId: "x266", name: "YN-266 · executor" });
  // Now a status version: that version.
  const card = { id: 50, version: 3 };
  const marked = updateEntries(updates, request(), { kind: "status", at: at(5), section: card, task: "YN-266", by: null });
  assert.deepEqual(marked.map((e) => e.now), [false, false, false, true]);
  // A progress whose words are the card's lead just before: the same words, not listed again.
  const echo = updateEntries({ items: [status(1, 0, "等 CI。"), progress(9, 1, "等 CI。")], more: [] }, request(), fact);
  assert.equal(echo.length, 1);
});

test("R3, R4 every result is an entry: one that named nothing, what was delivered again, an answer in a note's words", () => {
  const notes = [{ note: "可以 开始。", by: lead, at: at(1), replyTo: [6] }, { note: "顺带一提。", by: lead, at: at(2) }];
  const updates = { items: [
    result(1, 0, [v8, pr]), result(2, 3, null), result(3, 4, [v8, pr, v9]), result(4, 5, [answer("可以开始。")]), result(5, 6, [answer("顺带一提。")]),
    result(6, 7, [answer("另一段话。")], null),
  ], more: [] };
  const entries = updateEntries(updates, request(notes), fact);
  assert.deepEqual(entries.map((e) => [e.listed.length, e.reused.length, e.none]), [[2, 0, false], [0, 0, true], [1, 2, false], [0, 0, false], [0, 0, false], [0, 0, false]]);
  assert.deepEqual(entries[2].listed, [v9]);
  assert.deepEqual(entries[3].same, { replyTo: [6] }, "R4: the same words as the reply to #6, spaces aside");
  assert.deepEqual(entries[4].same, { replyTo: null }, "a note naming none: the note above");
  assert.equal(entries[5].same, null, "other words: both said");
  assert.equal(entries[5].by, null, "no record of who: none");
});

test("R-134: a short answer's whole answer goes with its result; one the note in its words shows is said there, once", () => {
  const whole = "**原因**：模板重复读取。\n\n- 未验证：超过 1000 页";
  const notes = [{ note: "已改为缓存。", by: lead, at: at(1), replyTo: [2], detail: { text: whole } }];
  const updates = { items: [
    result(1, 0, [{ ...answer("模板重复读取，已改为缓存。"), detail: { text: whole } }, pr]),
    result(2, 2, [{ ...answer("已改为缓存。"), detail: { text: ` ${whole} ` } }]),
    result(3, 3, [{ ...answer("已改为缓存。"), detail: { text: "另一段完整答复。" } }]),
    result(4, 4, [answer("没有全文。")]),
  ], more: [] };
  const [first, same, other, none] = updateEntries(updates, request(notes), fact);
  assert.deepEqual(first.answer, { title: null, text: "模板重复读取，已改为缓存。", detail: { text: whole } });
  assert.deepEqual(first.listed, [pr], "the answer apart from what it listed");
  assert.deepEqual([same.same, same.answer.detail], [{ replyTo: [2] }, null], "the note in its words shows the same whole answer");
  assert.deepEqual(other.answer.detail, { text: "另一段完整答复。" }, "another whole answer than the note's: said with the result");
  assert.equal(none.answer.detail, null, "an answer alone, as before");
});

test("a cancel with its words is its own record; a reopening with no progress is a record; more names the task once", () => {
  const updates = { items: [
    state(1, 0, "doing", "cancelled"), progress(1, 0, "不做了。"), result(2, 1, [v8], lead, "cancelled"), state(2, 1, "doing", "cancelled"),
    state(3, 2, "cancelled", "doing"),
  ], more: [{ task: "YN-266", kind: "progress" }, { task: "YN-266", kind: "result" }] };
  const entries = updateEntries(updates, request(), fact);
  assert.deepEqual(entries.map((e) => [e.kind, e.to ?? null, e.closing ?? null, e.done ?? null]), [
    ["more", null, null, null], ["state", "cancelled", "不做了。", null], ["result", null, null, false], ["state", "cancelled", null, null], ["state", "reopened", null, null],
  ]);
  assert.equal(updateEntries(null, request(), fact).length, 0, "an older Core: none");
});

test("R5 more than three progress entries of one task in a row fold the older; anything between ends the row", () => {
  const updates = { items: [1, 2, 3, 4, 5].map((n) => progress(n, n, `第 ${n} 步。`)), more: [] };
  const entries = updateEntries(updates, request(), fact);
  const base = [{ kind: "mine", at: T0 }, { kind: "note", at: Date.parse(at(6)) }];
  const merged = threadEntries(base, entries);
  assert.equal(PROGRESS_SHOWN, 3);
  assert.deepEqual(merged.map((e) => e.kind === "fold" ? `fold:${e.updates.length}` : e.kind === "base" ? e.item.kind : e.update.text),
    ["mine", "fold:2", "第 3 步。", "第 4 步。", "第 5 步。", "note"]);
  assert.deepEqual(merged[1].updates.map((u) => u.text), ["第 1 步。", "第 2 步。"], "oldest first when opened");
  // A note between: two rows of three or fewer, none folded.
  const between = threadEntries([...base, { kind: "note", at: Date.parse(at(3.5)) }], entries);
  assert.equal(between.some((e) => e.kind === "fold"), false);
  // Its own entries first at the same time.
  const tie = threadEntries([{ kind: "note", at: Date.parse(at(1)) }], entries.slice(0, 1));
  assert.deepEqual(tie.map((e) => e.kind), ["base", "update"]);
});
