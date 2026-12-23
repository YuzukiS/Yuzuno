// R-118 (YN-298, design v3 §6.2): a front desk note's whole answer as the request's page reads it. Pure: the points by
// verdict, the display kinds a ui block holds, and where the linked Ask stands, which leads to a decision only in the
// round it was linked in (review comment 15936: sectionId and since against the request's own Ask line). Synthetic data.
import test from "node:test";
import assert from "node:assert/strict";
import { detailAsk, detailIndex, detailKinds, followUpNote, hasDetail, pageBlocks, replyOf } from "../src/home/request-blocks.ts";

const NOW = Date.now();
const at = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const desk = { agentId: "lead", name: "Dev Lead" };
const lead = { agentId: "lead", name: "Dev Lead", state: "active" };
const SINCE = at(30);
const NEWER = at(10);

const askSection = (extra = {}) => ({
  id: 345, key: "yn-12/pick", kind: "ask", title: "Pick one", version: 3, owner: lead, updatedAt: at(5), updatedTurnId: "t",
  body: { root: "b", elements: { b: { type: "BriefBody", props: {}, children: [] } } }, attachments: [], refs: {}, seen: null, history: false,
  ask: { question: "Which one?", state: "open", reply: { freeText: true } }, card: { task: { id: "YN-12", title: "YN-12", status: "doing", archived: false } },
  ...extra,
});
const askLine = (extra = {}) => ({ kind: "ask", sectionId: 345, key: "yn-12/pick", title: "Pick one", state: "open", at: SINCE, task: "YN-12", cardSectionId: 300, ...extra });
const link = (extra = {}) => ({ key: "yn-12/pick", sectionId: 345, since: SINCE, title: "Pick one", state: "open", ...extra });
const request = (lines, notes = []) => ({
  id: "req-12", n: 12, text: "Words", textBlocks: null, images: [], files: [], title: "R-12", createdAt: at(60), frontAgentId: "lead",
  messageId: "m12", delivery: "accepted", replies: [], notes, routes: [], cards: [], state: "doing", progress: { cards: 0, ended: 0 }, lines,
});

test("points by verdict: do it, later, not, then those with none, each by number; an empty group is left out", () => {
  const points = [
    { n: 6, title: "Six", verdict: "yes", text: "x" },
    { n: 2, title: "Two", verdict: "later", text: "x" },
    { n: 1, title: "One", verdict: "yes", text: "x" },
    { n: 4, title: "Four", text: "x" },
    { n: 3, title: "Three", verdict: "maybe", text: "x" },
  ];
  assert.deepEqual(detailIndex(points).map((group) => [group.verdict, group.points.map((p) => p.n)]),
    [["yes", [1, 6]], ["later", [2]], [null, [3, 4]]], "an unknown verdict reads as none; no 'no' group");
  assert.deepEqual(detailIndex(undefined), []);
  assert.deepEqual(detailIndex([{ n: 1.5, title: "Half", text: "x" }, { n: 2, text: "untitled" }]), [], "malformed points are not listed");
});

test("the display kinds a ui block holds, as its tools line names them", () => {
  const ui = { root: "r", elements: { r: { type: "Result" }, t: { type: "Table" }, m: { type: "Metrics" }, x: { type: "Text" } } };
  assert.deepEqual(detailKinds(ui), ["Metrics", "Table"]);
  assert.deepEqual(detailKinds({ root: "r", elements: { r: { type: "Result" }, c: { type: "BarChart" } } }), ["BarChart"]);
  assert.deepEqual([detailKinds(null), detailKinds("x"), detailKinds({ elements: [] })], [[], [], []]);
});

test("a whole answer is text, points or a ui block; a link alone, blank text or nothing is none", () => {
  assert.equal(hasDetail({ text: "Words" }), true);
  assert.equal(hasDetail({ points: [{ n: 1, title: "A", text: "x" }] }), true);
  assert.equal(hasDetail({ ui: { root: "r", elements: {} } }), true);
  assert.deepEqual([hasDetail(null), hasDetail(undefined), hasDetail({ text: "  " }), hasDetail({ ask: link() }), hasDetail({ points: [] })],
    [false, false, false, false, false]);
});

test("the linked Ask leads to a decision only in its own round, as this request shows it", () => {
  const sections = [askSection()];
  // No link: for information only while the request shows no open Ask (comment 15936); with one open, nothing is said
  // of deciding, never that nothing is to decide.
  assert.deepEqual(detailAsk(request([askLine()]), undefined, sections), { kind: "unlinked" });
  assert.deepEqual(detailAsk(request([askLine()]), null, sections), { kind: "unlinked" });
  assert.deepEqual(detailAsk(request([askLine({ state: "replied" }), askLine({ sectionId: 346, key: "yn-12/b", state: "resolved" })]), undefined, sections),
    { kind: "none" });
  assert.deepEqual(detailAsk(request([]), undefined, sections), { kind: "none" });
  // Its round, open on the page and on Home: decide, at its key.
  assert.deepEqual(detailAsk(request([askLine()]), link(), sections), { kind: "decide", key: "yn-12/pick", title: "Pick one" });
  // Replied in that round: decided, with the section the answer is read from; it can be landed on while live.
  const replied = askSection({ ask: { question: "Which one?", state: "replied", reply: { freeText: true }, replyText: "B, please" } });
  const decided = detailAsk(request([askLine({ state: "replied" })]), link({ state: "replied" }), [replied]);
  assert.deepEqual([decided.kind, decided.key, decided.section?.ask?.replyText, decided.jump], ["decided", "yn-12/pick", "B, please", true]);
  // Answered, then its task ended (R-84 ③): history keeps it replied, said only.
  const archived = { ...replied, history: true };
  assert.deepEqual([detailAsk(request([askLine({ state: "replied" })]), link({ state: "replied" }), [archived]).jump], [false]);
  // Resolved in its round: handled.
  assert.deepEqual(detailAsk(request([askLine({ state: "resolved" })]), link({ state: "resolved" }), []), { kind: "handled", title: "Pick one" });
});

test("an earlier round, a line the request does not show, reads that disagree or a gone Ask never lead anywhere, and never say no decision", () => {
  const sections = [askSection()];
  const stale = (got) => assert.equal(got.kind, "stale", JSON.stringify(got));
  // Asked again since: Core says reasked; the line on the page is the new round's.
  stale(detailAsk(request([askLine({ at: NEWER, title: "Pick again" })]), link({ state: "reasked" }), sections));
  // The page's line is a newer round than the link, though the link still says open (a read in between).
  stale(detailAsk(request([askLine({ at: NEWER })]), link(), sections));
  // Another section under the same key, or no line on this request (another request shows it, R-118 part 1 fix 2).
  stale(detailAsk(request([askLine({ sectionId: 346 })]), link(), sections));
  stale(detailAsk(request([]), link(), sections));
  // The line and the link disagree.
  stale(detailAsk(request([askLine({ state: "replied" })]), link(), sections));
  // Home's Ask under that key is not what the request's read says: another section, a later state, a new title, or
  // none drawn yet.
  stale(detailAsk(request([askLine()]), link(), [askSection({ id: 999 })]));
  stale(detailAsk(request([askLine()]), link(), [askSection({ ask: { question: "Which one?", state: "replied", reply: { freeText: true } } })]));
  stale(detailAsk(request([askLine()]), link(), [askSection({ title: "Pick one, again" })]));
  stale(detailAsk(request([askLine()]), link(), []));
  stale(detailAsk(request([askLine()]), link(), [askSection({ history: true })])); // an open one only live
  // A link that is not one Core writes.
  stale(detailAsk(request([askLine()]), { key: "yn-12/pick", sectionId: "345", since: SINCE, state: "open", title: "Pick one" }, sections));
  stale(detailAsk(request([askLine()]), link({ state: "later" }), sections));
  // No longer kept on Home.
  assert.deepEqual(detailAsk(request([]), link({ state: "gone" }), []), { kind: "gone", title: "Pick one" });
  for (const got of [detailAsk(request([]), link({ state: "gone" }), []), detailAsk(request([]), link({ state: "reasked" }), [])])
    assert.notEqual(got.kind, "none");
});

test("a note carries its whole answer, its place among the notes and the follow-ups it names, where the first look says it", () => {
  const detail = { text: "Four of six.", points: [{ n: 1, title: "Theme", verdict: "yes", text: "Low cost." }] };
  const notes = [{ note: "On it.", by: desk, at: at(50) }, { note: "Keep ①.", by: desk, at: at(20), replyTo: [1, 2], detail }];
  const r = { ...request([], notes), replies: [1, 2].map((n) => ({ n, text: `#${n}`, textBlocks: null, images: [], files: [], at: at(40 - n),
    messageId: `f${n}`, deliveredTo: [{ agentId: "lead", delivery: "accepted" }] })) };
  assert.deepEqual(replyOf(r, 2), { n: 2, note: "Keep ①.", by: desk, at: at(20), replyTo: [1, 2], detail });
  assert.deepEqual(followUpNote(r, notes[0]), { n: 1, note: "On it.", by: desk, at: at(50), replyTo: null, detail: null });
  const { blocks } = pageBlocks([r], []);
  assert.equal(blocks[0].look.reply?.detail, detail, "the reply to the newest follow-up, with it");
  // Answered by the front desk itself: its fact carries the note.
  const answered = pageBlocks([{ ...request([], [notes[1]]), state: "answered" }], []).blocks[0];
  assert.deepEqual([answered.fact.kind, answered.fact.note?.n, answered.fact.note?.detail], ["answered", 1, detail]);
});
