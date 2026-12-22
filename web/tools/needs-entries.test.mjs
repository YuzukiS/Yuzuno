// Needs you by request (R-107 §2.5): one entry for everything one request of a Project asks of the user, counted by
// entry; each other item its own entry.
import test from "node:test";
import assert from "node:assert/strict";
import { markCounts, needsEntries, needsMark } from "../src/home/needs-entries.ts";

const item = (kind, extra = {}) => ({ kind, projectId: "p1", agentId: "a", agentName: "Agent", title: "t", since: "2026-12-21T00:00:00Z", ...extra });
const keyOf = (i) => `${i.kind}:${i.projectId}:${i.sectionKey ?? i.n ?? i.requestId ?? i.agentId}`;

test("one request's asks, checks and acceptance are one entry, titled by its name; the rest one each", () => {
  const items = [
    item("ask", { sectionKey: "yn-287/local-pick", mode: "decide", request: 105, requestTitle: "Home B 版" }),
    item("approval", { requestId: "r1" }),
    item("ask", { sectionKey: "yn-287/rail", mode: "check", request: 105, requestTitle: "Home B 版" }),
    item("ask", { sectionKey: "prefs", mode: "ask", request: null }),
    item("ask", { sectionKey: "yn-300/a", mode: "ask", request: 105, projectId: "p2", requestTitle: "Other" }),
    item("request", { n: 105, title: "Home B 版 (accept)" }),
  ];
  const entries = needsEntries(items, keyOf);
  assert.deepEqual(entries.map((e) => [e.key, e.request, e.title, e.items.length]), [
    ["request:p1:105", 105, "Home B 版", 3],
    ["approval:p1:r1", null, null, 1],
    ["ask:p1:prefs", null, null, 1],
    ["request:p2:105", 105, "Other", 1],
  ]);
  assert.deepEqual(markCounts(entries[0].items), [["decide", 1], ["check", 1], ["accept", 1]]);
  assert.deepEqual(items.map(needsMark), ["decide", "decide", "check", "decide", "decide", "accept"]);
});

test("an older Core's items, which name no request, are each their own entry", () => {
  const items = [item("ask", { sectionKey: "a" }), item("ask", { sectionKey: "b" })];
  assert.equal(needsEntries(items, keyOf).length, 2);
});
