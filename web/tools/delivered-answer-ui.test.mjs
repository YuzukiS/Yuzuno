import "./jsdom-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { JSDOM, VirtualConsole } from "jsdom";

// R-134: a task's short answer may come with its whole answer, opened in place under the answer on the request's block,
// as a front desk note's whole answer is (R-118): the same toggle, cleaned Markdown, folded again from its foot. It is
// there in every round its delivery is shown (waiting for Confirm done, done, delivered before a follow-up), beside the
// PRs it was delivered with, and once in the conversation; never said twice when the reply above shows the same, and a
// newer delivery shows its own. It says nothing of deciding. An answer without one is drawn as before. The real
// components over the blocks request-blocks.ts makes, in English and Chinese; synthetic data only; nothing is sent.
const root = fileURLToPath(new URL("../", import.meta.url));
const cache = path.join(root, "node_modules/.cache");
await mkdir(cache, { recursive: true });
const fixture = await mkdtemp(path.join(cache, "delivered-answer-"));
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
function Page({requests, sections}) {
  const {blocks} = pageBlocks(requests, sections);
  const [open, setOpen] = useState(new Set(window.opened || []));
  const [views, setViews] = useState(new Map(window.views || []));
  const toggle = (key) => setOpen((was) => { const next = new Set(was); if (!next.delete(key)) next.add(key); return next; });
  const show = (key, to) => { setViews((was) => new Map(was).set(key, to)); setOpen((was) => new Set(was).add(key)); };
  const upFront = useAsksUpFront(blocks.flatMap((block) => block.asks));
  const common = {projectId: 'p1', workspaceId: 'ws', agents: window.agents, readOnly: false, onSeen: async () => {}, onChanged: () => {},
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
    build: { write: false, lib: { entry, name: "DeliveredAnswer", formats: ["iife"] } },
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
  { ...base, id: "x", name: "YN-140 · Fix", kind: "executor", status: "idle" },
];
const desk = { agentId: "d", name: "Dev Lead" };
const fixer = { agentId: "x", name: "YN-140 · Fix", kind: "executor" };
const WHOLE = "**Cause**: every page read the template again.\n\n- Checked: 100 pages went from 9 s to 2 s\n- Not checked: over 1000 pages"
  + ' <img src="https://evil.test/x.png" onerror="window.pwned=1"><script>window.pwned=2</script> [more](javascript:window.pwned=3)';
const ANSWER = "Templates were read for every page; they are cached now.";
const card = (task, status, deliverables, extra = {}) => ({
  sectionId: null, key: null, title: null, live: false, task: { id: task, status, archived: false, progress: null, progressAt: null, progressBy: null, blocker: null },
  responsible: { ...fixer, state: "idle" },
  result: deliverables ? { id: deliverables.resultId, status, reportedAt: deliverables.reportedAt, reportedBy: fixer } : null,
  deliverables, prs: { items: [] }, ...extra,
});
const delivered = (id, minutes, items) => ({ resultId: id, reportedAt: ago(minutes), reportedBy: fixer, items: items.map((item) => ({ since: ago(minutes), ...item })) });
const answer = (text, detail) => ({ kind: "answer", title: null, note: null, text, ...(detail === undefined ? {} : { detail }) });
const pr = { kind: "pr", title: "[YN-140] Cache templates", note: null, url: "https://github.com/example/atlas/pull/140", repository: "example/atlas",
  number: 140, state: "open", observedAt: ago(5) };
const follow = (n, minutes, text) => ({ n, text, textBlocks: null, images: [], files: [], at: ago(minutes), messageId: `f${n}`,
  deliveredTo: [{ agentId: "d", name: "Dev Lead", delivery: "accepted" }] });
const request = (n, minutes, state, cards, extra = {}) => ({
  id: `req-${n}`, n, text: `Why is export slow? (R-${n})`, textBlocks: null, images: [], files: [], title: `Request ${n}`, createdAt: ago(minutes),
  frontAgentId: "d", messageId: `m${n}`, delivery: "accepted", replies: [], notes: [{ note: "Routed.", by: desk, at: ago(minutes - 1) }], routes: [],
  cards, state, progress: { cards: cards.length, ended: cards.filter((c) => c.task.status !== "doing").length }, lines: [], ...extra,
});

/**
 * R-30: waiting for Confirm done, an answer with its whole answer and a PR. R-31: an answer alone (as from an older Core).
 * R-32: the same words as the reply to follow-up #1, which shows the same whole answer. R-33: delivered before follow-up
 * #1, still waiting for a reply. R-34: done, a newer result's answer and whole answer after an earlier one's.
 */
const fixtures = () => ({
  requests: [
    request(30, 90, "ended", [card("YN-140", "done", delivered("res-30", 20, [answer(ANSWER, { text: WHOLE }), pr]))]),
    request(31, 80, "ended", [card("YN-141", "done", delivered("res-31", 20, [answer("It was the template cache.")]))]),
    request(32, 70, "ended", [card("YN-142", "done", delivered("res-32", 10, [answer(ANSWER, { text: WHOLE })]))], {
      replies: [follow(1, 15, "And why?")], notes: [{ note: "Routed.", by: desk, at: ago(69) },
        { note: ANSWER, by: desk, at: ago(9), replyTo: [1], detail: { text: WHOLE } }],
    }),
    request(33, 60, "ended", [card("YN-143", "done", delivered("res-33", 20, [answer(ANSWER, { text: WHOLE })]))], {
      replies: [follow(1, 10, "Does it hold for 1000 pages?")],
    }),
    request(34, 50, "done", [card("YN-144", "done", delivered("res-34b", 5, [answer("Second look: the cache is per project.", { text: "## Second\nPer **project**." })]))],
      { confirmedAt: ago(1) }),
  ],
  sections: [],
});
/** R-34's conversation: two results, the newer one's whole answer apart from the first's. */
const updates34 = () => ({ items: [
  { kind: "result", task: "YN-144", seq: 10, at: ago(30), by: fixer, resultId: "res-34a", status: "review", deliverables: [answer("First look: templates.", { text: "## First\nTemplates." })] },
  { kind: "result", task: "YN-144", seq: 12, at: ago(5), by: fixer, resultId: "res-34b", status: "done",
    deliverables: [answer("Second look: the cache is per project.", { text: "## Second\nPer **project**." })] },
], more: [] });

function mount({ lang = "en", opened = [], views = [] } = {}) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error.message));
  virtualConsole.on("error", (error) => errors.push(String(error)));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "https://delivered-answer.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole,
  });
  const { window } = dom;
  window.Range.prototype.getClientRects ||= () => [];
  window.Range.prototype.getBoundingClientRect ||= () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 });
  window.HTMLElement.prototype.scrollTo = function () {};
  window.HTMLElement.prototype.scrollIntoView = function () {};
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.matchMedia = (query) => ({ media: query, matches: false, addEventListener() {}, removeEventListener() {} });
  window.localStorage.setItem("yuzuno.language", JSON.stringify({ language: lang === "zh" ? "zh-Hans" : "en" }));
  window.agents = agents;
  window.opened = opened;
  window.views = views;
  const posts = [];
  const answerOf = (body) => ({ ok: true, status: 200, json: async () => structuredClone(body), text: async () => JSON.stringify(body) });
  window.fetch = async (url, init = {}) => {
    if ((init.method || "GET") !== "GET") posts.push(String(url));
    if (/\/requests\/34\/updates/.test(String(url))) return answerOf(updates34());
    if (/\/requests\/\d+\/updates/.test(String(url))) return answerOf({ items: [], more: [] });
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  };
  window.eval(bundle);
  window.renderPage(fixtures());
  const document = window.document;
  const block = (n) => document.querySelector(`[data-request-block="${n}"]`);
  const text = (el) => el?.textContent.replace(/\s+/g, " ").trim() ?? "";
  const answerRow = (n) => block(n).querySelector('.request-look-line[data-look="delivery"] .request-look-item[data-item="answer"]');
  return { window, document, errors, posts, block, text, answerRow, calls: () => JSON.parse(JSON.stringify(window.calls)) };
}

test("waiting for Confirm done: the answer, its whole answer folded under it, beside its PR; nothing said of deciding", async () => {
  const page = mount();
  const row = page.answerRow(30);
  assert.ok(row, "the short answer, in its delivery");
  assert.match(page.text(row.querySelector(".request-look-said")), /cached now/);
  const detail = row.querySelector('.reply-detail[data-place="look"]');
  assert.equal(detail.dataset.answerDetail, "result:res-30");
  const toggle = detail.querySelector(".reply-toggle");
  assert.equal(page.text(toggle), "Full answer");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(detail.querySelector(".reply-body, .reply-ask, .reply-index"), null, "folded; no Ask entry, no points");
  assert.ok(page.block(30).querySelector('.request-look-item[data-item="pr"]'), "its PR beside it");
  toggle.focus();
  toggle.click();
  await tick(60);
  const body = detail.querySelector('.reply-body[role="region"]');
  assert.ok(body, "opened in place");
  assert.equal(toggle.getAttribute("aria-controls"), body.id);
  assert.equal(page.text(toggle), "Hide full answer");
  const prose = body.querySelector(".prose");
  assert.match(page.text(prose), /Cause: every page read the template again\./);
  assert.equal(prose.querySelector("strong")?.textContent, "Cause");
  assert.equal(prose.querySelectorAll("li").length, 2, "its list");
  assert.equal(body.querySelector(".prose img, .prose script, .prose iframe"), null, "cleaned as a card's Markdown is");
  assert.equal([...body.querySelectorAll("a")].filter((a) => /^\s*javascript:/i.test(a.getAttribute("href") ?? "")).length, 0);
  assert.equal(page.window.pwned, undefined, "nothing in it ran");
  assert.match(page.text(body.querySelector(".reply-foot")), /^YN-140 · Fix · .+Hide full answer$/, "who delivered it and when; no follow-up named");
  body.querySelector(".reply-hide").click();
  await tick();
  assert.equal(detail.querySelector(".reply-body"), null, "folded again from its foot");
  assert.equal(page.document.activeElement, toggle, "the focus back on its toggle");
  assert.deepEqual(page.calls(), [], "opening and hiding send nothing, confirm nothing");
  assert.deepEqual(page.posts, []);
  assert.deepEqual(page.errors, []);
});

test("an answer alone is drawn as before; the same whole answer under the reply above is said once", () => {
  const page = mount();
  assert.equal(page.answerRow(31).querySelector(".reply-detail"), null, "no whole answer, no toggle");
  // R-32: the answer in the reply's words: the reply's whole answer, the answer row says it is the same and adds none.
  const block = page.block(32);
  const reply = block.querySelector('.request-look-line[data-look="project"] .reply-detail[data-place="look"]');
  assert.ok(reply, "the reply to #1, with its whole answer");
  const row = page.answerRow(32);
  assert.ok(row.querySelector('.request-look-tag[data-state="same"]'), "said to be the reply's");
  assert.equal(row.querySelector(".reply-detail"), null, "not said twice");
  assert.equal(block.querySelectorAll(".reply-detail").length, 1);
  const ids = [...page.document.querySelectorAll("[id]")].map((el) => el.id);
  assert.deepEqual(ids.filter((one, i) => ids.indexOf(one) !== i), [], "every id once");
  assert.deepEqual(page.errors, []);
});

test("delivered before a follow-up: still one step from its whole answer, and never under the reply that is not its", async () => {
  const page = mount();
  const block = page.block(33);
  const output = block.querySelector('.request-look-line[data-look="delivery"]');
  assert.equal(output.dataset.round, "before", "delivered before follow-up #1");
  const detail = page.answerRow(33).querySelector(".reply-detail");
  assert.ok(detail, "its whole answer stays with it");
  assert.equal(block.querySelector('[data-look="project"]'), null, "no reply to #1 yet, so nothing is hung on one");
  detail.querySelector(".reply-toggle").click();
  await tick(40);
  assert.match(page.text(detail.querySelector(".reply-body")), /Not checked: over 1000 pages/);
  assert.deepEqual(page.errors, []);
});

test("done, and in the conversation: each result its own whole answer, the newest in the first look", async () => {
  const page = mount({ opened: ["r34"], views: [["r34", "thread"]] });
  for (let i = 0; i < 60 && page.block(34).querySelectorAll('.request-thread li[data-who="result"]').length < 2; i += 1) await tick(30);
  const look = page.answerRow(34).querySelector('.reply-detail[data-place="look"]');
  assert.equal(look.dataset.answerDetail, "result:res-34b", "the newest delivery's");
  look.querySelector(".reply-toggle").click();
  await tick(40);
  assert.match(page.text(look.querySelector(".reply-body")), /Second Per project\./);
  assert.doesNotMatch(page.text(look.querySelector(".reply-body")), /First/, "never the earlier result's");
  const results = [...page.block(34).querySelectorAll('.request-thread li[data-who="result"]')];
  assert.equal(results.length, 2);
  const [first, second] = results.map((li) => li.querySelector('.reply-detail[data-place="thread"]'));
  assert.deepEqual([first?.dataset.answerDetail, second?.dataset.answerDetail], ["result:YN-144:10", "result:YN-144:12"]);
  first.querySelector(".reply-toggle").click();
  await tick(40);
  assert.match(page.text(first.querySelector(".reply-body")), /First Templates\./);
  assert.equal(second.querySelector(".reply-body"), null, "each opens alone");
  const ids = [...page.document.querySelectorAll("[id]")].map((el) => el.id);
  assert.deepEqual(ids.filter((one, i) => ids.indexOf(one) !== i), [], "the first look's and the conversation's ids apart");
  assert.deepEqual(page.errors, []);
});

test("in Chinese: 完整答复 and 收起完整答复, the same in place", async () => {
  const page = mount({ lang: "zh" });
  const detail = page.answerRow(30).querySelector(".reply-detail");
  const toggle = detail.querySelector(".reply-toggle");
  assert.equal(page.text(toggle), "完整答复");
  toggle.click();
  await tick(40);
  assert.equal(page.text(toggle), "收起完整答复");
  assert.equal(detail.querySelector(".reply-body").getAttribute("aria-label"), "项目的完整答复");
  assert.deepEqual(page.errors, []);
});
