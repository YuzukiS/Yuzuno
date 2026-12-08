// A Home report's model (T-18): the summary its author named, the page's
// parts, its outline and figures, and where a report link's version is on
// Home now. Synthetic sections only.
import test from "node:test";
import assert from "node:assert/strict";
import { figuresOf, linkTo, outlineOf, partsOf, reportPlace, reportRequests, summaryOf } from "../src/home/report/report-model.ts";

const owner = { agentId: "a", name: "Mori", state: "active" };
const md = (text) => ({ type: "Markdown", props: { text } });
const elements = {
  answer: md("Model B lowers validation loss by 4% on the synthetic set."),
  holds: { type: "Checklist", props: { items: [{ id: "d", text: "Definition v2", done: true }] } },
  loss: { type: "Metrics", props: { items: [{ label: "Validation loss", value: 0.412 }] } },
  method: { type: "Group", props: { title: "Method" }, children: ["method-text"] },
  "method-text": md("Three seeds per arm."),
  evidence: { type: "Group", props: { title: "Evidence" }, children: ["curve", "runs"] },
  curve: { type: "LineChart", props: { id: "curve", title: "Loss by step", x: { label: "step" }, y: { label: "loss" }, series: [] } },
  runs: { type: "Table", props: { id: "runs", title: "Runs", columns: [{ key: "m", label: "Model" }], rows: [{ id: "a", cells: { m: "A" } }, { id: "b", cells: { m: "B" } }] } },
  plain: { type: "Group", props: {}, children: ["note"] },
  note: md("An untitled note."),
  refs: { type: "Sources", props: { items: [{ id: "s", label: "Run log", href: "https://example.test/log" }] } },
  shot: { type: "Attachments", props: { items: [{ name: "a.png" }] } },
  shots: { type: "Attachments", props: { items: [{ name: "a.png" }, { name: "b.png" }] } },
};
const section = (key, id, version, top, props = {}, extra = {}) => ({
  id, key, kind: "report", title: `About ${key}`, version, owner, updatedAt: "2026-11-02T10:00:00Z", updatedTurnId: null,
  body: { root: "body", elements: { body: { type: "BriefBody", props, children: top }, ...elements } },
  attachments: [], refs: {}, seen: null, history: false, ...extra,
});
const all = ["answer", "holds", "loss", "method", "evidence", "plain", "refs", "shot"];

test("the page leads with the summary its author named, each block once, then the rest in order with sources and files beside it", () => {
  const report = section("eval", 7, 3, all, { summary: { lead: "answer", visual: "loss", conditions: "holds", size: "wide" }, details: ["method"] });
  const parts = partsOf(report);
  assert.deepEqual(parts.summary, { lead: "answer", visual: "loss", conditions: "holds", forYou: null, progress: null, relay: null, size: "wide" });
  assert.deepEqual(parts.flow, ["method", "evidence", "plain"]);
  assert.deepEqual(parts.sources, ["refs"]);
  assert.deepEqual(parts.attachments, ["shot"]);
  assert.deepEqual([...parts.details], ["method"]);
  // The outline names titled Groups and figures; the figures list finds nested ones by their part.
  assert.deepEqual(outlineOf(report, parts.flow), [{ id: "method", title: "Method" }, { id: "evidence", title: "Evidence" }]);
  assert.deepEqual(figuresOf(report, parts.flow), [
    { id: "evidence", title: "Loss by step", kind: "chart" },
    { id: "evidence", title: "Runs", kind: "table", rows: 2 },
  ]);
});

test("R-38 a summary's progress names the Plan of what the card's task delivers, shown in the author's order", () => {
  const steps = [{ id: "model", text: "Request model — states and next step", state: "done", prs: [1121] }, { id: "view", text: "Progress bar", state: "doing" }];
  const report = (progress, block) => {
    const value = section("yn-9", 9, 2, ["answer", "plan", "holds"], { summary: { lead: "answer", progress, size: "wide" } });
    value.body.elements.plan = block ?? { type: "Plan", props: { steps } };
    return value;
  };
  const parts = partsOf(report("plan"));
  assert.deepEqual(parts.summary, { lead: "answer", visual: null, conditions: null, forYou: null, progress: "plan", relay: null, size: "wide" });
  assert.deepEqual(parts.flow, ["plan", "holds"], "the page keeps the Plan where its author put it");
  // One that is no Plan of the root's own is taken as none; the rest of the summary still holds.
  assert.equal(summaryOf(report("holds"))?.progress, null, "a Checklist is no Plan");
  assert.equal(summaryOf(report("missing"))?.progress, null);
  assert.equal(summaryOf(report("method-text"))?.progress, null, "not the root's own");
  assert.equal(summaryOf(report("plan"))?.lead, "answer");
});

test("R-38 §2.2 a summary's relay names the Plan of the hand-offs planned after the outcomes; never the progress Plan", () => {
  const relayed = (relay) => {
    const value = section("yn-9", 9, 2, ["answer", "plan", "next"], { summary: { lead: "answer", progress: "plan", relay, size: "wide" } });
    value.body.elements.plan = { type: "Plan", props: { steps: [{ id: "model", text: "Request model", state: "done" }] } };
    value.body.elements.next = { type: "Plan", props: { steps: [{ id: "release", text: "Release", state: "todo" }] } };
    return value;
  };
  assert.deepEqual(summaryOf(relayed("next")), { lead: "answer", visual: null, conditions: null, forYou: null, progress: "plan", relay: "next", size: "wide" });
  assert.deepEqual(partsOf(relayed("next")).flow, ["plan", "next"], "the page keeps both where their author put them");
  assert.equal(summaryOf(relayed("plan"))?.relay, null, "the progress Plan is no relay");
  assert.equal(summaryOf(relayed("answer"))?.relay, null, "a Markdown is no Plan");
  assert.equal(summaryOf(relayed(undefined))?.relay, null);
});

test("a body that names no summary is shown as written: nothing lifted, guessed or folded", () => {
  const legacy = section("old", 1, 1, all);
  const parts = partsOf(legacy);
  assert.equal(parts.summary, null);
  assert.deepEqual(parts.flow, ["answer", "holds", "loss", "method", "evidence", "plain"]);
  assert.deepEqual([...parts.details], []);
  assert.equal(summaryOf({ ...legacy, body: null }), null);
});

test("a summary or details that do not hold are taken as none, never half-applied", () => {
  const named = (props) => partsOf(section("d", 4, 1, all, props));
  for (const summary of [{ lead: "method" }, { lead: "method-text" }, { lead: "answer", visual: "plain" }, { lead: "answer", visual: "shots" },
    { lead: "answer", visual: "answer" }, { lead: "answer", conditions: "loss" }, { visual: "loss" }, ["answer", "loss"], "answer"])
    assert.equal(named({ summary }).summary, null, JSON.stringify(summary));
  // One file is the figure only when Core keeps it as an image; otherwise it stays among the attachments.
  const withFile = (kind) => partsOf(section("d", 4, 1, all, { summary: { lead: "answer", visual: "shot" } },
    { attachments: [{ name: "a.png", kind, mime: "", size: 1, snapshot: true, mayChange: false, takenAt: "" }] }));
  // A summary kept from before sizes were named has none.
  assert.deepEqual(withFile("image").summary, { lead: "answer", visual: "shot", conditions: null, forYou: null, progress: null, relay: null, size: null });
  assert.deepEqual(withFile("text").summary, { lead: "answer", visual: null, conditions: null, forYou: null, progress: null, relay: null, size: null });
  assert.deepEqual(withFile("text").attachments, ["shot"]);
  // details: only titled Groups directly under the root, never a summary block.
  assert.deepEqual([...named({ details: ["plain", "note", "answer", "method", "missing"] }).details], ["method"]);
  assert.deepEqual([...named({ summary: { lead: "answer" }, details: ["answer"] }).details], []);
});

const live = (version, extra) => section("eval", 7, version, ["answer"], {}, extra);
const kept = (id, version, reason) => section("eval", id, version, ["answer"], {}, { history: true, historyReason: reason });
const panel = (sections, history = [], teamSections) => ({
  project: { id: "p1", name: "atlas-notes" }, agents: {}, errors: [], pending: [], jobs: [], unseen: 0, missing: [],
  brief: { version: 1, sections, history, ...(teamSections ? { teamSections } : {}) },
});
const link = (version, sectionId) => ({ key: "eval", version, ...(sectionId === undefined ? {} : { sectionId }) });

test("a report link shows only its very version, live or in History, and otherwise names the versions there are", () => {
  assert.deepEqual(reportPlace(link(3, 7), panel([live(3)])), { kind: "found", section: live(3), newer: null });
  assert.deepEqual(reportPlace(link(3, 7), panel([], [], [live(3)])), { kind: "found", section: live(3), newer: null });
  // Live at a later version, the linked one kept in History: that one, and the newer.
  assert.deepEqual(reportPlace(link(3, 7), panel([live(5)], [kept(7, 3, "seen")])), { kind: "found", section: kept(7, 3, "seen"), newer: live(5) });
  // Not kept: never another version under its link, but the versions there are.
  assert.deepEqual(reportPlace(link(3, 7), panel([live(5)])), { kind: "unavailable", versions: [live(5)] });
  assert.deepEqual(reportPlace(link(3, 7), panel([], [kept(7, 4, "resolved"), kept(7, 6, "seen")])),
    { kind: "unavailable", versions: [kept(7, 6, "seen"), kept(7, 4, "resolved")] });
  // The key written anew is another section: never shown as the one linked.
  assert.deepEqual(reportPlace(link(3, 7), panel([section("eval", 8, 3, ["answer"])], [kept(9, 3, "removed")])), { kind: "unknown", current: 3 });
  assert.deepEqual(reportPlace(link(3, 7), panel([])), { kind: "unknown", current: null });
  assert.deepEqual(reportPlace(link(3, 7), undefined), { kind: "gone" });
});

test("without an identity, only the very version under the key is provably the one linked", () => {
  assert.deepEqual(reportPlace(link(3), panel([live(3)])), { kind: "found", section: live(3), newer: null });
  assert.deepEqual(reportPlace(link(3), panel([live(5)])), { kind: "unknown", current: 5 });
  const removed = kept(7, 3, "removed");
  assert.deepEqual(reportPlace(link(3), panel([live(5)], [removed])), { kind: "found", section: removed, newer: null });
});

test("a card's report link carries the section's identity when Core gave one", () => {
  assert.deepEqual(linkTo("p1", live(3)), { projectId: "p1", key: "eval", version: 3, sectionId: 7 });
  const { id: _id, ...older } = live(3);
  assert.deepEqual(linkTo("p1", older), { projectId: "p1", key: "eval", version: 3 });
});

test("YN-16 a summary's visual may be a Group of inputs, the card's live figure", () => {
  const report = (box) => ({
    key: "scones", kind: "report", title: "Scones", version: 1,
    body: { root: "body", elements: {
      body: { type: "BriefBody", props: { summary: { lead: "lead", visual: "box", size: "wide" } }, children: ["lead", "box"] },
      lead: { type: "Markdown", props: { text: "Scales." } },
      box,
      vegan: { type: "Switch", props: { name: "vegan", label: "Vegan", value: false } },
      note: { type: "Markdown", props: { text: "Oil." } },
    } },
  });
  assert.deepEqual(summaryOf(report({ type: "Group", props: {}, children: ["vegan", "note"] })), { lead: "lead", visual: "box", conditions: null, forYou: null, progress: null, relay: null, size: "wide" });
  assert.equal(summaryOf(report({ type: "Group", props: {}, children: ["note"] })), null, "a Group of no input is no figure");
});

test("YN-113 R6 a Tabs is a part of the page's outline by its label; its figures are found under it", () => {
  const tabs = (props) => section("digest", 7, 1, ["answer", "more"], {}, {
    body: { root: "body", elements: { ...elements, body: { type: "BriefBody", props: {}, children: ["answer", "more"] }, more: { type: "Tabs", props, children: ["method", "evidence"] } } },
  });
  const labelled = tabs({ id: "more", label: "Categories" });
  assert.deepEqual(outlineOf(labelled, partsOf(labelled).flow), [{ id: "more", title: "Categories" }]);
  assert.deepEqual(figuresOf(labelled, partsOf(labelled).flow).map((entry) => [entry.id, entry.title]), [["more", "Loss by step"], ["more", "Runs"]]);
  const bare = tabs({ id: "more" });
  assert.deepEqual(outlineOf(bare, partsOf(bare).flow), [], "without a label it has no name of its own to list");
});

test("R-82: the requests a report's card came from, each once, by number; none for a card no request was routed to", () => {
  const card = (requests) => ({ task: { id: "YN-1", title: "t", status: "done", archived: false }, responsible: null,
    handoffs: { requests, events: [] } });
  const asked = (n, title, merged = false) => ({ n, title, at: "2026-11-02T10:00:00Z", merged, messageId: `m${n}` });
  assert.deepEqual(reportRequests({ card: card([asked(79, " Standalone check "), asked(77, null, true), asked(79, "again")]) }),
    [{ n: 77, title: null }, { n: 79, title: "Standalone check" }]);
  assert.deepEqual(reportRequests({ card: card([]) }), []);
  assert.deepEqual(reportRequests({ card: { task: { id: "YN-2" }, responsible: null } }), [], "a card no request was routed to");
  assert.deepEqual(reportRequests({ key: "lead-note" }), [], "no task's card");
  assert.deepEqual(reportRequests(null), []);
});
