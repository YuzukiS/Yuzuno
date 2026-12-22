// R-115, design D §3–4: a project's card on the whole of Home counts its requests as its page does (pageBlocks), from
// the first page Core gives: each request once, whatever its Asks; whether that page may have left open ones out; and
// none of it read from History. Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import { KEPT_MAX, projectSummary, summaryRead } from "../src/home/project-summary.ts";
import { blockCounts, pageBlocks } from "../src/home/request-blocks.ts";

const NOW = Date.now();
const at = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const lead = { agentId: "lead", name: "Dev Lead", state: "active" };
const desk = { agentId: "lead", name: "Dev Lead" };
const runner = { agentId: "x1", name: "YN-1 · 实现", kind: "executor", state: "running" };

let ids = 500;
function section(key, kind, title, extra = {}) {
  return {
    id: ids++, key, kind, title, version: 1, owner: lead, updatedAt: at(30), updatedTurnId: "t",
    body: { root: "body", elements: { body: { type: "BriefBody", props: {} } } },
    attachments: [], refs: {}, seen: null, history: false, ...extra,
  };
}
const binding = (task, status = "doing") => ({ task: { id: task, title: task, status, archived: false }, responsible: runner });
const openAsk = (key, task) => section(key, "ask", `Ask ${key}`, {
  ask: { question: `Decide ${key}?`, reply: { freeText: true }, state: "open" }, card: binding(task),
});
function card(task, status = "doing", blocker = null) {
  return {
    sectionId: null, key: task.toLowerCase(), title: task, live: true, responsible: runner, result: null, deliverables: null,
    task: { id: task, status, archived: false, progress: null, blocker },
  };
}
function request(n, state, cards = [], extra = {}) {
  return {
    id: `req-${n}`, n, text: `R-${n} words`, textBlocks: null, images: [], files: [], title: `R-${n}`, createdAt: at(1000 - n),
    frontAgentId: "lead", messageId: `m${n}`, delivery: "accepted", replies: [],
    notes: [{ note: "Routed.", by: desk, at: at(999 - n) }], routes: [], cards, state,
    progress: { cards: cards.length, ended: 0 }, lines: [], ...extra,
  };
}
const read = (requests, extra = {}) => summaryRead({ requests, hasMore: false, kept: [], keptPresent: true, ...extra });

test("a request both on the page and kept beside it is counted once", () => {
  const first = [request(30, "doing", [card("YN-30")]), request(29, "waiting")];
  const kept = [request(29, "waiting"), request(12, "doing", [card("YN-12")]), request(12, "doing", [card("YN-12")])];
  const r = summaryRead({ requests: first, hasMore: true, kept, keptPresent: true });
  assert.deepEqual(r.requests.map((x) => x.n), [30, 29, 12]);
  assert.deepEqual(projectSummary(r, []), { open: 3, needs: 0, doing: 3, waiting: 0, read: 3, limited: false });
});

test("a request with two open Asks is one request that needs you", () => {
  const r = read([request(5, "doing", [card("YN-5")])]);
  const s = projectSummary(r, [openAsk("yn-5/a", "YN-5"), openAsk("yn-5/b", "YN-5")]);
  assert.equal(s.needs, 1);
  assert.equal(s.open, 1);
});

test("each state counts in the project page's group; done ones are read but not open", () => {
  const requests = [
    request(1, "waiting"), // the front desk has it: in progress
    request(2, "doing", [card("YN-2")]), // in progress
    request(3, "doing", [card("YN-3", "doing", "Waits for core.45")]), // in progress, waiting on a condition
    request(4, "doing", [card("YN-4")]), // an open Ask of its own task: needs you
    request(5, "ended", [card("YN-5", "done")]), // to accept: needs you
    request(6, "answered", [], { notes: [{ note: "Answered.", by: desk, at: at(3) }] }), // answered: needs you
    request(7, "waiting", [], { delivery: "rejected" }), // words not delivered: needs you
    request(8, "done", [card("YN-8", "done")], { confirmedAt: at(1) }), // done
    // followed up after its delivery (R-61): back in progress until something new is delivered
    request(9, "ended", [card("YN-9", "done")], { reopenedBy: 2 }),
  ];
  const sections = [openAsk("yn-4/ask", "YN-4")];
  const s = projectSummary(read(requests), sections);
  assert.deepEqual(s, { open: 8, needs: 4, doing: 4, waiting: 1, read: 9, limited: false });
  // The project page's own count of the same requests: its Requests tab (needs + in progress) and its groups.
  const page = blockCounts(pageBlocks(requests, sections).blocks);
  assert.equal(s.open, page.needs + page.doing);
  assert.equal(s.needs, page.needs);
  assert.equal(s.doing, page.doing);
});

test("an open Ask of a task another request is shown under counts there, not here", () => {
  const shared = card("YN-40");
  const requests = [request(40, "doing", [shared]), request(41, "doing", [shared])];
  const s = projectSummary(read(requests), [openAsk("yn-40/ask", "YN-40")]);
  assert.deepEqual([s.needs, s.doing], [1, 1]);
});

test("History's entries change nothing: an archived card holds no open Ask, and the task's state comes with the request", () => {
  const requests = [request(1, "doing", [card("YN-1", "doing", "Waits for review")]), request(2, "ended", [card("YN-2", "done")]),
    request(3, "doing", [card("YN-3")])];
  const live = [openAsk("yn-3/ask", "YN-3")];
  const history = [
    section("yn-2", "report", "Delivered", { history: true, historyReason: "archived", seen: { version: 1, at: at(5) }, card: binding("YN-2", "done") }),
    section("yn-1/old", "ask", "Old question", { history: true, historyReason: "resolved", card: binding("YN-1"),
      ask: { question: "Old?", reply: { freeText: true }, state: "resolved" } }),
    section("yn-3/was", "ask", "Earlier question", { history: true, historyReason: "resolved", card: binding("YN-3"),
      ask: { question: "Earlier?", reply: { freeText: true }, state: "open" } }),
  ];
  assert.deepEqual(projectSummary(read(requests), live), projectSummary(read(requests), [...live, ...history]));
  assert.deepEqual(projectSummary(read(requests), live), { open: 3, needs: 2, doing: 1, waiting: 1, read: 3, limited: false });
});

test("whether the first page may have left open requests out, from what Core said (design D §4)", () => {
  const first = [request(70, "doing", [card("YN-70")])];
  const keptFull = Array.from({ length: KEPT_MAX }, (_, i) => request(i + 1, "doing", [card(`YN-${i + 1}`)]));
  // No more pages: every request was read, whatever kept says.
  assert.equal(summaryRead({ requests: first, hasMore: false, kept: [], keptPresent: false }).limited, false);
  assert.equal(summaryRead({ requests: first, hasMore: false, kept: keptFull, keptPresent: true }).limited, false);
  // More pages and an explicit, empty kept: none of the older ones is going on.
  assert.equal(summaryRead({ requests: first, hasMore: true, kept: [], keptPresent: true }).limited, false);
  // More pages, no kept at all (a Core from before YN-237): nothing is known of the older ones.
  assert.equal(summaryRead({ requests: first, hasMore: true, kept: [], keptPresent: false }).limited, true);
  // More pages and as many kept as Core lists at most: there may be more.
  assert.equal(summaryRead({ requests: first, hasMore: true, kept: keptFull.slice(1), keptPresent: true }).limited, false);
  assert.equal(summaryRead({ requests: first, hasMore: true, kept: keptFull, keptPresent: true }).limited, true);
});

test("limited, the open count is the open requests read, the read count every one: 61+ of 70; none open read is not all done", () => {
  // 20 on the first page, 50 kept beside it: 9 of them done.
  const all = Array.from({ length: 70 }, (_, i) => {
    const n = 200 - i;
    return i % 8 === 3 && i < 72 ? request(n, "done", [card(`YN-${n}`, "done")], { confirmedAt: at(1) }) : request(n, "doing", [card(`YN-${n}`)]);
  });
  assert.equal(all.filter((r) => r.state === "done").length, 9);
  const r = summaryRead({ requests: all.slice(0, 20), hasMore: true, kept: all.slice(20), keptPresent: true });
  const s = projectSummary(r, []);
  assert.deepEqual([s.open, s.read, s.limited], [61, 70, true]);
  const done = all.map((x) => ({ ...x, state: "done", confirmedAt: at(1), cards: [card(`YN-${x.n}`, "done")] }));
  const none = projectSummary(summaryRead({ requests: done.slice(0, 20), hasMore: true, kept: [], keptPresent: false }), []);
  assert.deepEqual([none.open, none.read, none.limited], [0, 20, true]);
});

test("a project that never had a request reads none, and is not limited", () => {
  assert.deepEqual(projectSummary(read([]), []), { open: 0, needs: 0, doing: 0, waiting: 0, read: 0, limited: false });
});
