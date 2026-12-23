import "./jsdom-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { JSDOM, VirtualConsole } from "jsdom";

// R-118 (YN-298, design v3 §6): a front desk note's whole answer on a request's block, the real components over the
// blocks request-blocks.ts makes, in English and Chinese. Under the reply to the newest follow-up, under the project's
// reply while no task wrote anything (R-43), under the front desk's own answer, and once in the conversation: its
// points by verdict, a toggle and where its Ask stands; opened in place, its cleaned text, its display-only ui block and
// its numbered points; hidden from its foot or with Escape, the focus back on its toggle. A note without one is drawn as
// before. Synthetic data only; nothing is sent.
const root = fileURLToPath(new URL("../", import.meta.url));
const cache = path.join(root, "node_modules/.cache");
await mkdir(cache, { recursive: true });
const fixture = await mkdtemp(path.join(cache, "reply-detail-"));
let bundle;
try {
  const entry = path.join(fixture, "entry.tsx");
  await writeFile(
    entry,
    `import React, {useState} from 'react';
import {flushSync} from 'react-dom';
import {createRoot} from 'react-dom/client';
import {RequestBlockView, useAsksUpFront} from ${JSON.stringify(path.join(root, "src/home/RequestBlocks.tsx"))};
import {pageBlocks} from ${JSON.stringify(path.join(root, "src/home/request-blocks.ts"))};
import {CardAgents} from ${JSON.stringify(path.join(root, "src/home/card-responsible.ts"))};
import {ReportOpen} from ${JSON.stringify(path.join(root, "src/home/report/report-open.ts"))};
const root=createRoot(document.getElementById('root'));
window.calls=[];
function Page({requests, sections, readOnly}) {
  const {blocks} = pageBlocks(requests, sections);
  const [open, setOpen] = useState(new Set(window.opened || []));
  const [views, setViews] = useState(new Map(window.views || []));
  const toggle = (key) => setOpen((was) => { const next = new Set(was); if (!next.delete(key)) next.add(key); return next; });
  const show = (key, to) => { setViews((was) => new Map(was).set(key, to)); setOpen((was) => new Set(was).add(key)); };
  const upFront = useAsksUpFront(blocks.flatMap((block) => block.asks));
  const common = {projectId: 'p1', workspaceId: 'ws', agents: window.agents, readOnly: !!readOnly, onSeen: async () => {}, onChanged: () => {},
    onReport: (link) => window.calls.push({report: link}), upFront};
  return <div className="home-view">{blocks.map((block) => <RequestBlockView key={block.key} block={block} open={open.has(block.key)}
    onToggle={() => toggle(block.key)} view={views.get(block.key)} onView={(to) => show(block.key, to)}
    onShowThread={(n) => show('r' + n, 'thread')} onAction={(action, n, key) => window.calls.push({action, n, key: key ?? null})}
    onShowBlock={(n) => window.calls.push({show: n})} onDecide={(key) => window.calls.push({decide: key})} common={common}/>)}</div>;
}
window.renderPage=(props)=>flushSync(()=>root.render(<CardAgents.Provider value={new Map(window.agents.map((a)=>[a.id,a]))}>
  <ReportOpen.Provider value={() => {}}><Page {...props}/></ReportOpen.Provider></CardAgents.Provider>));`,
  );
  const result = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [react()],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: { write: false, lib: { entry, name: "ReplyDetail", formats: ["iife"] } },
  });
  bundle = (Array.isArray(result) ? result[0] : result).output.find((item) => item.type === "chunk").code;
} finally {
  await rm(fixture, { recursive: true, force: true });
}

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const base = { model: "m", color: "sage", cwd: "/w/atlas", goal: "", createdAt: "2026-11-12T00:00:00Z", updatedAt: "",
  unreadCount: 0, pendingCount: 0, lastSeq: 1, reviewedSeq: 1, projectId: "p1", harness: "codex" };
const agents = [
  { ...base, id: "d", name: "Dev Lead", kind: "lead", status: "idle" },
  { ...base, id: "x", name: "YN-120 · Build", kind: "executor", status: "working",
    executor: { agentId: "x", state: "running", task: { id: "YN-120", title: "Settings", shortName: "Build" }, dispatchedAt: ago(30) } },
];
const desk = { agentId: "d", name: "Dev Lead" };
const lead = { agentId: "d", name: "Dev Lead", state: "active" };
const builder = { agentId: "x", name: "YN-120 · Build", kind: "executor", state: "running" };
const SINCE = ago(25);
let id = 300;
const section = (key, kind, title, minutes, extra = {}) => ({
  id: id++, key, kind, title, version: 2, owner: lead, updatedAt: ago(minutes), updatedTurnId: "t",
  body: { root: "body", elements: { body: { type: "BriefBody", props: {}, children: ["a"] }, a: { type: "Markdown", props: { text: `${title}.` } } } },
  attachments: [], refs: {}, seen: null, history: false, ...extra,
});
const bind = (task, status = "doing") => ({ task: { id: task, title: task, status, archived: false }, responsible: builder });
const routed = (s, task, status = "doing") => ({
  sectionId: s?.id ?? null, key: s?.key ?? null, title: s?.title ?? null, live: !!s, task: { id: task, status, archived: false }, responsible: builder,
});
const follow = (n, minutes, text) => ({ n, text, textBlocks: null, images: [], files: [], at: ago(minutes), messageId: `f${n}`,
  deliveredTo: [{ agentId: "d", name: "Dev Lead", delivery: "accepted" }] });
const request = (n, minutes, state, cards, extra = {}) => ({
  id: `req-${n}`, n, text: `Words of R-${n}`, textBlocks: null, images: [], files: [], title: `Request ${n}`, createdAt: ago(minutes),
  frontAgentId: "d", messageId: `m${n}`, delivery: "accepted", replies: [], notes: [], routes: [], cards, state,
  progress: { cards: cards.length, ended: 0 }, lines: [], ...extra,
});

/** A display-only block as Core keeps it: a result, two metrics and a table Core left selectable by mistake. */
const ui = () => ({
  root: "r",
  elements: {
    r: { type: "Result", props: { title: "Cost of each option", summary: "Four of six are worth it." }, children: ["m", "t"] },
    m: { type: "Metrics", props: { items: [{ label: "Options", value: "6" }, { label: "Kept", value: "4" }] } },
    t: { type: "Table", props: { id: "options", title: "Options", selectable: true,
      columns: [{ key: "name", label: "Option" }, { key: "cost", label: "Cost" }],
      rows: [{ id: "a", cells: { name: "Theme", cost: "low" } }, { id: "b", cells: { name: "Size", cost: "high" } }] } },
  },
});
const UNSAFE = 'Four of six. <img src="https://evil.test/x.png" onerror="window.pwned=1"><script>window.pwned=2</script>'
  + ' [see](javascript:window.pwned=3) <form><input name="q"><button>Send</button></form> **done**';
const points = () => [
  { n: 6, title: "Folded details", verdict: "yes", text: "Keep: it costs a line." },
  { n: 2, title: "Bigger type", verdict: "later", text: "After the theme." },
  { n: 1, title: "Theme toggle", verdict: "yes", text: "Low cost, asked twice." },
  { n: 5, title: "Animated bar", verdict: "no", text: "Motion for nothing." },
  { n: 3, title: "Shorter titles", text: "Either way." },
];

/**
 * R-20: follow-up #1 and #2 answered by one note with its whole answer, linked to the open Ask of its task in its round.
 * R-21: a short answer, no whole answer. R-22: answered by the front desk alone, a whole answer for information.
 * R-23: routed, no word of its task yet (R-43), the project's reply with points only, its Ask answered.
 */
function fixtures({ askState = "open", line = {}, sectionAsk = {}, linkState, detail20 = {}, sectionsOnly = false } = {}) {
  id = 300;
  const card20 = section("yn-120", "status", "Two options drawn", 40, { status: { asOf: ago(40), validFor: 3600, stale: false }, card: bind("YN-120") });
  const ask20 = section("yn-120/pick", "ask", "Which to keep", 25, {
    owner: { agentId: "x", name: "YN-120 · Build", state: "active" }, card: bind("YN-120"),
    ask: { question: "Keep which?", state: askState, reply: { options: [1, 2, 3, 4].map((n) => ({ id: `o${n}`, label: `Option ${n}` })), freeText: true },
      since: SINCE, ...(askState !== "open" ? { repliedAt: ago(5), replyText: "Keep ①⑥, and do ② after the theme work is merged." } : {}), ...sectionAsk },
  });
  const ask23 = section("yn-123/q", "ask", "Go ahead?", 20, {
    card: bind("YN-123"), ask: { question: "Go ahead?", state: "resolved", reply: { freeText: true }, repliedAt: ago(15), replyText: "Yes" },
  });
  const long = "A short answer that runs on. ".repeat(12).trim();
  const since23 = ago(20);
  const requests = [
    request(20, 60, "doing", [routed(card20, "YN-120")], {
      replies: [follow(1, 30, "Which of the six?"), follow(2, 28, "And the cost?")],
      notes: [{ note: "On it.", by: desk, at: ago(59) },
        { note: "Keep ①⑥, ② later, ⑤ no.", by: desk, at: ago(20), replyTo: [1, 2],
          detail: { text: UNSAFE, points: points(), ui: ui(), ask: { key: ask20.key, sectionId: ask20.id, since: SINCE, title: ask20.title, state: linkState ?? askState }, ...detail20 } }],
      lines: [{ kind: "ask", sectionId: ask20.id, key: ask20.key, title: ask20.title, state: askState, at: SINCE, task: "YN-120", cardSectionId: card20.id, ...line }],
    }),
    request(21, 50, "doing", [routed(null, "YN-121")], {
      replies: [follow(1, 30, "Is it done?")], notes: [{ note: long, by: desk, at: ago(20), replyTo: [1] }],
    }),
    request(22, 45, "answered", [], { notes: [{ note: "No: export already covers it.", by: desk, at: ago(10), detail: { text: "## Why\nThe export covers **both** formats." } }] }),
    request(23, 40, "doing", [routed(null, "YN-123")], {
      notes: [{ note: "Routed with three points.", by: desk, at: ago(10), detail: {
        points: [{ n: 1, title: "Scope", text: "Settings only." }, { n: 2, title: "Order", text: "Core first." }],
        ask: { key: ask23.key, sectionId: ask23.id, since: since23, title: ask23.title, state: "resolved" } } }],
      lines: [{ kind: "ask", sectionId: ask23.id, key: ask23.key, title: ask23.title, state: "resolved", at: since23, task: "YN-123", cardSectionId: null }],
    }),
  ];
  // R-23's Ask was resolved, so Home no longer shows it (a resolved Ask leaves the Brief); its request's line still says it.
  return sectionsOnly ? [card20, ask20] : { requests, sections: [card20, ask20] };
}

function mount({ lang = "en", readOnly = false, opened = [], views = [], data = fixtures() } = {}) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error.message));
  virtualConsole.on("error", (error) => errors.push(String(error)));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "https://reply-detail.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole,
  });
  const { window } = dom;
  window.Range.prototype.getClientRects ||= () => [];
  window.Range.prototype.getBoundingClientRect ||= () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 });
  window.HTMLElement.prototype.scrollTo = function () {};
  window.HTMLElement.prototype.scrollIntoView = function () {};
  window.matchMedia = (query) => ({ media: query, matches: false, addEventListener() {}, removeEventListener() {} });
  window.localStorage.setItem("yuzuno.language", JSON.stringify({ language: lang === "zh" ? "zh-Hans" : "en" }));
  window.agents = agents;
  window.opened = opened;
  window.views = views;
  window.fetch = async () => ({ ok: false, status: 500, json: async () => ({}), text: async () => "" });
  window.eval(bundle);
  window.renderPage({ ...data, readOnly });
  const document = window.document;
  const block = (n) => document.querySelector(`[data-request-block="${n}"]`);
  const text = (el) => el?.textContent.replace(/\s+/g, " ").trim() ?? "";
  return { window, document, errors, block, text, calls: () => JSON.parse(JSON.stringify(window.calls)) };
}

const detailOf = (page, n, place = "look") => page.block(n).querySelector(`.reply-detail[data-place="${place}"]`);
const toggleOf = (el) => el.querySelector(".reply-toggle");
const idsUnique = (document) => {
  const ids = [...document.querySelectorAll("[id]")].map((el) => el.id);
  return ids.filter((one, i) => ids.indexOf(one) !== i);
};

test("a reply without a whole answer is drawn as before: three lines with More, no index, no toggle", () => {
  const page = mount();
  const line = page.block(21).querySelector('.request-look-line[data-look="project"]');
  assert.ok(line, "the reply to follow-up #1");
  assert.equal(line.querySelector(".reply-detail, .reply-index, .reply-toggle"), null);
  assert.equal(line.querySelector(".request-look-said").dataset.open, undefined, "cut to its lines, as before");
  assert.equal(page.block(21).querySelector(".request-look-also"), null);
  assert.equal(page.document.querySelectorAll(".reply-detail").length, 3, "R-20, R-22 and R-23 only");
  assert.deepEqual(page.errors, []);
});

test("folded: the note whole, its points by verdict, a toggle that says what it holds, and its Ask to decide", () => {
  const page = mount();
  const line = page.block(20).querySelector('.request-look-line[data-look="project"]');
  assert.equal(line.querySelector(".request-look-said").dataset.open, "", "with a whole answer, the note is never cut");
  assert.equal(page.text(line.querySelector(".request-look-said")), "Keep ①⑥, ② later, ⑤ no.");
  assert.equal(page.text(line.querySelector(".request-look-also")), "Also replies to #1", "it replies to #2 and #1");
  const detail = detailOf(page, 20);
  const index = detail.querySelector('.reply-index[role="list"]');
  assert.deepEqual([...index.querySelectorAll('[role="listitem"]')].map((group) =>
    [group.dataset.verdict, page.text(group.querySelector(".reply-index-name")), [...group.querySelectorAll(".reply-index-item")].map((item) =>
      item.querySelector('[aria-hidden="true"]').textContent + item.lastChild.textContent)]),
  [["yes", "Recommended", ["1Theme toggle", "6Folded details"]], ["later", "Later", ["2Bigger type"]], ["no", "Not recommended", ["5Animated bar"]],
    ["none", "Points", ["3Shorter titles"]]]);
  assert.ok(index.querySelector(".sr-only"), "each number read as a number");
  const toggle = toggleOf(detail);
  assert.equal(page.text(toggle), "Full answer · 5 points · with metrics, a table");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(toggle.getAttribute("aria-controls"), null);
  assert.equal(detail.querySelector(".reply-body"), null, "folded: nothing of its body drawn");
  const ask = detail.querySelector(".reply-ask");
  assert.equal(ask.tagName, "BUTTON");
  assert.equal(page.text(ask), "Needs your decision ↑");
  assert.equal(ask.getAttribute("aria-label"), "Decide: Which to keep");
  ask.click();
  assert.deepEqual(page.calls(), [{ decide: "yn-120/pick" }], "lands on its Ask, in its round; nothing is sent");
  assert.deepEqual(page.errors, []);
});

test("opened in place: cleaned text, a display-only ui block, numbered points; hidden from its foot or with Escape, the focus back", async () => {
  const page = mount();
  const detail = detailOf(page, 20);
  const toggle = toggleOf(detail);
  toggle.focus();
  toggle.click();
  await tick(80);
  const body = detail.querySelector('.reply-body[role="region"]');
  assert.ok(body, "opened");
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(toggle.getAttribute("aria-controls"), body.id);
  assert.equal(page.text(toggle), "Hide full answer");
  assert.equal(page.document.activeElement, toggle, "opening keeps the focus where it was");
  // The text: Markdown cleaned as a card's is; no image, script, form, input, button or javascript: link.
  const prose = body.querySelector(".prose");
  assert.match(page.text(prose), /Four of six\./);
  assert.equal(prose.querySelector("strong")?.textContent, "done");
  assert.equal(body.querySelector(".prose img, .prose script, .prose form, .prose input, .prose button, .prose iframe"), null);
  assert.equal([...body.querySelectorAll("a")].filter((a) => /^\s*javascript:/i.test(a.getAttribute("href") ?? "")).length, 0);
  assert.equal(page.window.pwned, undefined, "nothing in it ran");
  // The ui block, drawn by the conversation's renderer (loaded lazily, as in a reply): what it shows, and nothing that
  // sends, drafts or selects.
  for (let i = 0; i < 100 && !body.querySelector(".reply-ui .interactive-result"); i += 1) await tick(30);
  const shown = body.querySelector(".reply-ui .interactive-result");
  assert.ok(shown, `the result is drawn: ${body.querySelector(".reply-ui")?.innerHTML.slice(0, 300)}`);
  assert.match(page.text(shown), /Cost of each option/);
  assert.match(page.text(shown), /Theme/);
  assert.equal(shown.querySelector('.result-continue, form, input[type="checkbox"], .result-primary'), null,
    "no Continue, no form, no row to select (Core's selectable dropped again here)");
  // The points: in number order, each its own id, its number read, its verdict in words.
  const items = [...body.querySelectorAll("ol.reply-points > li")];
  assert.deepEqual(items.map((li) => [li.id.replace(/^.*-reply-/, ""), page.text(li.querySelector("h4")), li.dataset.verdict]), [
    ["2-look-1", "11. Theme toggleRecommended", "yes"], ["2-look-2", "22. Bigger typeLater", "later"], ["2-look-3", "33. Shorter titles", "none"],
    ["2-look-5", "55. Animated barNot recommended", "no"], ["2-look-6", "66. Folded detailsRecommended", "yes"]]);
  assert.equal(items[0].querySelector(".reply-point-n").getAttribute("aria-hidden"), "true");
  // The number beside the title's first line, the title and its verdict wrapping in their own column (comment 16019 ③).
  assert.deepEqual([...items[4].querySelector("h4").children].map((el) => el.className),
    ["reply-n reply-point-n", "sr-only", "reply-point-words"]);
  assert.equal(page.text(items[4].querySelector(".reply-point-words")), "Folded detailsRecommended");
  assert.match(page.text(body.querySelector(".reply-foot")), /^Replies to #1, #2 · Dev Lead · .+Hide full answer$/);
  // Escape inside it hides it, the focus back on the toggle.
  items[0].querySelector("h4").setAttribute("tabindex", "-1");
  items[0].querySelector("h4").focus();
  items[0].querySelector("h4").dispatchEvent(new page.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await tick();
  assert.equal(detail.querySelector(".reply-body"), null, "Escape hid it");
  assert.equal(page.document.activeElement, toggle, "the focus is back on its toggle");
  // Escape with the focus in its ui block (a table's filter, comment 16019 ②): the result keeps it from the page, and
  // hands it to the whole answer, which hides, the focus back on the toggle.
  toggle.click();
  await tick(80);
  for (let i = 0; i < 100 && !detail.querySelector(".reply-ui .interactive-result"); i += 1) await tick(30);
  const filter = detail.querySelector(".reply-ui .result-filter input");
  assert.ok(filter, "the table's filter");
  filter.focus();
  let reached = 0;
  const outside = () => { reached += 1; };
  page.document.addEventListener("keydown", outside);
  filter.dispatchEvent(new page.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await tick();
  assert.equal(detail.querySelector(".reply-body"), null, "Escape in its ui block hid it");
  assert.equal(page.document.activeElement, toggle, "the focus is back on its toggle");
  assert.equal(reached, 0, "nothing past it saw that Escape");
  // A control in it that takes Escape for itself keeps it: the answer stays open.
  toggle.click();
  await tick(80);
  for (let i = 0; i < 100 && !detail.querySelector(".reply-ui .interactive-result"); i += 1) await tick(30);
  const own = detail.querySelector(".reply-ui .result-filter input");
  own.addEventListener("keydown", (event) => event.preventDefault());
  own.focus();
  own.dispatchEvent(new page.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await tick();
  assert.ok(detail.querySelector(".reply-body"), "a control's own Escape stays its own");
  assert.equal(page.document.activeElement, own);
  page.document.removeEventListener("keydown", outside);
  // Hidden from its foot: the same.
  detail.querySelector(".reply-hide").click();
  await tick();
  assert.equal(detail.querySelector(".reply-body"), null);
  assert.equal(page.document.activeElement, toggle);
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.deepEqual(page.errors, []);
});

test("read again with the same words, it stays open and its text nodes and selection stay; drawn anew, it is folded", async () => {
  const page = mount();
  const detail = detailOf(page, 20);
  toggleOf(detail).click();
  await tick(80);
  const prose = detail.querySelector(".reply-body .prose");
  const node = prose.firstChild.firstChild ?? prose.firstChild;
  const selection = page.window.getSelection();
  const range = page.document.createRange();
  range.setStart(node, 0);
  range.setEnd(node, 4);
  selection.removeAllRanges();
  selection.addRange(range);
  // A read: new objects with the same words (Home's 30 s safety net, an event).
  page.window.renderPage(fixtures());
  await tick(80);
  assert.ok(detail.isConnected && detail.querySelector(".reply-body"), "still open");
  assert.equal(detail.querySelector(".reply-body .prose"), prose, "the same Markdown element");
  assert.ok(node.isConnected, "the same text node");
  assert.equal(selection.rangeCount, 1);
  assert.equal(selection.toString(), "Four");
  // Nothing keeps it open: another page draws it folded.
  const again = mount();
  assert.equal(detailOf(again, 20).querySelector(".reply-body"), null);
  assert.equal(again.window.localStorage.getItem("yuzuno.reply-detail"), null);
  assert.deepEqual([...page.errors, ...again.errors], []);
});

test("the same note in the first look and in the conversation: each its own state and IDs, the conversation once", async () => {
  const page = mount({ opened: ["r20"], views: [["r20", "thread"]] });
  await tick(80);
  const look = detailOf(page, 20, "look");
  const thread = detailOf(page, 20, "thread");
  assert.ok(look && thread, "both drawn");
  assert.equal(page.block(20).querySelectorAll('.request-thread .reply-detail').length, 1, "once in the conversation");
  assert.equal(thread.closest('li[data-who="project"]').dataset.note, "2");
  toggleOf(look).click();
  toggleOf(thread).click();
  await tick(80);
  assert.ok(look.querySelector(".reply-body") && thread.querySelector(".reply-body"));
  assert.deepEqual(idsUnique(page.document), [], "no ID twice in the page");
  assert.notEqual(toggleOf(look).getAttribute("aria-controls"), toggleOf(thread).getAttribute("aria-controls"));
  thread.querySelector(".reply-hide").click();
  await tick();
  assert.ok(look.querySelector(".reply-body"), "hiding one leaves the other");
  // The note without one in the conversation: as before.
  assert.equal(page.block(20).querySelector('.request-thread li[data-note="1"] .reply-detail'), null);
  assert.deepEqual(page.errors, []);
});

test("the front desk's own answer and the project's reply (R-43) have theirs; for information, or its Ask handled", () => {
  const page = mount();
  const fact = detailOf(page, 22, "fact");
  assert.ok(fact, "under the answered fact");
  assert.equal(page.text(fact.querySelector(".reply-ask")), "For information; nothing to decide");
  assert.equal(page.text(toggleOf(fact)), "Full answer");
  assert.equal(fact.querySelector(".reply-index"), null, "no points, no index");
  const reply = page.block(23).querySelector('.request-look-line[data-look="reply"]');
  assert.ok(reply, "R-43: no word of its task yet");
  const detail = reply.querySelector(".reply-detail");
  assert.equal(page.text(toggleOf(detail)), "Full answer · 2 points");
  assert.equal(page.text(detail.querySelector(".reply-ask")), "Question handled");
  assert.equal(detail.querySelector(".reply-ask").tagName, "SPAN", "nothing to go to");
  assert.deepEqual(page.errors, []);
});

test("the Ask past its round, out of step or gone leads nowhere and never says there is nothing to decide", () => {
  const say = (options) => {
    const page = mount({ data: fixtures(options) });
    const ask = detailOf(page, 20).querySelector(".reply-ask");
    assert.deepEqual(page.errors, []);
    return [ask.dataset.ask, ask.tagName, page.text(ask)];
  };
  const stale = ["stale", "SPAN", "The question it points to has changed; see the current one"];
  assert.deepEqual(say({ linkState: "reasked" }), stale, "asked again since");
  assert.deepEqual(say({ line: { at: ago(3) } }), stale, "the page's line is a newer round");
  assert.deepEqual(say({ line: { sectionId: 1 } }), stale, "another section under its key");
  const unsure = ["unsure", "SPAN", "Which question it points to can't be checked yet"];
  assert.deepEqual(say({ sectionAsk: { state: "replied" } }), unsure, "Home's Ask moved on in its round since the request was read");
  assert.deepEqual(say({ sectionAsk: { since: undefined } }), unsure, "Home says no round (a Core before it did)");
  assert.deepEqual(say({ sectionAsk: { since: ago(3) } }), stale, "Home's Ask is a later round");
  assert.deepEqual(say({ linkState: "gone" }), ["gone", "SPAN", "The question it points to is no longer on Home"]);
  // Replied in its round: what the user decided, cut, one step to their answer.
  const page = mount({ data: fixtures({ askState: "replied" }) });
  const ask = detailOf(page, 20).querySelector(".reply-ask");
  assert.deepEqual([ask.dataset.ask, ask.tagName, page.text(ask)], ["decided", "BUTTON", "Decided: Keep ①⑥, and do ② after… ↑"]);
  ask.click();
  assert.deepEqual(page.calls(), [{ decide: "yn-120/pick" }]);
  for (const options of [{ linkState: "reasked" }, { linkState: "gone" }, { line: { at: ago(3) } }, { sectionAsk: { since: undefined } }])
    assert.notEqual(say(options)[0], "none");
  // No link while the request's Ask is open (comment 15936): nothing said of deciding, its toggle still there.
  const unlinked = mount({ data: fixtures({ detail20: { ask: undefined } }) });
  const tools = detailOf(unlinked, 20).querySelector(".reply-tools");
  assert.equal(tools.querySelector(".reply-ask"), null, "a missing link is not read as nothing to decide");
  assert.equal(unlinked.text(tools), "Full answer · 5 points · with metrics, a table");
  // Nor while only Home shows it open (its request's line read before it was asked again).
  const homeOnly = mount({ data: fixtures({ detail20: { ask: undefined }, line: { state: "replied" } }) });
  assert.equal(detailOf(homeOnly, 20).querySelector(".reply-ask"), null);
  assert.deepEqual([...unlinked.errors, ...homeOnly.errors], []);
});

test("read at two moments: Home read again in a new round of the same Ask, the old reply leads nowhere and says no new answer", async () => {
  const newer = ago(3);
  for (const askState of ["open", "replied"]) {
    // T1: the request and Home in the round linked; one step to it.
    const atT1 = fixtures({ askState });
    const page = mount({ data: atT1 });
    const tools = () => detailOf(page, 20).querySelector(".reply-tools");
    assert.equal(tools().querySelector(".reply-ask").tagName, "BUTTON", `${askState} at T1`);
    toggleOf(detailOf(page, 20)).click();
    await tick(80);
    // T2: Home alone read again, the Ask asked afresh: the same section, key, title and state, a new round, a new answer.
    const sections = fixtures({ askState, sectionsOnly: true, sectionAsk: { since: newer,
      ...(askState === "replied" ? { replyText: "Keep ③ in the new round." } : {}) } });
    page.window.renderPage({ requests: atT1.requests, sections });
    await tick(80);
    const ask = tools().querySelector(".reply-ask");
    assert.deepEqual([ask.dataset.ask, ask.tagName], ["stale", "SPAN"], `${askState} at T2`);
    assert.doesNotMatch(page.text(detailOf(page, 20)), /new round/, "the new round's answer is not said here");
    assert.ok(detailOf(page, 20).querySelector(".reply-body"), "still open through the read");
    ask.click();
    assert.deepEqual(page.calls(), [], "nothing to go to");
    assert.deepEqual(page.errors, []);
  }
});

test("a ui block that does not check is said so, the words still read; one with a part that acts is refused", async () => {
  const bad = fixtures({ detail20: { ui: { root: "r", elements: { r: { type: "Result", props: { title: "Broken" }, children: ["x"] } } } } });
  const page = mount({ data: bad });
  // Its toggle names only what is drawn: a block that does not check holds nothing to name.
  assert.equal(page.text(toggleOf(detailOf(page, 20))), "Full answer · 5 points");
  toggleOf(detailOf(page, 20)).click();
  await tick(80);
  const body = detailOf(page, 20).querySelector(".reply-body");
  assert.equal(body.querySelector(".interactive-result"), null);
  assert.equal(body.querySelector(".result-unavailable").dataset.resultState, "format");
  assert.match(page.text(body.querySelector(".prose")), /Four of six\./, "its text is read whatever its block");
  assert.equal(body.querySelectorAll("ol.reply-points > li").length, 5);
  const acting = fixtures({ detail20: { ui: { root: "r", elements: { r: { type: "Result", props: { title: "Go" }, children: ["c"] },
    c: { type: "Continue", props: { label: "Send", instruction: "Send it" } } } } } });
  const second = mount({ data: acting });
  toggleOf(detailOf(second, 20)).click();
  await tick(80);
  const refused = detailOf(second, 20).querySelector(".reply-body .result-unavailable");
  assert.equal(refused.dataset.resultState, "acts");
  assert.equal(detailOf(second, 20).querySelector(".result-continue, .result-primary"), null);
  assert.deepEqual([...page.errors, ...second.errors], []);
});

test("in Chinese, and read only: the same lines in the user's words, still opened in place", async () => {
  const page = mount({ lang: "zh", readOnly: true });
  const detail = detailOf(page, 20);
  assert.deepEqual([...detail.querySelectorAll(".reply-index-name")].map(page.text), ["建议", "暂缓", "不建议", "要点"]);
  assert.equal(page.text(toggleOf(detail)), "完整答复 · 5 项 · 含指标、表格");
  assert.equal(page.text(detail.querySelector(".reply-ask")), "要你决定 ↑");
  assert.equal(page.text(page.block(20).querySelector(".request-look-also")), "同时回复 #1");
  assert.equal(page.text(detailOf(page, 22, "fact").querySelector(".reply-ask")), "仅说明，无需你决定");
  assert.equal(page.text(page.block(23).querySelector(".reply-ask")), "提问已处理");
  toggleOf(detail).click();
  await tick(80);
  assert.equal(page.text(toggleOf(detail)), "收起完整答复");
  assert.match(page.text(detail.querySelector(".reply-foot")), /^回复 #1、#2 · Dev Lead · .+收起完整答复$/);
  assert.equal(page.text(detail.querySelector('li[data-verdict="later"] .reply-verdict')), "暂缓");
  const stale = mount({ lang: "zh", data: fixtures({ linkState: "reasked" }) });
  assert.equal(page.text(detailOf(stale, 20).querySelector(".reply-ask")), "所指提问已更新，请看当前提问");
  const gone = mount({ lang: "zh", data: fixtures({ linkState: "gone" }) });
  assert.equal(page.text(detailOf(gone, 20).querySelector(".reply-ask")), "所指提问已不在 Home");
  const unsure = mount({ lang: "zh", data: fixtures({ sectionAsk: { since: undefined } }) });
  assert.equal(page.text(detailOf(unsure, 20).querySelector(".reply-ask")), "暂时无法核对所指提问");
  assert.deepEqual([...page.errors, ...stale.errors, ...gone.errors, ...unsure.errors], []);
});
