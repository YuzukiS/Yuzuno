import "./jsdom-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { JSDOM, VirtualConsole } from "jsdom";

// YN-212 W3a, YN-237 ②: a request's block, the real components over the blocks request-blocks.ts makes, in English and
// Chinese. Folded, four lines (what goes on now and since when, what needs the user, its newest result, its newest
// follow-up), each one step from the whole of it, its bar and next step under them (R-68), and its one action; unfolded,
// its Asks, its result's card and the follow-ups, and under one Details its tasks with their cards, its PRs, what it
// delivered and the user's decisions; or its own conversation. The Project's head (YN-237 ①): the release, the groups'
// counts, what changed per request, the lead's one line and "Other", the Project's cards of no request. Synthetic data
// only; nothing is sent.
const root = fileURLToPath(new URL("../", import.meta.url));
const cache = path.join(root, "node_modules/.cache");
await mkdir(cache, { recursive: true });
const fixture = await mkdtemp(path.join(cache, "request-blocks-"));
let bundle;
try {
  const entry = path.join(fixture, "entry.tsx");
  await writeFile(
    entry,
    `import React, {useState} from 'react';
import {flushSync} from 'react-dom';
import {createRoot} from 'react-dom/client';
import {RequestBlockView, ProjectAsks, useAsksUpFront} from ${JSON.stringify(path.join(root, "src/home/RequestBlocks.tsx"))};
import {ProjectOthers} from ${JSON.stringify(path.join(root, "src/home/ProjectOthers.tsx"))};
import {pageBlocks} from ${JSON.stringify(path.join(root, "src/home/request-blocks.ts"))};
import {requestTrail} from ${JSON.stringify(path.join(root, "src/home/RoutingEvents.tsx"))};
window.requestTrail=requestTrail;
import {CardAgents} from ${JSON.stringify(path.join(root, "src/home/card-responsible.ts"))};
import {ReportOpen} from ${JSON.stringify(path.join(root, "src/home/report/report-open.ts"))};
import {MessageLinks} from ${JSON.stringify(path.join(root, "src/deep-link.ts"))};
const root=createRoot(document.getElementById('root'));
const headRoot=createRoot(document.getElementById('head'));
window.calls=[];
const opener = (projectId, section, from) => window.calls.push({open: section.key, from: from.dataset.step ?? from.className});
function Head({requests, sections, readOnly, note, othersOpen = false}) {
  const {project} = pageBlocks(requests, sections);
  const [open, setOpen] = useState(othersOpen);
  const common = {projectId: 'p1', workspaceId: 'ws', agents: window.agents, readOnly: !!readOnly, onSeen: async (marks) => { window.calls.push({seen: marks}); },
    onChanged: () => {}, onReport: (link) => window.calls.push({report: link}), upFront: () => false,
    notice: (s) => (note && s.key === note ? <p className="home-reply-arrival">A reply landed here</p> : undefined)};
  return <ProjectOthers others={[...(project?.sections ?? []), ...(project?.asks ?? []).filter((a) => a.ask?.state !== 'open')]}
    open={open} onOpen={(on) => { window.calls.push({others: on}); setOpen(on); }} common={common}/>;
}
window.renderHead=(props)=>flushSync(()=>headRoot.render(<CardAgents.Provider value={new Map(window.agents.map((a)=>[a.id,a]))}>
  <ReportOpen.Provider value={opener}><Head {...props}/></ReportOpen.Provider></CardAgents.Provider>));
function Page({requests, sections, readOnly}) {
  const {blocks, project} = pageBlocks(requests, sections);
  const [open, setOpen] = useState(new Set(window.opened || []));
  // As ProjectHome keeps them (R-45 §3.4): each block's view, and the jump whose lines stay marked until it folds.
  const [views, setViews] = useState(new Map());
  const [focus, setFocus] = useState(null);
  const toggle = (key) => {
    if (open.has(key)) setFocus((was) => (was?.block === key ? null : was));
    setOpen((was) => { const next = new Set(was); if (!next.delete(key)) next.add(key); return next; });
  };
  const show = (key, to) => { setViews((was) => new Map(was).set(key, to)); setOpen((was) => new Set(was).add(key)); };
  const showThread = (n, at) => { show('r' + n, 'thread'); setFocus({ ...at, block: 'r' + n, seq: (window.jumps = (window.jumps ?? 0) + 1) }); };
  window.jump = (n, at) => flushSync(() => showThread(n, at));
  const upFront = useAsksUpFront([...blocks.flatMap((block) => block.asks), ...(project?.asks ?? [])]);
  const common = {projectId: 'p1', workspaceId: 'ws', agents: window.agents, readOnly: !!readOnly, onSeen: async () => {}, onChanged: () => {},
    onReport: (link) => window.calls.push({report: link}), upFront};
  return <div>{blocks.map((block) => <RequestBlockView key={block.key} block={block} open={open.has(block.key)} onToggle={() => toggle(block.key)}
    view={views.get(block.key)} onView={(to) => show(block.key, to)} focus={focus?.block === block.key ? focus : null}
    onShowThread={showThread} onResendFollowUp={(n, m) => window.calls.push({resend: n, reply: m})}
    onAction={(action, n, key) => window.calls.push({action, n, key: key ?? null})} onShowBlock={(n) => window.calls.push({show: n})}
    onDecide={(key) => { window.calls.push({decide: key}); show(block.key, 'cards'); }} common={common}/>)}
    {project && <div className="needs"><ProjectAsks block={project} common={common}/></div>}</div>;
}
// YN-269: with window.reportLinks, the app's report links, which record each report version opened.
const reportLinked=(page)=>window.reportLinks?<MessageLinks.Provider value={{href:()=>null,open(){},reportHref:()=>null,openReport:(link)=>window.calls.push({opened: link})}}>{page}</MessageLinks.Provider>:page;
window.renderPage=(props)=>flushSync(()=>root.render(<CardAgents.Provider value={new Map(window.agents.map((a)=>[a.id,a]))}>
  <ReportOpen.Provider value={opener}>{reportLinked(<Page {...props}/>)}</ReportOpen.Provider></CardAgents.Provider>));`,
  );
  const result = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [react()],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: { write: false, lib: { entry, name: "RequestBlocks", formats: ["iife"] } },
  });
  bundle = (Array.isArray(result) ? result[0] : result).output.find((item) => item.type === "chunk").code;
} finally {
  await rm(fixture, { recursive: true, force: true });
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const base = { model: "m", color: "sage", cwd: "/w/atlas", goal: "", createdAt: "2026-11-12T00:00:00Z", updatedAt: "",
  unreadCount: 0, pendingCount: 0, lastSeq: 1, reviewedSeq: 1, projectId: "p1", harness: "codex" };
const agents = [
  { ...base, id: "d", name: "Dev Lead", kind: "lead", status: "idle" },
  { ...base, id: "x", name: "YN-91 · Design", kind: "executor", status: "working",
    executor: { agentId: "x", state: "running", task: { id: "YN-91", title: "Settings layout", shortName: "Design" }, dispatchedAt: ago(30) } },
];
const desk = { agentId: "d", name: "Dev Lead" };
const lead = { agentId: "d", name: "Dev Lead", state: "active" };
const designer = { agentId: "x", name: "YN-91 · Design", kind: "executor", state: "running" };
let id = 100;
const section = (key, kind, title, minutes, extra = {}) => ({
  id: id++, key, kind, title, version: 2, owner: lead, updatedAt: ago(minutes), updatedTurnId: "t",
  body: { root: "body", elements: { body: { type: "BriefBody", props: {}, children: ["a"] }, a: { type: "Markdown", props: { text: `${title}.` } } } },
  attachments: [], refs: {}, seen: null, history: false, ...extra,
});
const bind = (task, status = "doing", responsible = designer) => ({ task: { id: task, title: task, status, archived: false }, responsible });
const routed = (s, task, status = "doing", responsible = designer, items = null, minutes = 0) => ({
  sectionId: s?.id ?? null, key: s?.key ?? null, title: s?.title ?? null, live: !!s, task: { id: task, status, archived: false }, responsible,
  ...(items ? { result: { id: `r-${task}`, status: "review", reportedAt: ago(minutes) }, deliverables: { resultId: `r-${task}`, reportedAt: ago(minutes), items } } : {}),
});
const request = (n, minutes, state, cards, extra = {}) => ({
  id: `req-${n}`, n, text: `Words of R-${n}`, textBlocks: null, images: [], files: [], title: `Request ${n}`, createdAt: ago(minutes),
  frontAgentId: "d", messageId: `m${n}`, delivery: "accepted", replies: [], notes: [{ note: "On it.", by: desk, at: ago(minutes - 1) }],
  routes: [], cards, state, progress: { cards: cards.length, ended: 0 }, lines: [], ...extra,
});

/** R-7 waits for an answer, R-8 delivered and ended, R-9 is in progress with a card, R-10 joined R-9's task, R-11 was
 * confirmed done; the Project's own status. */
function fixtures() {
  id = 100;
  const card7 = section("yn-91", "status", "Two layouts drawn", 30, { status: { asOf: ago(30), validFor: 3600, stale: false }, card: bind("YN-91") });
  const ask7 = section("yn-91/pick", "ask", "Pick a layout", 20, {
    owner: { agentId: "x", name: "YN-91 · Design", state: "active" },
    ask: { question: "Which layout?", state: "open", reply: { options: [{ id: "a", label: "A" }], freeText: true } }, card: bind("YN-91"),
  });
  const answered7 = section("yn-91/copy", "ask", "Copy tone", 60, {
    ask: { question: "Casual copy?", state: "resolved", reply: { freeText: true }, repliedAt: ago(55), replyText: "Yes" }, card: bind("YN-91"),
  });
  const card9 = section("yn-93", "status", "Halfway through the export", 5, { author: { agentId: "x", name: "YN-93 · Export" }, authorKnown: true,
    status: { asOf: ago(5), validFor: 3600, stale: true }, card: bind("YN-93") });
  const report8 = { kind: "report", title: "Export formats compared", note: null, key: "yn-92", version: 3, sectionId: 999, state: "live", currentVersion: 3 };
  const pr8 = { kind: "pr", title: "Export as CSV", note: null, url: "https://example.test/pull/7", repository: "o/r", number: 7, state: "merged", observedAt: ago(9) };
  const own = section("development", "status", "Development state", 40, { status: { asOf: ago(40), validFor: 86400, stale: false } });
  const requests = [
    request(11, 300, "done", [routed(null, "YN-80", "done", null)], { confirmedAt: ago(200) }),
    request(10, 90, "doing", [routed(card9, "YN-93")]),
    request(9, 100, "doing", [routed(card9, "YN-93")], { replies: [{ n: 1, text: "And JSON too", textBlocks: null, images: [], files: [], at: ago(80), messageId: "m9-1", deliveredTo: [] }] }),
    request(8, 200, "ended", [routed(null, "YN-92", "done", null, [report8, pr8], 10)]),
    request(7, 120, "doing", [routed(card7, "YN-91")], {
      lines: [{ kind: "ask", sectionId: ask7.id, key: ask7.key, title: ask7.title, state: "open", at: ago(20), task: "YN-91", cardSectionId: card7.id }],
    }),
  ];
  return { requests, sections: [card7, ask7, answered7, card9, own] };
}

function mount({ lang = "en", readOnly = false, opened = [] } = {}) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error.message));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div><div id="head"></div></body></html>', {
    url: "https://request-blocks.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole,
  });
  const { window } = dom;
  window.Range.prototype.getClientRects ||= () => [];
  window.Range.prototype.getBoundingClientRect ||= () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 });
  window.HTMLElement.prototype.scrollTo = function () {};
  window.scrolled = [];
  window.HTMLElement.prototype.scrollIntoView = function (options) { window.scrolled.push([this.dataset.threadItem ?? this.className, options?.block]); };
  window.matchMedia = (query) => ({ media: query, matches: false, addEventListener() {}, removeEventListener() {} });
  window.localStorage.setItem("yuzuno.language", JSON.stringify({ language: lang === "zh" ? "zh-Hans" : "en" }));
  window.agents = agents;
  window.opened = opened;
  window.fetch = async () => ({ ok: false, status: 500, json: async () => ({}), text: async () => "" });
  window.eval(bundle);
  window.renderPage({ ...fixtures(), readOnly });
  const document = window.document;
  const block = (n) => document.querySelector(`[data-request-block="${n}"]`);
  const text = (el) => el?.textContent.replace(/\s+/g, " ").trim() ?? "";
  return { window, document, errors, block, text, calls: () => JSON.parse(JSON.stringify(window.calls)) };
}

const look = (page, n) => page.block(n).querySelector(".request-look");
const lineOf = (page, n, kind) => page.block(n).querySelector(`.request-look-line[data-look="${kind}"]`);
const lookText = (page, n, kind) => page.text(lineOf(page, n, kind)?.querySelector(".request-look-text"));

// YN-237 ②, R-55 (design A): folded, each request says in a few lines what goes on now and since when, what needs the
// user, its newest result and its newest follow-up, each with one step; an Ask simple enough is answered there itself;
// nothing else of its tasks is drawn. Its head's time is its last change; its state is said only where its group does
// not say it already; one row of ways in.
const askKeys = (el) => [...el.querySelectorAll(".request-look-card [data-section-key], .request-block-asks [data-section-key]")]
  .map((card) => card.dataset.sectionKey);
const decideLine = (page, n) => page.block(n).querySelector('.request-look-line[data-look="ask"]:not([data-inline])');
const foot = (page, n) => [...page.block(n).querySelectorAll(".request-block-foot > button")].map((b) => [b.dataset.view ?? b.dataset.action, page.text(b)]);

test("each request's first look: what goes on now, what needs you, its result and its follow-up, in English", () => {
  const page = mount();
  const action = (n) => page.block(n).querySelector(".request-block-action");
  // R-7: its status card's first sentence, as of its time, then its task once; Core says nothing is delivered yet.
  const now7 = lineOf(page, 7, "now");
  assert.equal(page.text(now7.querySelector(".request-look-said")), "Two layouts drawn.");
  assert.equal(page.text(now7.querySelector(".request-look-meta")), "Not delivered yetas of 30 min ago");
  assert.equal(page.text(now7.querySelector(".request-look-sub")), "Task progress · YN-91 · in progress",
    "R-87: no author recorded for its version, so none said, never who answers for it now");
  assert.equal(page.text(now7.querySelector(".request-look-label")), "Work progress");
  // Its open Ask, one option and words: the Ask itself, answered in the first look (R-55 §4 "等待选择").
  const ask7 = lineOf(page, 7, "ask");
  assert.equal(ask7.dataset.inline, "");
  assert.equal(page.text(ask7.querySelector(".request-look-label")), "Needs you");
  assert.deepEqual([...page.block(7).querySelectorAll("[data-section-key]")].map((el) => el.dataset.sectionKey), ["yn-91/pick"],
    "folded: that Ask alone is drawn, no card");
  assert.equal(page.block(7).querySelector('[data-step="decide"]'), null, "nothing to go to: it is here");
  assert.equal(lineOf(page, 7, "delivery"), null, "nothing delivered yet");
  assert.equal(action(7), null);
  assert.equal(page.document.activeElement, page.document.body, "shown, nothing takes the focus");
  // R-8: ended with its deliverables, waiting for the user: its result is its first look, and its state and Confirm done
  // say it waits for them; no line says the same again.
  assert.deepEqual([...look(page, 8).querySelectorAll(".request-look-line")].map((el) => el.dataset.look), ["delivery"]);
  const delivered8 = lineOf(page, 8, "delivery");
  assert.deepEqual([...delivered8.querySelectorAll(".request-look-item")].map((row) =>
    [row.dataset.item, page.text(row.querySelector(".request-look-kind")), page.text(row.querySelector(".request-look-said")), page.text(row.querySelector(".request-look-step"))]),
  [["report", "Report", "Export formats compared · version 3", "Full text"], ["pr", "PR", "Export as CSV", "Full text"]],
  "R-87: each thing it delivered, one row each");
  assert.equal(page.text(delivered8.querySelector('[data-item="pr"] .request-look-number')), "#7", "R-126 P-03: a PR's number before its title, apart from it");
  assert.equal(page.text(delivered8.querySelector(".request-look-label")), "Delivered");
  assert.equal(page.text(delivered8.querySelector(".request-look-by")), "YN-92 · 10 min ago", "an older Core names no one: its task, and when");
  assert.equal(delivered8.querySelector(".request-look-tag"), null, "no follow-up: nothing said before or new");
  assert.ok(delivered8.querySelector('[data-item="report"] [data-step="deliverable"]'), "the report Home no longer has opens as its deliverable does");
  assert.equal(action(8).dataset.action, "confirm");
  // R-9: its status is past its validity: said, and dimmed; its follow-up not confirmed delivered.
  const now9 = lineOf(page, 9, "now");
  assert.equal(now9.dataset.dim, "", "dimmed");
  assert.ok(now9.querySelector(".home-stale time[aria-label]"));
  assert.equal(page.text(lineOf(page, 9, "follow").querySelector(".request-look-label")), "Follow-up #1");
  assert.equal(page.text(lineOf(page, 9, "follow").querySelector(".request-look-tag")), "Not confirmed delivered");
  assert.equal(page.text(lineOf(page, 9, "follow").querySelector(".request-look-said")), "And JSON too");
  assert.equal(page.text(lineOf(page, 9, "now").querySelector(".request-look-sub")), "YN-93 Export · in progress", "R-87: who wrote its version, recorded");
  assert.equal(page.text(page.block(9).querySelector(".request-block-follow")), "↩ Follow up");
  assert.equal(action(9), null);
  // R-10 joined R-9's task: its now is that task's.
  assert.equal(page.text(lineOf(page, 10, "now").querySelector(".request-look-said")), "Halfway through the export.");
  // A state its group does not say: the user's decision, theirs to accept; in progress and done, the group says it.
  const state = (n) => page.text(page.block(n).querySelector(".request-state"));
  assert.deepEqual([7, 8, 9, 11].map(state), ["Your decision", "For you to accept", "", ""]);
  assert.match(page.text(lineOf(page, 11, "fact").querySelector(".request-block-fact-meta")), /^Confirmed by you · /);
  assert.equal(page.block(11).querySelector(".request-block-action"), null, "a confirmed request has nothing to do");
  // Its head's time: its last change, R-7's Ask at 20 min, not when it was made; made, in its tip.
  const time7 = page.block(7).querySelector(".request-block-time time");
  assert.equal(page.text(time7), "updated 20 min ago");
  // R-55 §4 rule 3: one row of ways in, each once: follow up, its conversation, its details with how many they list.
  assert.deepEqual(foot(page, 7), [["thread", "Conversation 3"], ["cards", "Details 2"]]);
  assert.deepEqual(foot(page, 9), [["follow", "↩ Follow up"], ["thread", "Conversation 3"], ["cards", "Details 1"]]);
  assert.equal(page.document.querySelector('[role="tablist"], [role="tab"]'), null, "no tabs");
  assert.deepEqual(page.errors, []);
});

test("the same in Chinese", () => {
  const page = mount({ lang: "zh" });
  assert.deepEqual([...look(page, 7).querySelectorAll(".request-look-line > .request-look-label")].map(page.text), ["工作进展", "需要你"]);
  assert.match(page.text(lineOf(page, 7, "now").querySelector(".request-look-meta")), /^未交付截至 30 分钟前$/);
  assert.equal(page.text(lineOf(page, 9, "now").querySelector(".request-look-sub")), "YN-93 Export · 进行中");
  assert.equal(page.text(page.block(7).querySelector(".request-block-time time")), "20 分钟前更新");
  assert.equal(page.text(lineOf(page, 8, "delivery").querySelector('[data-step="deliverable"]')), "全文");
  assert.equal(page.text(lineOf(page, 8, "delivery").querySelector(".request-look-label")), "交付");
  assert.equal(page.text(lineOf(page, 7, "now").querySelector(".request-look-sub")), "任务进展 · YN-91 · 进行中");
  assert.equal(page.text(page.block(8).querySelector(".request-block-action")), "确认完成");
  assert.equal(page.text(page.block(9).querySelector(".request-block-follow")), "↩ 追问");
  assert.equal(page.block(9).querySelector(".request-state"), null, "进行中：分组已经说了");
  assert.ok(lineOf(page, 9, "now").querySelector(".home-stale time[aria-label]"));
  assert.equal(page.text(lineOf(page, 9, "follow").querySelector(".request-look-label")), "追问 #1");
  assert.deepEqual(foot(page, 7).map(([, text]) => text), ["对话 3", "详情 2"]);
  assert.deepEqual(page.errors, []);
});

test("each line's one step: the status's page, Decide, the result's full text; an action says which request it is for", async () => {
  const page = mount();
  lineOf(page, 7, "now").querySelector('[data-step="status"]').click();
  lineOf(page, 8, "delivery").querySelector('[data-step="deliverable"]').click();
  await tick();
  assert.deepEqual(page.calls(), [
    { open: "yn-91", from: "status" },
    { report: { key: "yn-92", version: 3, sectionId: 999 } },
  ]);
  // A second open Ask of its own, four options: the first is answered here, this one is a line with Decide, which
  // unfolds the block at it.
  const data = fixtures();
  const font = section("yn-91/font", "ask", "Pick a font", 10, { owner: { agentId: "x", name: "YN-91 · Design", state: "active" },
    ask: { question: "Which font?", state: "open",
      reply: { options: ["Serif", "Sans", "Mono", "Slab"].map((label) => ({ id: label.toLowerCase(), label })) } }, card: bind("YN-91") });
  page.window.renderPage({ requests: data.requests, sections: [...data.sections, font] });
  await tick();
  assert.equal(page.text(decideLine(page, 7).querySelector(".request-look-said")), "Which font?");
  decideLine(page, 7).querySelector('[data-step="decide"]').click();
  await tick();
  assert.deepEqual(page.calls().at(-1), { decide: "yn-91/font" });
  assert.ok(look(page, 7), "unfolded, the first look stays");
  assert.deepEqual(askKeys(page.block(7)), ["yn-91/pick", "yn-91/font"], "Decide unfolds it at its Ask, under the one answered here");
  page.block(8).querySelector(".request-block-action").click();
  page.block(9).querySelector(".request-block-follow").click();
  assert.deepEqual(page.calls().slice(-2), [{ action: "confirm", n: 8, key: null }, { action: "follow", n: 9, key: null }]);
  assert.equal(page.block(8).querySelector(".request-block-action").getAttribute("aria-label"), "Confirm done: R-8");
  assert.equal(page.block(9).querySelector(".request-block-follow").getAttribute("aria-label"), "Follow up: R-9");
  // A report Home has opens on its page: R-8's, once its report is on the page.
  const { requests, sections } = fixtures();
  const report8 = section("yn-92", "report", "Export formats compared", 10, { id: 999, version: 3, card: bind("YN-92", "done", null),
    body: { root: "body", elements: { body: { type: "BriefBody", props: { summary: { lead: "lead", size: "wide" } }, children: ["lead"] },
      lead: { type: "Markdown", props: { text: "**CSV is enough for now.** JSON can wait." } } } } });
  page.window.renderPage({ requests, sections: [...sections, report8] });
  await tick();
  assert.equal(page.text(lineOf(page, 8, "delivery").querySelector(".request-look-lead")), "CSV is enough for now. JSON can wait.",
    "its conclusion, as written, up to two lines");
  lineOf(page, 8, "delivery").querySelector('[data-step="report"]').click();
  assert.deepEqual(page.calls().at(-1), { open: "yn-92", from: "report" });
  assert.deepEqual(page.errors, []);
});

// R-30: a delivery waiting for the user's confirmation has Follow up beside Confirm done, which goes to the same
// request and confirms nothing; its now line says it waits for the user, and a confirmed one says so.
test("Confirm done has Follow up beside it; waiting for you and confirmed by you are said apart from a task being done", () => {
  const page = mount();
  const actions = (n) => [...page.block(n).querySelectorAll(".request-block-action")];
  assert.deepEqual(actions(8).map((b) => [b.dataset.action, page.text(b), b.getAttribute("aria-label"), b.classList.contains("is-primary")]), [
    ["confirm", "Confirm done", "Confirm done: R-8", true],
    ["follow", "Follow up", "Follow up: R-8", false],
  ]);
  assert.deepEqual(actions(9).map((b) => b.dataset.action), [], "in progress: no action; Follow up is in its foot (R-38 §2.7)");
  actions(8)[1].click();
  assert.deepEqual(page.calls(), [{ action: "follow", n: 8, key: null }], "Follow up confirms nothing");
  assert.equal(page.block(8).querySelector(".request-block-fact-meta"), null, "its state and Confirm done say it waits for the user");
  assert.equal(page.text(page.block(8).querySelector(".request-state")), "For you to accept");
  assert.match(page.text(page.block(11).querySelector(".request-block-fact-meta")), /^Confirmed by you · /);
  assert.doesNotMatch(page.text(page.block(9).querySelector(".request-look")), /to confirm|Confirmed by you/);
  const zh = mount({ lang: "zh" });
  assert.deepEqual([...zh.block(8).querySelectorAll(".request-block-action")].map(zh.text), ["确认完成", "继续跟进"]);
  assert.equal(zh.text(zh.block(8).querySelector(".request-state")), "等你验收");
  assert.match(zh.text(zh.block(11).querySelector(".request-block-fact-meta")), /^你已确认 · /);
  assert.deepEqual([...page.errors, ...zh.errors], []);
});

test("unfolded: the first look stays, then under Details its tasks with their cards, joined tasks and the decisions made", async () => {
  const page = mount({ opened: ["r7", "r10", "r9"] });
  const r7 = page.block(7);
  assert.ok(r7.querySelector(".request-look"), "unfolded, the first look stays as it was");
  assert.deepEqual(askKeys(r7), ["yn-91/pick"], "its open Ask, answered in the first look, not drawn again");
  const body = r7.querySelector(".request-block-body");
  assert.equal(body.dataset.view, "cards");
  const details = body.querySelector(".request-block-details");
  assert.equal(details.hidden, false, "Details is what it opens: no second toggle");
  assert.equal(r7.querySelector(".request-details-toggle, .request-block-fold, .request-opened"), null);
  assert.equal(r7.querySelectorAll('[data-section-key="yn-91"]').length, 1, "its card once, under its task");
  assert.ok(details.querySelector('.request-task[data-task="YN-91"] [data-section-key="yn-91"]'));
  assert.equal(page.text(details.querySelector('.request-task[data-task="YN-91"] .request-task-line .request-task-meta')), "Design · in progress",
    "its key said once on its line, not again in who answers for it");
  const line = details.querySelector(".request-details-decisions .request-task-answered");
  assert.equal(page.text(line), "Answered: Casual copy? → Yes");
  // YN-223: the line opens, in place, its answer card: the question, the reply; its owner resolved it, so nothing
  // more is sent from it; a reply from before Core kept the question with it, said so.
  assert.equal(line.getAttribute("aria-expanded"), "false");
  assert.equal(r7.querySelector('[data-section-key="yn-91/copy"]'), null, "compact until opened");
  line.click();
  await tick(40);
  const answered = r7.querySelector('[data-section-key="yn-91/copy"]');
  assert.ok(answered.classList.contains("is-answer"), "its answer card");
  assert.equal(answered.querySelector(".home-answer-ask").textContent, "Casual copy?");
  assert.deepEqual([...answered.querySelectorAll(".home-answer-bar button")].map((b) => b.textContent.trim()), ["Hide record"],
    "resolved: nothing more is sent from it");
  // Its foot says which view is shown, and which part of the page it controls; no tabs.
  const more = (view) => r7.querySelector(`.request-block-foot > .request-block-more[data-view="${view}"]`);
  assert.deepEqual([more("cards").getAttribute("aria-expanded"), more("thread").getAttribute("aria-expanded")], ["true", "false"]);
  assert.equal(more("cards").getAttribute("aria-controls"), body.id);
  assert.equal(more("thread").getAttribute("aria-controls"), null);
  assert.equal(r7.querySelector('[role="tablist"], [role="tab"], [role="tabpanel"]'), null);
  assert.equal(r7.querySelector(".request-thread"), null);
  // R-10 joined R-9's task: one line under its Details, which shows R-9.
  const joined = page.block(10).querySelector(".request-block-details .request-block-joined");
  assert.match(page.text(joined), /^Joined YN-93 “Halfway through the export” · its card is under R-9/);
  assert.equal(page.block(10).querySelector(".request-task"), null, "the task is under R-9 only");
  joined.querySelector("button").click();
  assert.deepEqual(page.calls().at(-1), { show: 9 });
  assert.equal(page.text(page.block(9).querySelector(".request-task-also")), "Also for R-10");
  // Pressed again, the way in that is shown folds it; its first look stays.
  more("cards").click();
  await tick();
  assert.equal(page.block(7).querySelector(".request-block-body"), null);
  assert.ok(page.block(7).querySelector(".request-look"));
  assert.equal(page.block(7).querySelector('.request-block-more[data-view="cards"]').getAttribute("aria-expanded"), "false");
  assert.deepEqual(page.errors, []);
});

// R-45 §3.4, R-55 §4 rule 3: unfolded, a request's block shows its details or its conversation, one at a time, from the
// same row of ways in, folded or not: each opens its own, the one shown folds it again; no tabs. A request with no task
// has its conversation only. The conversation is unfolded in its view, each line named.
test("one row of ways in: each opens its view, the one shown folds it; no tabs; with no task, its conversation only", async () => {
  const page = mount();
  const b = () => page.block(7);
  const more = (view) => b().querySelector(`.request-block-foot > .request-block-more[data-view="${view}"]`);
  more("thread").click();
  await tick();
  assert.equal(b().querySelector(".request-block-body").dataset.view, "thread");
  assert.deepEqual([...b().querySelectorAll(".request-thread > li")].map((li) => li.dataset.threadItem), ["mine", "note:1", "line:0"]);
  assert.equal(b().querySelector(".request-thread details, .request-thread summary"), null, "unfolded in its view");
  assert.equal(b().querySelector(".request-block-details"), null, "its details are the other view");
  assert.deepEqual([more("cards").getAttribute("aria-expanded"), more("thread").getAttribute("aria-expanded")], ["false", "true"]);
  assert.equal(more("thread").getAttribute("aria-controls"), b().querySelector(".request-block-body").id);
  assert.ok(b().querySelector(".request-look"), "the first look stays above it");
  // The other way in shows its view in its place.
  more("cards").click();
  await tick();
  assert.ok(b().querySelector('.request-task[data-task="YN-91"]'), "its details, its tasks");
  assert.equal(b().querySelector(".request-thread"), null);
  assert.deepEqual([more("cards").getAttribute("aria-expanded"), more("thread").getAttribute("aria-expanded")], ["true", "false"]);
  // The one shown, pressed again, folds it.
  more("cards").click();
  await tick();
  assert.equal(b().querySelector(".request-block-body"), null);
  assert.equal(b().querySelector('[role="tablist"], [role="tab"], .request-block-fold'), null);
  // No task: only its conversation, in its row and unfolded.
  const { requests, sections } = fixtures();
  page.window.renderPage({ requests: [...requests, request(12, 10, "waiting", [])], sections });
  await tick();
  const r12 = page.block(12);
  assert.deepEqual([...r12.querySelectorAll(".request-block-foot > .request-block-more")].map((el) => [el.dataset.view, page.text(el)]),
    [["thread", "Conversation 2"]]);
  r12.querySelector('.request-block-more[data-view="thread"]').click();
  await tick();
  assert.equal(page.block(12).querySelector(".request-block-body").dataset.view, "thread");
  assert.deepEqual([...page.block(12).querySelectorAll(".request-thread > li")].map((li) => li.dataset.threadItem), ["mine", "note:1"]);
  const zh = mount({ lang: "zh", opened: ["r7"] });
  assert.deepEqual([...zh.block(7).querySelectorAll(".request-block-foot > .request-block-more")].map(zh.text), ["对话 3", "详情 2"]);
  assert.equal(zh.block(7).querySelector(".request-block-details").getAttribute("aria-label"), "「Request 7」的详情");
  assert.deepEqual([...page.errors, ...zh.errors], []);
});

// R-45 §3.4: a jump into a request's conversation opens its block there and lands on the follow-up, in the middle of
// the scroller with the focus; that line and the lines named with it are marked, and stay so across the views until
// the block folds. A follow-up the conversation does not have lands on the conversation itself.
test("R-45 a jump lands on its follow-up in the conversation, with the focus; it and the lines named with it stay marked", async () => {
  const page = mount();
  const b = () => page.block(9);
  const marked = () => [...b().querySelectorAll(".request-thread > li[data-focus]")].map((li) => li.dataset.threadItem);
  page.window.jump(9, { reply: 1, with: ["note:1"] });
  await tick();
  assert.equal(b().querySelector(".request-block-body").dataset.view, "thread");
  const reply = b().querySelector('.request-thread > li[data-reply="1"]');
  assert.equal(page.document.activeElement, reply, "the focus on the follow-up");
  assert.deepEqual(marked(), ["note:1", "reply:1"]);
  assert.deepEqual(page.window.scrolled, [["reply:1", "center"]], "in the middle of the scroller");
  // Its details and back by its row: Conversation lands on its newest follow-up again, as it does folded.
  const more = (view) => b().querySelector(`.request-block-foot > .request-block-more[data-view="${view}"]`);
  more("cards").click();
  await tick();
  assert.equal(b().querySelector(".request-thread"), null);
  more("thread").click();
  await tick();
  assert.equal(page.document.activeElement, b().querySelector('.request-thread > li[data-reply="1"]'));
  assert.deepEqual(page.window.scrolled.at(-1), ["reply:1", "center"]);
  // Folded, the marks go; the next jump marks again.
  more("thread").click();
  await tick();
  assert.equal(b().querySelector(".request-block-body"), null);
  assert.deepEqual(marked(), []);
  page.window.jump(9, { reply: 5 });
  await tick();
  assert.equal(page.document.activeElement, b().querySelector(".request-thread"), "no such follow-up: the conversation itself");
  assert.deepEqual(marked(), []);
  assert.deepEqual(page.errors, []);
});

// PR 1089 R1 (P3): a task's other statuses and reports, from before one task had one card, fold under its card.
test("a task's earlier cards fold under it in Details; what goes on now is its newest live status", async () => {
  const page = mount({ opened: ["r7"] });
  const { requests, sections } = fixtures();
  const earlier = section("yn-91/lead", "status", "Lead notes on the layouts", 90, { status: { asOf: ago(90), validFor: 3600, stale: false }, card: bind("YN-91") });
  const nine = section("yn-9", "status", "Nine's card", 3, { author: { agentId: "x", name: "YN-93 · Export" },
    status: { asOf: ago(3), validFor: 3600, stale: false }, card: bind("YN-9") });
  page.window.renderPage({ requests: [...requests, request(12, 10, "doing", [routed(nine, "YN-9")])], sections: [...sections, earlier, nine] });
  await tick();
  const fold = page.block(7).querySelector('.request-task[data-task="YN-91"] > .request-task-earlier');
  assert.equal(page.text(fold.querySelector("summary")), "Earlier card 1");
  assert.equal(fold.open, false, "folded");
  assert.ok(fold.querySelector('[data-section-key="yn-91/lead"]'), "the earlier card, in the fold");
  assert.equal(page.block(7).querySelector('.request-task[data-task="YN-91"] > .request-task-card [data-section-key]').dataset.sectionKey, "yn-91",
    "the newest is its card");
  assert.equal(page.text(lineOf(page, 12, "now").querySelector(".request-look-said")), "Nine's card.");
  assert.deepEqual(page.errors, []);
});

// YN-212 W4: who wrote the version shown (Core's author, C1; else its owner), a card older than the user's reply on
// its task, and the card's earlier versions (C2), each opening the report page at that version by its identity.
test("what goes on now says who wrote it and that it was written before your reply, and opens its earlier versions", async () => {
  const page = mount({ opened: ["r7", "r9"] });
  const { requests, sections } = fixtures();
  const card7 = sections.find((s) => s.key === "yn-91");
  card7.updatedAt = ago(70);
  card7.revisions = [{ version: 1, author: { agentId: "x", name: "YN-91 · Design" }, at: ago(90) }];
  page.window.renderPage({ requests, sections });
  await tick();
  const now = page.block(7).querySelector('.request-task[data-task="YN-91"] > .request-task-card');
  assert.equal(page.text(now.querySelector(".request-task-before")), "Written before your reply", "the reply at 55 min, the card at 70");
  assert.equal(page.text(now.querySelector('[data-section-key="yn-91"] .home-card-author')), "Written by Dev Lead",
    "no author from Core: its owner, not who answers for it, so said");
  assert.equal(page.block(9).querySelector(".home-card-author"), null, "Core's author is who answers for it: not said again (R-55 §5.5)");
  const versions = now.querySelector(".request-task-versions");
  assert.equal(versions.open, false, "folded");
  assert.equal(page.text(versions.querySelector("summary")), "Earlier version 1");
  versions.querySelector("button").click();
  assert.deepEqual(page.calls().at(-1), { report: { key: "yn-91", version: 1, sectionId: card7.id } });
  assert.equal(page.block(9).querySelector(".request-task-versions, .request-task-before"), null);
  assert.deepEqual(page.errors, []);
});

// W5, YN-237 ②: every open Ask is in its block once, unfolded; folded, the block says it in one line with Decide. A
// task two requests share shows its Ask under the first; the other says where, and its Decide goes there. Answered in
// this visit, an Ask stays where it was; the Project's own Asks stand in Needs you.
test("every open Ask is in its unfolded block once: two of one task, one of a shared task, one answered now, the Project's", async () => {
  const page = mount({ opened: ["r7", "r9", "r10"] });
  const data = fixtures();
  const extra = {
    owner: { agentId: "x", name: "YN-91 · Design", state: "active" },
    ask: { question: "Which font?", state: "open", reply: { options: [{ id: "s", label: "Serif" }], freeText: true } }, card: bind("YN-91"),
  };
  const font = section("yn-91/font", "ask", "Pick a font", 10, extra);
  const shared = section("yn-93/scope", "ask", "Export scope", 8, {
    ask: { question: "JSON too?", state: "open", reply: { freeText: true } }, card: bind("YN-93"),
  });
  const mine = section("pick", "ask", "Release window", 6, { ask: { question: "Ship on Friday?", state: "open", reply: { freeText: true } } });
  const render = (sections) => page.window.renderPage({ requests: data.requests, sections, readOnly: false });
  render([...data.sections, font, shared, mine]);
  await tick();
  const keys = askKeys;
  assert.deepEqual(keys(page.block(7)), ["yn-91/pick", "yn-91/font"], "both, in the order they were put, each answerable");
  assert.ok(lineOf(page, 7, "ask").querySelector('.request-look-card [data-section-key="yn-91/pick"]'), "the first in the first look");
  assert.ok(page.block(7).querySelector('.request-block-asks [data-section-key="yn-91/font"]'), "the other under it, unfolded");
  assert.deepEqual(keys(page.block(9)), ["yn-93/scope"], "the shared task's Ask under R-9, where its card is");
  assert.deepEqual(keys(page.block(10)), [], "not drawn again under R-10");
  assert.match(page.text(page.block(10).querySelector(".request-block-body .request-block-joined")), /^Waiting for you under R-9: JSON too\?/);
  // Folded, R-10 says it in one line, under R-9, and its Decide goes there.
  page.block(10).querySelector('.request-block-foot > .request-block-more[data-view="cards"]').click();
  await tick();
  assert.equal(lookText(page, 10, "ask"), "JSON too?under R-9");
  lineOf(page, 10, "ask").querySelector('[data-step="decide"]').click();
  assert.deepEqual(page.calls().at(-1), { action: "answer", n: 9, key: "yn-93/scope" }, "its Decide goes to the Ask under R-9");
  // The Project's own Ask stands on its own (in Needs you on the page, R-27 §3.5), saying whose it is.
  const own = [...page.document.querySelectorAll(".project-ask")];
  assert.deepEqual(own.map((el) => el.dataset.projectAsk), ["pick"]);
  assert.equal(page.text(own[0].querySelector(".home-from")), "Project · From Dev Lead");
  assert.equal(page.document.querySelectorAll('[data-section-key="yn-91/pick"], [data-section-key="yn-93/scope"], [data-section-key="pick"]').length, 3);
  // Core's next read: R-7's first Ask answered. It stays where it was for the visit, its answer in its place.
  const replied = data.sections.map((s) => s.key === "yn-91/pick"
    ? { ...s, version: 3, ask: { ...s.ask, state: "replied", repliedAt: ago(0), replyText: "A" } }
    : s);
  render([...replied, font, shared, mine]);
  await tick();
  assert.deepEqual(keys(page.block(7)), ["yn-91/pick", "yn-91/font"], "nothing moved");
  assert.equal(page.block(7).querySelectorAll('[data-section-key="yn-91/pick"]').length, 1, "not drawn again");
  assert.deepEqual([...page.block(7).querySelectorAll(".request-task-answered")].map(page.text), ["Answered: Casual copy? → Yes"],
    "the Ask answered now is not a line under Details as well");
  assert.deepEqual(page.errors, []);
});

// PR 1098 R1: an Ask kept in History under a key a new open Ask uses again is another section (another identity):
// only the new one is shown as an Ask, held there once answered; the old one stays an Answered line, never a second card.
test("an older Ask in History under the same key stays an Answered line beside the new one", async () => {
  const page = mount({ opened: ["r7"] });
  const data = fixtures();
  const old = section("yn-91/pick", "ask", "Pick a layout", 300, {
    history: true, historyReason: "resolved", card: bind("YN-91"),
    ask: { question: "Which layout, first round?", state: "resolved", reply: { freeText: true }, repliedAt: ago(290), replyText: "B" },
  });
  page.window.renderPage({ requests: data.requests, sections: [...data.sections, old], readOnly: false });
  await tick();
  const block = page.block(7);
  const asks = () => askKeys(block);
  assert.deepEqual(asks(), ["yn-91/pick"]);
  assert.equal(page.document.querySelectorAll('[id="home-section-p1-yn-91/pick"]').length, 1, "one card by that id");
  assert.deepEqual([...block.querySelectorAll(".request-task-answered")].map(page.text),
    ["Answered: Casual copy? → Yes", "Answered: Which layout, first round? → B"], "the live one first, then History's");
  const answered = data.sections.map((s) => s.key === "yn-91/pick" ? { ...s, version: 3, ask: { ...s.ask, state: "replied", repliedAt: ago(0), replyText: "A" } } : s);
  page.window.renderPage({ requests: data.requests, sections: [...answered, old], readOnly: false });
  await tick();
  assert.deepEqual(asks(), ["yn-91/pick"]);
  assert.equal(page.document.querySelectorAll('[id="home-section-p1-yn-91/pick"]').length, 1);
  assert.deepEqual(page.errors, []);
});

// PR 1098 R2: the same visit. The user answers the Ask; its Agent resolves it into History and asks again under the
// same key: the new one is shown alone, the earlier one an Answered line again, and so once the new one is answered.
test("an Ask answered in this visit, resolved and asked again under its key, gives way to the new one", async () => {
  const page = mount({ opened: ["r7"] });
  const data = fixtures();
  const render = (sections) => page.window.renderPage({ requests: data.requests, sections, readOnly: false });
  const block = () => page.block(7);
  const answeredLines = () => [...block().querySelectorAll(".request-task-answered")].map(page.text);
  const first = data.sections.find((s) => s.key === "yn-91/pick");
  const rest = data.sections.filter((s) => s.key !== "yn-91/pick");
  await tick();
  const replied = { ...first, version: 3, ask: { ...first.ask, state: "replied", repliedAt: ago(1), replyText: "A" } };
  render([...rest, replied]);
  await tick();
  assert.equal(askKeys(block()).length, 1);
  const resolved = { ...replied, version: 4, history: true, historyReason: "resolved", ask: { ...replied.ask, state: "resolved" } };
  const again = section("yn-91/pick", "ask", "Pick a layout again", 0, {
    owner: { agentId: "x", name: "YN-91 · Design", state: "active" }, card: bind("YN-91"),
    ask: { question: "Which layout, now that A is in?", state: "open", reply: { freeText: true } },
  });
  render([...rest, resolved, again]);
  await tick();
  const cards = () => [...block().querySelectorAll(".request-look-card [data-section-key], .request-block-asks [data-section-key]")];
  assert.equal(cards().length, 1, "the new one alone");
  assert.match(page.text(cards()[0]), /now that A is in/);
  assert.equal(page.document.querySelectorAll('[id="home-section-p1-yn-91/pick"]').length, 1, "one card by that id");
  assert.ok(answeredLines().includes("Answered: Which layout? → A"), JSON.stringify(answeredLines()));
  render([...rest, resolved, { ...again, version: 2, ask: { ...again.ask, state: "replied", repliedAt: ago(0), replyText: "B" } }]);
  await tick();
  assert.equal(cards().length, 1);
  assert.match(page.text(cards()[0]), /now that A is in/);
  assert.ok(answeredLines().includes("Answered: Which layout? → A"));
  assert.deepEqual(page.errors, []);
});

test("read only: no action; the lines and, unfolded, what was delivered stay", async () => {
  const page = mount({ readOnly: true, opened: ["r8"] });
  assert.equal(page.document.querySelectorAll(".request-block-action, .request-block-follow").length, 0);
  assert.equal(page.block(8).querySelectorAll(".request-block-details .request-deliverable").length, 0, "its report and PR are its delivery line");
  assert.ok(lineOf(page, 8, "delivery").querySelector('[data-step="deliverable"]'), "its delivery's full text stays");
  assert.equal(page.block(9).querySelector(".request-look-line[data-look='follow'] button.talk-link"), null, "no Send again");
});

// R-70: no head across requests leads a Project's page; "Other" holds the Project's cards of no request, the lead's own
// status among them, one row until opened.
test("R-70 Other: the Project's cards of no request, the lead's status one of them, one row closed until opened", async () => {
  const page = mount();
  const { requests, sections } = fixtures();
  const notes = section("notes", "report", "Maintenance notes", 50);
  const window = section("window", "ask", "Release window", 50, {
    ask: { question: "Ship on Friday?", state: "replied", reply: { freeText: true }, repliedAt: ago(45), replyText: "Yes" },
  });
  page.window.renderHead({ requests, sections: [...sections, notes, window] });
  assert.equal(page.document.querySelector("#head .project-head, #head .project-head-lead"), null, "no head, no lead's line");
  const other = page.document.querySelector("#head details.project-others");
  assert.equal(other.open, false);
  assert.equal(page.text(other.querySelector("summary")), "Other 3NewThe project's own cards and reports, of no request");
  assert.equal(other.querySelector("[data-section-key]"), null, "nothing drawn while folded");
  other.open = true;
  other.dispatchEvent(new page.window.Event("toggle"));
  await tick(40);
  assert.deepEqual(page.calls().at(-1), { others: true });
  assert.deepEqual([...other.querySelectorAll(".project-block-cards [data-section-key]")].map((el) => el.dataset.sectionKey).sort(),
    ["development", "notes", "window"], "the lead's status and the report whole, the answered Ask as its answer card");
  assert.equal(other.querySelector('[data-section-key="development"]').id, "home-section-p1-development", "a jump to the lead's card lands on it");
  assert.equal(page.document.querySelectorAll('#head [id="home-section-p1-development"]').length, 1, "the lead's card once");
  // Nothing of no request: no Other.
  page.window.renderHead({ requests: [], sections: [] });
  assert.equal(page.document.querySelector("#head details.project-others"), null);
  const zh = mount({ lang: "zh" });
  zh.window.renderHead({ requests, sections });
  assert.equal(zh.text(zh.document.querySelector("#head details.project-others summary")), "其他 1新项目自己的卡片和报告，不属于任何请求");
  assert.deepEqual([...page.errors, ...zh.errors], []);
});

// R-126 M-03: without motion (here, and under reduced motion) a press on Other's summary opens it with its cards drawn in
// that same task, never one frame open and empty until its toggle event; pressed again, it closes as it always did.
test("R-126 M-03 Other pressed open without motion: its cards drawn with the press, not after its toggle event", async () => {
  const page = mount();
  const { requests, sections } = fixtures();
  page.window.renderHead({ requests, sections });
  const other = page.document.querySelector("#head details.project-others");
  assert.equal(other.open, false);
  assert.equal(other.querySelector("[data-section-key]"), null, "nothing drawn while folded");
  other.querySelector("summary").click();
  // No task has run yet: its toggle event, queued as one, has not come.
  assert.equal(other.open, true);
  assert.deepEqual([...other.querySelectorAll(".project-block-cards [data-section-key]")].map((el) => el.dataset.sectionKey), ["development"],
    "its card drawn with the press");
  assert.deepEqual(page.calls().at(-1), { others: true });
  await tick(40);
  assert.equal(other.open, true, "the toggle event after it keeps it open");
  other.querySelector("summary").click();
  await tick(40);
  assert.equal(other.open, false);
  assert.deepEqual(page.calls().at(-1), { others: false });
  assert.equal(other.querySelector("[data-section-key]"), null, "nothing drawn once closed");
  assert.deepEqual(page.errors, []);
});

// YN-230 (R-41's design): an answered Ask under Other reads the question as the user answered it, then one line of what
// they chose; its record, one toggle away, has the form's answers by field. Read only, nothing can be sent from it.
test("an answered Ask under Other, as R-41 settled it: a form's answers on one line and in its record, read only, in Chinese", async () => {
  const page = mount({ lang: "zh" });
  const question = "R-26 的七项建议，这一轮你想推进哪些？每项都可以之后再加。";
  const picks = ["首页历史按需加载（首选）", "精简已释放执行者列表（推荐）", "减少重复刷新，恢复窗口时补齐（推荐）"];
  const answered = section("yn-221/ask", "ask", "R-31 · 这轮做哪些运行改进？", 50, {
    ask: { question, state: "replied", repliedAt: ago(45), replyText: "Answers to “选择开发范围”:\n- 这轮要做哪些？可多选: …",
      reply: { form: { id: "r31", title: "选择开发范围", fields: [{ id: "picks", type: "multi", label: "这轮要做哪些？可多选", options: [] }] } },
      replySnapshot: { format: 1, projectName: "yuzuno-next", sectionKind: "ask", title: "R-31 · 这轮做哪些运行改进？", question, options: [],
        choice: null, text: null, form: { id: "r31", title: "选择开发范围", fields: [{ id: "picks", type: "multi", label: "这轮要做哪些？可多选", answer: picks }] } } },
  });
  page.window.renderHead({ requests: [], sections: [answered], readOnly: true, othersOpen: true });
  await tick(40);
  const card = page.document.querySelector('#head [data-section-key="yn-221/ask"]');
  assert.ok(card.classList.contains("is-answer"), "its answer card");
  assert.equal(card.querySelector(".home-answer-ask").textContent, "R-26 的七项建议，这一轮你想推进哪些？");
  assert.equal(card.querySelector(".home-answer-picks").textContent, picks.join("、"));
  assert.deepEqual([...card.querySelectorAll(".home-answer-bar button")].map((b) => b.textContent.trim()), ["查看回答记录"]);
  card.querySelector(".home-answer-toggle").click();
  await tick(40);
  const record = card.querySelector(".home-answer-record");
  assert.deepEqual([...record.querySelectorAll(".home-answer-fields > div")].map((row) => [row.querySelector("dt").textContent, row.querySelector("dd").textContent]),
    [["这轮要做哪些？可多选", picks.join("、")]], "each field and its answer");
  assert.deepEqual(page.errors, []);
});

// YN-221 S2: an ended task's card kept in Home's history index (S1) has no body until it is read; where a request's
// block shows it (its result, a task's card under Details), it says it is reading, and those drawn together are read
// in one request.
test("ended tasks' cards in Home's history index are read whole where they show, together in one request", async () => {
  const page = mount({ opened: ["r12"] });
  const reads = [];
  page.window.fetch = async (url) => {
    reads.push(String(url));
    return { ok: true, status: 200, json: async () => ({ entries: [], missing: [] }), text: async () => "{}" };
  };
  const data = fixtures();
  const index = (s) => {
    const { body: _b, attachments: _a, refs: _r, ...rest } = s;
    return { ...rest, bodyOmitted: true, attachmentCount: 0 };
  };
  const shipped = index(section("yn-94", "report", "Export shipped", 50, { history: true, historyReason: "archived", card: bind("YN-94", "done", null) }));
  const finished = index(section("yn-95", "status", "Import finished", 60, { history: true, historyReason: "archived", card: bind("YN-95", "done", null) }));
  const ended = request(12, 70, "ended", [{ ...routed(shipped, "YN-94", "done", null), live: false }, { ...routed(finished, "YN-95", "done", null), live: false }]);
  page.window.renderPage({ requests: [...data.requests, ended], sections: [...data.sections, shipped, finished], readOnly: false });
  await tick(60);
  const states = [...page.block(12).querySelectorAll("[data-history-body]")];
  assert.deepEqual(states.map((el) => el.querySelector("strong")?.textContent), ["Export shipped", "Import finished"], "its result, then the other task's card");
  assert.deepEqual(reads, [`/api/projects/p1/brief/history?entries=${shipped.id}:2,${finished.id}:2`], "one read for both");
  await tick(60);
  assert.equal(page.block(12).querySelectorAll('[data-history-body="missing"]').length, 2, "Core no longer keeps them: said so");
  assert.deepEqual(page.errors, []);
});

// YN-223 with YN-221 S2: an Ask answered before this visit and resolved since, kept in Home's history index, is one
// compact line under Details; opened, its card is read whole first, saying so under its title, then drawn.
test("an answered Ask in Home's history index opens from its line to its card read whole, reading meanwhile", async () => {
  const page = mount({ opened: ["r7"] });
  const reads = [];
  page.window.fetch = async (url) => {
    reads.push(String(url));
    return { ok: true, status: 200, json: async () => ({ entries: [], missing: [] }), text: async () => "{}" };
  };
  const data = fixtures();
  const kept = section("yn-91/tone", "ask", "Which tone?", 90, {
    history: true, historyReason: "resolved", card: bind("YN-91"),
    ask: { question: "Formal or casual tone?", state: "resolved", repliedAt: ago(85), replyText: "Casual",
      reply: { options: [{ id: "f", label: "Formal" }, { id: "c", label: "Casual" }] } },
  });
  const { body: _b, attachments: _a, refs: _r, ...rest } = kept;
  const indexed = { ...rest, bodyOmitted: true, attachmentCount: 0 };
  page.window.renderPage({ requests: data.requests, sections: [...data.sections, indexed], readOnly: false });
  await tick(60);
  const line = page.block(7).querySelector('[data-answered="yn-91/tone"] .request-task-answered');
  assert.equal(page.text(line), "Answered: Formal or casual tone? → Casual", "the index row's question and reply, in one line");
  assert.deepEqual(reads, [], "nothing read while it is a line");
  line.click();
  await tick(60);
  const reading = page.block(7).querySelector('[data-answered="yn-91/tone"] [data-history-body]');
  assert.ok(reading, "opened: its card is read whole first");
  assert.deepEqual(reads, [`/api/projects/p1/brief/history?entries=${kept.id}:2`]);
  assert.deepEqual(page.errors, []);
});

// R-38 §2.2, §3, unfolded (YN-237 ②): R-38 itself, its design delivered, the same task implementing; each outcome a
// segment, a button that says it under the bar; its PRs under Details. Its PR 1121 merged: S1 is merged; 1122 open: S2
// in progress as its author marked it. With PRs, the bar counts features and Yuzuno's delivery line is under it (YN-274).
test("R-38 unfolded: its bar by outcome, the outcome a segment opens, one next step; its PRs under Details", async () => {
  const page = mount({ opened: ["r38"] });
  const plan = (steps) => ({ root: "body", elements: {
    body: { type: "BriefBody", props: { summary: { lead: "lead", progress: "plan", size: "wide" } }, children: ["lead", "plan"] },
    lead: { type: "Markdown", props: { text: "Implementing." } }, plan: { type: "Plan", props: { steps } } } });
  const card = section("yn-227", "status", "R-38 in progress", 4, { status: { asOf: ago(4), validFor: 3600, stale: false }, card: bind("YN-227"),
    author: { agentId: "x", name: "YN-91 · Design" }, body: plan([
      { id: "s1", text: "Contract — summary.progress", state: "done", prs: [1121] },
      { id: "s2", text: "Core — progress and installs", state: "doing", prs: [1122] },
      { id: "s3", text: "View", state: "todo" }]) });
  const pull = (number, state, installed) => ({ number, title: `PR ${number}`, url: `https://example.test/pull/${number}`, repository: "o/r", state,
    mergedAt: state === "merged" ? ago(30) : null, installed });
  const routedCard = { ...routed(card, "YN-227"), prs: { items: [pull(1121, "merged", false), pull(1122, "open", null)] } };
  page.window.renderPage({ requests: [request(38, 300, "doing", [routedCard])], sections: [card] });
  await tick();
  const b = page.block(38);
  assert.equal(b.dataset.group, "doing", "a design delivered is no request done");
  assert.equal(b.querySelector(".request-state"), null, "in progress: its group says it");
  assert.equal(page.text(b.querySelector(".request-bar-label")), "Features done 1/3");
  const segs = [...b.querySelectorAll(".request-bar-cells > .request-bar-seg")];
  assert.deepEqual(segs.map((s) => s.dataset.state), ["merged", "doing", "todo"]);
  assert.equal(b.querySelector(".request-bar-cells").style.getPropertyValue("--bar-columns"), "3", "three outcomes, one row of three");
  const button = b.querySelector(".request-progress");
  assert.equal(button.getAttribute("aria-label"),
    "Features done 1/3 · 1 merged · install not verified. Contract: merged · install not verified; Core: in progress; View: planned");
  assert.equal(button.getAttribute("aria-expanded"), "false");
  // R-113 §2.1: the line under the bar, inside its button, names the step in progress; one in progress, no count.
  assert.ok(button.contains(b.querySelector(".request-bar")));
  assert.equal(page.text(button.querySelector(".request-bar-now-title")), "Core");
  assert.equal(button.querySelector(".request-bar-now-more, .request-bar-now-state"), null);
  button.click();
  await tick();
  const dialog = page.document.getElementById(button.getAttribute("aria-controls"));
  assert.ok(dialog && !b.contains(dialog), "the progress list lives outside the card");
  assert.equal(button.getAttribute("aria-expanded"), "true");
  // R-113 §2.3 (A): it opens on the outcomes, their list focused, the bar's count its title; no tabs, no recent progress.
  assert.equal(dialog.querySelector(".request-progress-switch, .request-recent, [aria-pressed]"), null);
  assert.equal(page.text(dialog.querySelector(".request-progress-title")), "Features done 1/3 · 1 merged · install not verified");
  assert.equal(page.document.activeElement, dialog.querySelector('.request-progress-content[role="region"]'));
  assert.equal(page.document.activeElement.getAttribute("aria-label"), "Outcomes");
  assert.equal(page.text(dialog.querySelector(".request-progress-foot")), "Progress history →");
  const outcomes = [...dialog.querySelectorAll(".request-outcomes li")];
  assert.deepEqual(outcomes.map((item) => [page.text(item.querySelector("strong")), page.text(item.querySelector("div > span"))]), [
    ["Contract", "merged · install not verified"], ["Core", "in progress"], ["View", "planned"]]);
  assert.deepEqual(outcomes.map((item) => [item.hasAttribute("data-now"), item.getAttribute("aria-current")]),
    [[false, null], [true, "step"], [false, null]], "what the line names, lit, the current step");
  const first = outcomes[0];
  assert.equal(page.text(first.querySelector("p")), "summary.progress");
  assert.equal(page.text(first.querySelector("a")), "#1121 merged · install not verified");
  page.document.dispatchEvent(new page.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await tick();
  assert.equal(page.document.activeElement, button);
  assert.equal(button.getAttribute("aria-expanded"), "false");
  assert.equal(b.querySelector(".request-next"), null, "R-113 §2.4: the step in progress is the line under the bar, not said again");
  assert.deepEqual([...b.querySelectorAll(".request-block-details .request-evidence section")].map((s) => [s.dataset.evidence, page.text(s.querySelector("h4"))]),
    [["pending", "Merged · install not verified 1"], ["open", "Not merged yet 1"]]);
  assert.deepEqual(page.errors, []);
});

// YN-274 (R-88): R-87's card as the user saw it, four features done and the delivery step naming #1198, whose Core
// checks failed: the bar counts the features, and Yuzuno's delivery line under it says the failure, when it read it and
// the PR already installed; folded and unfolded, in both languages. A running check read long ago is called out of date.
test("YN-274 the delivery line under the bar: each PR once, in Yuzuno's words, when it read it, in both languages", async () => {
  for (const lang of ["en", "zh"]) {
    const t = (en, zh) => (lang === "en" ? en : zh);
    const plan = { root: "body", elements: {
      body: { type: "BriefBody", props: { summary: { lead: "lead", progress: "plan", size: "wide" } }, children: ["lead", "plan"] },
      lead: { type: "Markdown", props: { text: "Implementing." } },
      plan: { type: "Plan", props: { steps: [{ id: "a", text: "Images", state: "done" }, { id: "b", text: "Replies", state: "done" },
        { id: "c", text: "History", state: "done" }, { id: "d", text: "Browser check", state: "done" },
        { id: "pr", text: "PR, CI and review", state: "doing", prs: [1198] }] } } } };
    const card = section("yn-273", "status", "R-87 in progress", 4, { status: { asOf: ago(4), validFor: 86_400, stale: false }, card: bind("YN-273"), body: plan });
    const facts = (checks, extra = {}) => ({ headSha: "a".repeat(40), observedAt: ago(3), stale: false, readFailed: false, lastAttemptAt: null,
      checks: { complete: true, observedAt: ago(3), failed: [], cancelled: [], pending: [], passed: 5, ...checks }, review: null, earlierReview: false,
      mergeQueue: null, ...extra });
    const pr = (delivery) => ({ number: 1198, title: "Request conversation", url: "https://example.test/pull/1198", repository: "o/r", state: "open",
      mergedAt: null, installed: null, delivery });
    const installed = { number: 1190, title: "Earlier slice", url: "https://example.test/pull/1190", repository: "o/r", state: "merged",
      mergedAt: ago(600), installed: true };
    const data = (delivery) => ({ requests: [request(87, 300, "doing", [{ ...routed(card, "YN-273"), prs: { items: [pr(delivery), installed] } }])],
      sections: [card] });
    for (const opened of [[], ["r87"]]) {
      const page = mount({ lang, opened });
      page.window.renderPage(data(facts({ state: "failure", failed: ["Core build and test"] })));
      await tick();
      const b = page.block(87);
      const now = b.querySelector(".request-block-now");
      assert.equal(page.text(now.querySelector(".request-bar-label")), t("Features done 4/5", "功能已完成 4/5"));
      assert.equal(page.text(now.querySelector(".request-delivery-label")), t("Delivery", "交付"));
      assert.equal(now.querySelector(".request-delivery ul").getAttribute("aria-label"), t("Delivery, as Yuzuno read it", "交付，由 Yuzuno 核对"));
      const rows = [...now.querySelectorAll(".request-delivery li")];
      assert.deepEqual(rows.map((li) => [li.dataset.stage, li.dataset.tone]), [["checksFailed", "fix"], ["installed", "done"]]);
      assert.equal(page.text(rows[0].querySelector(".request-delivery-text")),
        t("#1198 Checks failed: Core build and test; needs a fix", "#1198 自动检查没过：Core build and test 失败，待修复"));
      assert.equal(page.text(rows[0].querySelector(".request-delivery-at")), t("Yuzuno read it 3 min ago", "Yuzuno 核对于 3 分钟前"));
      assert.equal(rows[0].querySelector(".request-delivery-at[data-stale]"), null);
      assert.equal(rows[0].querySelector("a").getAttribute("href"), "https://example.test/pull/1198");
      assert.equal(page.text(rows[1]), t("#1190 Installed", "#1190 已装"));
      assert.equal(rows[1].querySelector(".request-delivery-at"), null, "a merged PR is settled: no read time");
      assert.equal(page.text(now.querySelector(".request-bar-now-title")), "PR, CI and review", "its step in progress, as its author marked it");
      assert.equal(now.querySelector(".request-next"), null);
      assert.deepEqual(page.errors, []);
    }
    // Green now, waiting for review; a review of an earlier head is no review of this one.
    const page = mount({ lang, opened: ["r87"] });
    page.window.renderPage(data(facts({ state: "success" }, { earlierReview: true })));
    await tick();
    assert.equal(page.text(page.block(87).querySelector(".request-delivery li .request-delivery-text")),
      t("#1198 Checks passed; waiting for review · the last review was of an earlier commit", "#1198 检查已过，等待审查 · 上一轮审查针对旧提交"));
    // A check still running, read long ago: may be out of date.
    page.window.renderPage(data(facts({ state: "pending", pending: ["Core build and test"] }, { stale: true })));
    await tick();
    const at = page.block(87).querySelector(".request-delivery li .request-delivery-at[data-stale]");
    assert.equal(page.text(at), t("Yuzuno read it 3 min ago · may be out of date", "Yuzuno 核对于 3 分钟前 · 可能已过期"));
    assert.deepEqual(page.errors, []);
  }
});

// R-64: past five outcomes the bar goes on in a second row, at five columns; its cells keep the outcomes' order.
test("R-64 seven outcomes: five columns, the sixth and seventh in a second row, in order; eleven: 5 + 5 + 1", async () => {
  const page = mount({ opened: ["r63"] });
  const names = ["第一步：合成报告改版时保留表格", "第二步：写明任务卡计划的步骤名", "第三步：按原话另开关联的新请求", "第四步：让执行者查到所属的请求",
    "第五步：按提交汇总检查并通知换头", "第六步：对齐资源说明与目录报错", "第七步：拒绝超前时间并标明来源"];
  const render = async (count) => {
    const steps = Array.from({ length: count }, (_, i) => ({ id: `s${i + 1}`, text: names[i] ?? `第 ${i + 1} 步`, state: i === 0 ? "done" : i === 1 ? "doing" : "todo" }));
    const card = section("yn-63", "status", "R-63 in progress", 4, { status: { asOf: ago(4), validFor: 3600, stale: false }, card: bind("YN-63"),
      body: { root: "body", elements: {
        body: { type: "BriefBody", props: { summary: { lead: "lead", progress: "plan", size: "wide" } }, children: ["lead", "plan"] },
        lead: { type: "Markdown", props: { text: "Implementing." } }, plan: { type: "Plan", props: { title: "Steps", steps } } } } });
    page.window.renderPage({ requests: [request(63, 300, "doing", [routed(card, "YN-63")])], sections: [card] });
    await tick();
    return page.block(63);
  };
  let b = await render(7);
  assert.equal(b.querySelector(".request-bar-cells").style.getPropertyValue("--bar-columns"), "5");
  assert.deepEqual([...b.querySelectorAll(".request-bar-cells > .request-bar-seg")].map((seg) => seg.dataset.state),
    ["done", "doing", "todo", "todo", "todo", "todo", "todo"]);
  const parts = names.map((name, i) => `${name}: ${i === 0 ? "done" : i === 1 ? "in progress" : "planned"}`);
  assert.equal(b.querySelector(".request-progress").getAttribute("aria-label"), `Done 1/7. ${parts.join("; ")}`,
    "the button names each step and its state in plan order");
  assert.equal(page.text(b.querySelector(".request-bar-label")), "Done 1/7");
  assert.equal(page.text(b.querySelector(".request-bar-now-title")), "第二步：写明任务卡计划的步骤名");
  b.querySelector(".request-progress").click();
  await tick();
  const menu = page.document.querySelector(".request-progress-menu");
  assert.deepEqual([...menu.querySelectorAll(".request-outcomes strong")].map(page.text), names);
  assert.match(page.text(menu.querySelector(".request-outcomes li:last-child")), /第七步：拒绝超前时间并标明来源.*planned/);
  page.document.body.dispatchEvent(new page.window.Event("pointerdown", { bubbles: true }));
  await tick();
  assert.equal(page.document.querySelector(".request-progress-menu"), null);
  b = await render(11);
  assert.equal(b.querySelectorAll(".request-bar-cells > .request-bar-seg").length, 11, "eleven of one plan: one cell each, 5 + 5 + 1");
  assert.equal(b.querySelector(".request-bar-cells").style.getPropertyValue("--bar-columns"), "5");
  b = await render(5);
  assert.equal(b.querySelector(".request-bar-cells").style.getPropertyValue("--bar-columns"), "5", "five: one row");
  assert.deepEqual(page.errors, []);
});

// R-113 §2.1–2.4: R-112 as the user saw it, two steps in progress at once, one in each of two tasks' Plans. The line
// under the bar names the first in plan order, its task's short name before it, and counts the other; with none in
// progress, the first waiting on a condition, said so, and counts the others waiting; only planned, no line. The popup
// lights each the line counts, the first the current step, and keyboard leaves it at the bar. The left says the step
// no more, while a task's condition stays its Next. In both languages.
test("R-113 the line under the bar: the first step in progress in plan order, the others counted, waiting said; none for a plan only planned", async () => {
  for (const lang of ["en", "zh"]) {
    const t = (en, zh) => (lang === "en" ? en : zh);
    const page = mount({ lang, opened: ["r112"] });
    const plan = (steps) => ({ root: "body", elements: {
      body: { type: "BriefBody", props: { summary: { lead: "lead", progress: "plan", size: "wide" } }, children: ["lead", "plan"] },
      lead: { type: "Markdown", props: { text: "Investigating." } }, plan: { type: "Plan", props: { steps } } } });
    const card = (key, task, shortName, steps) => section(key, "status", `${task} in progress`, 4, { status: { asOf: ago(4), validFor: 3600, stale: false },
      card: { ...bind(task), task: { ...bind(task).task, shortName } }, body: plan(steps) });
    const render = async (cards, extra = []) => {
      page.window.renderPage({ requests: [request(112, 300, "doing", [...cards.map((c) => routed(c, c.card.task.id)), ...extra])], sections: cards });
      await tick();
      return page.block(112);
    };
    const long = "盘点 14 个模板的字段与文案，并核对每一项在中英文界面里的实际显示与截断位置";
    let b = await render([
      card("yn-294", "YN-294", "只读调查", [{ id: "a", text: "Read the dispatch", state: "done" }, { id: "b", text: long, state: "doing" },
        { id: "c", text: "Write the findings", state: "todo" }]),
      card("yn-298", "YN-298", "Design", [{ id: "a", text: "Draft the layout", state: "doing" }, { id: "b", text: "Preview", state: "todo" }])]);
    let line = b.querySelector(".request-progress > .request-bar-now");
    assert.equal(line.dataset.state, "doing");
    assert.equal(page.text(line.querySelector(".request-bar-now-title")), `只读调查 · ${long}`,
      "the first in plan order, named by its task, whole: the style cuts it to the line");
    assert.equal(page.text(line.querySelector(".request-bar-now-more")), t("· +1 in progress", "· 另 1 项在做"));
    assert.equal(line.querySelector(".request-bar-now-state"), null);
    assert.equal(b.querySelector(".request-next"), null, "§2.4: no Next saying the same step");
    const button = b.querySelector(".request-progress");
    button.click();
    await tick();
    let menu = page.document.querySelector(".request-progress-menu");
    assert.deepEqual([...menu.querySelectorAll(".request-outcomes li")].map((li) => [li.hasAttribute("data-now"), li.getAttribute("aria-current")]),
      [[false, null], [true, "step"], [false, null], [true, null], [false, null]], "both in progress lit, the line's the current step");
    assert.equal(page.document.activeElement, menu.querySelector(".request-progress-content"));
    // Tab from its last stop, Progress history, leaves it at the bar; so does Shift+Tab from its first, the close button.
    const key = (init) => page.document.dispatchEvent(new page.window.KeyboardEvent("keydown", { bubbles: true, ...init }));
    menu.querySelector(".request-progress-foot button").focus();
    key({ key: "Tab" });
    await tick();
    assert.equal(page.document.querySelector(".request-progress-menu"), null);
    assert.equal(page.document.activeElement, button);
    button.dispatchEvent(new page.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await tick();
    menu = page.document.querySelector(".request-progress-menu");
    assert.ok(menu, "ArrowDown opens it");
    menu.querySelector(".request-progress-head button").focus();
    key({ key: "Tab", shiftKey: true });
    await tick();
    assert.equal(page.document.querySelector(".request-progress-menu"), null);
    assert.equal(page.document.activeElement, button);
    // None in progress: the first waiting on a condition, said so, the other counted; a task's own condition stays its Next.
    const blocker = "Waiting for the sample machine.";
    b = await render([card("yn-294", "YN-294", "只读调查", [{ id: "a", text: "Read", state: "done" }, { id: "b", text: "Wait for the sample", state: "blocked" },
      { id: "c", text: "Wait for the key", state: "blocked" }, { id: "d", text: "Report", state: "todo" }])],
    [{ ...routed(null, "YN-296"), task: { id: "YN-296", status: "doing", archived: false, blocker } }]);
    line = b.querySelector(".request-bar-now");
    assert.equal(line.dataset.state, "blocked");
    assert.equal(line.querySelector(".request-bar-seg").dataset.state, "blocked");
    assert.equal(page.text(line.querySelector(".request-bar-now-state")), t("Waiting on a condition ·", "等条件 ·"));
    assert.equal(page.text(line.querySelector(".request-bar-now-title")), "Wait for the sample", "one Plan: no task name before it");
    assert.equal(page.text(line.querySelector(".request-bar-now-more")), t("· +1 waiting", "· 另 1 项等条件"));
    assert.equal(page.text(b.querySelector(".request-next .request-next-text")), blocker, "a condition is still its Next");
    // Only planned: no line, no empty row.
    b = await render([card("yn-294", "YN-294", "只读调查", [{ id: "a", text: "Read", state: "todo" }, { id: "b", text: "Report", state: "todo" }])]);
    assert.ok(b.querySelector(".request-progress"));
    assert.equal(b.querySelector(".request-bar-now"), null);
    // The bar alone, and its steps for a wide card's side, shown by the style only there (R-133).
    assert.deepEqual([...b.querySelector(".request-progress").children].map((el) => el.className), ["request-bar", "request-bar-steps"]);
    assert.equal(b.querySelector(".request-bar-steps").getAttribute("aria-hidden"), "true", "its label says the steps");
    assert.deepEqual([...b.querySelectorAll(".request-bar-step-name")].map((el) => page.text(el)), ["Read", "Report"]);
    assert.deepEqual(page.errors, []);
  }
});

// YN-249 (R-64 follow-up #1): R-63 and R-64 share one task with a Plan of seven. Its bar is drawn once, under R-63; R-64,
// unfolded too, draws no bar, no count and no next step of it: its first look says where that progress is, one step
// there, and its own reply stays; the task is still under its Details. Synthetic data.
test("YN-249 a task two requests share: its bar once, under R-63; R-64 says where it is, one step there, in both languages", async () => {
  for (const lang of ["en", "zh"]) {
    const page = mount({ lang, opened: ["r63", "r64"] });
    const steps = Array.from({ length: 7 }, (_, i) => ({ id: `s${i + 1}`, text: `Step ${i + 1}`, state: i === 0 ? "done" : i === 1 ? "doing" : "todo" }));
    const card = section("yn-63", "status", "R-63 in progress", 40, { status: { asOf: ago(40), validFor: 3600, stale: false }, card: bind("YN-63"),
      body: { root: "body", elements: {
        body: { type: "BriefBody", props: { summary: { lead: "lead", progress: "plan", size: "wide" } }, children: ["lead", "plan"] },
        lead: { type: "Markdown", props: { text: "Implementing." } }, plan: { type: "Plan", props: { title: "Steps", steps } } } } });
    const r63 = request(63, 300, "doing", [routed(card, "YN-63")]);
    const r64 = request(64, 100, "doing", [routed(card, "YN-63")], { notes: [{ note: "Joined YN-63; the rows change is in.", by: desk, at: ago(10) }] });
    page.window.renderPage({ requests: [r64, r63], sections: [card] });
    await tick();
    const t = (en, zh) => (lang === "en" ? en : zh);
    assert.equal(page.block(63).querySelectorAll(".request-bar-cells > .request-bar-seg").length, 7, "the whole Plan under R-63");
    assert.equal(page.text(page.block(63).querySelector(".request-bar-label")), t("Done 1/7", "完成 1/7"));
    assert.equal(lineOf(page, 63, "source"), null, "R-63 shows the progress itself");
    const b = page.block(64);
    assert.ok(b.querySelector(".request-block-body"), "R-64 unfolded");
    assert.equal(b.querySelector(".request-block-now, .request-bar-seg, .request-bar-label, .request-next"), null,
      "no bar, no count, no next step of the task it joined");
    const source = lineOf(page, 64, "source");
    assert.equal(page.text(source.querySelector(".request-look-label")), t("Progress", "进度"));
    assert.equal(page.text(source.querySelector(".request-look-said")),
      t("Joined YN-63 “R-63 in progress” · its whole progress is under R-63", "并入 YN-63「R-63 in progress」· 整份进度在 R-63 下"));
    const step = source.querySelector('[data-step="source"]');
    assert.equal(page.text(step), t("Show R-63", "查看 R-63"));
    assert.equal(step.getAttribute("aria-label"), t("Show R-63, where YN-63's progress is", "查看 R-63，YN-63 的进度在那里"));
    step.click();
    assert.deepEqual(page.calls().at(-1), { show: 63 });
    // Its own reply, newer than the shared card, is its own line; the shared task is still under its Details.
    assert.equal(lookText(page, 64, "reply"), t("Joined YN-63; the rows change is in.10 min ago", "Joined YN-63; the rows change is in.10 分钟前"));
    assert.ok(b.querySelector(".request-block-details .request-block-joined"));
    assert.deepEqual(page.errors, []);
  }
});

// YN-237 ③: a request no Plan names the outcomes of: Core draws its bar from its tasks and PRs, one segment each.
test("with no Plan, Core's bar from its tasks and PRs, unfolded; with one PR and one task, no bar", async () => {
  const page = mount({ opened: ["r60"] });
  const one = section("yn-61", "status", "Two PRs going", 4, { status: { asOf: ago(4), validFor: 3600, stale: false }, card: bind("YN-61") });
  const pull = (number, state, installed) => ({ number, title: `Slice ${number}`, url: `https://example.test/pull/${number}`, repository: "o/r", state,
    mergedAt: state === "merged" ? ago(30) : null, installed });
  const cards = [{ ...routed(one, "YN-61"), prs: { items: [pull(1301, "merged", true), pull(1302, "open", null)] } }];
  page.window.renderPage({ requests: [request(60, 300, "doing", cards)], sections: [one] });
  await tick();
  const b = page.block(60);
  assert.ok(b.querySelector('.request-block-now[data-track]'), "Core's bar");
  assert.deepEqual([...b.querySelectorAll(".request-bar-cells > .request-bar-seg")].map((s) => s.dataset.state), ["available", "doing"]);
  assert.ok(b.querySelector(".request-progress").getAttribute("aria-label").endsWith("#1301 Slice 1301: usable; #1302 Slice 1302: in progress"));
  assert.equal(b.querySelector(".request-bar-now"), null, "R-113 §2.1: Core's bar has no line; its open PR is the delivery line's");
  page.window.renderPage({ requests: [request(60, 300, "doing", [{ ...cards[0], prs: { items: [pull(1301, "merged", true)] } }])], sections: [one] });
  await tick();
  assert.equal(page.block(60).querySelector(".request-bar-seg"), null);
  assert.deepEqual(page.errors, []);
});

// YN-245 (R-60 #3): a bar written before a PR merged and a follow-up (R-41), or from a status past its validity with
// nothing after it (R-42), has no line above it saying the summary may be out of date, in either language. What stays:
// the bar, dimmed as before, its segments and next step; folded, the now line's time, what came after it and the
// status's validity; the follow-up, folded and unfolded.
const yn245 = () => {
  const plan = (steps) => ({ root: "body", elements: {
    body: { type: "BriefBody", props: { summary: { lead: "lead", progress: "plan", size: "wide" } }, children: ["lead", "plan"] },
    lead: { type: "Markdown", props: { text: "Exporting." } }, plan: { type: "Plan", props: { steps } } } });
  const card41 = section("yn-231", "status", "Export", 60, { status: { asOf: ago(60), validFor: 86_400, stale: false }, card: bind("YN-231"),
    author: { agentId: "x", name: "YN-91 · Design" }, body: plan([{ id: "a", text: "Export CSV", state: "doing" }, { id: "b", text: "Export JSON", state: "todo" }]) });
  const card42 = section("yn-232", "status", "Import", 300, { status: { asOf: ago(300), validFor: 3600, stale: true }, card: bind("YN-232"),
    author: { agentId: "x", name: "YN-91 · Design" }, body: plan([{ id: "a", text: "Import CSV", state: "doing" }, { id: "b", text: "Import JSON", state: "todo" }]) });
  const merged = { number: 1130, title: "PR 1130", url: "https://example.test/pull/1130", repository: "o/r", state: "merged", mergedAt: ago(10), installed: null };
  const r41 = request(41, 200, "doing", [{ ...routed(card41, "YN-231"), prs: { items: [merged] } }], {
    replies: [{ n: 1, text: "JSON too, please", textBlocks: null, images: [], files: [], at: ago(5), messageId: "m41-1",
      deliveredTo: [{ agentId: "d", delivery: "accepted" }] }],
    notes: [{ note: "On it.", by: desk, at: ago(199) }, { note: "Yes: JSON comes after CSV.", by: desk, at: ago(3), replyTo: [1] }] });
  const r42 = request(42, 400, "doing", [routed(card42, "YN-232")]);
  return { requests: [r41, r42], sections: [card41, card42] };
};
const BANNER = /Summary written|may be out of date|Summary past its validity|摘要写于|可能已不准|摘要已过有效期/;

test("YN-245 no line above the bar says the summary may be out of date; the bar, what came after and the follow-up stay", async () => {
  for (const lang of ["en", "zh"]) {
    const t = (en, zh) => (lang === "en" ? en : zh);
    // The progress headline and the bar share one row, with no separate stale banner.
    const page = mount({ lang, opened: ["r41", "r42"] });
    page.window.renderPage(yn245());
    await tick();
    for (const n of [41, 42]) {
      const b = page.block(n);
      assert.equal(b.querySelector(".request-stale"), null, `R-${n}`);
      assert.doesNotMatch(page.text(b), BANNER, `R-${n}`);
      const now = b.querySelector(".request-block-now");
      assert.deepEqual([...now.children].map((el) => el.className), ["request-headline", "request-progress"]);
      assert.equal(now.firstElementChild.firstElementChild, lineOf(page, n, "now"), `R-${n}: progress comes first`);
      assert.ok(now.querySelector(".request-progress").hasAttribute("data-dim"), `R-${n}: written before what came after, dimmed as before, its line too`);
      assert.equal(b.querySelectorAll(".request-bar > .request-bar-cells > .request-bar-seg").length, 2, `R-${n}`);
      assert.equal(page.text(now.querySelector(".request-bar-now-title")), n === 41 ? "Export CSV" : "Import CSV", `R-${n}: its step in progress`);
      assert.equal(now.querySelector(".request-next"), null, `R-${n}`);
    }
    assert.equal(page.text(page.block(41).querySelector(".request-bar-label")), t("Features done 0/2", "功能已完成 0/2"));
    // The follow-up and the project's reply, readable unfolded, whichever way the block draws them.
    for (const said of ["JSON too, please", "Yes: JSON comes after CSV."]) assert.ok(page.text(page.block(41)).includes(said), said);
    // Folded: the now line's time, what came after it, the status's validity and the follow-up.
    const folded = mount({ lang });
    folded.window.renderPage(yn245());
    await tick();
    const now41 = lineOf(folded, 41, "now");
    assert.match(folded.text(now41.querySelector(".request-look-meta")), t(/since then #1130 merged/, /之后#1130 合入/));
    assert.ok(now41.hasAttribute("data-dim"));
    assert.ok(lineOf(folded, 42, "now").querySelector(".home-stale time[aria-label]"));
    assert.equal(folded.text(lineOf(folded, 41, "follow").querySelector(".request-look-label")), t("Follow-up #1", "追问 #1"));
    assert.equal(folded.text(lineOf(folded, 41, "project").querySelector(".request-look-said")), "Yes: JSON comes after CSV.",
      "the project's reply, folded, on its own line under the follow-up (R-87)");
    for (const n of [41, 42]) assert.doesNotMatch(folded.text(folded.block(n)), BANNER, `R-${n} folded`);
    assert.deepEqual([...page.errors, ...folded.errors], []);
  }
});

// A passive request with three installed PRs.
const R14_BLOCKER = "Old CPU peak not reproduced; continue once a comparable sample exists.";
const r14 = () => {
  const pull = (number, title) => ({ number, title, url: `https://example.test/pull/${number}`, repository: "o/r", state: "merged",
    mergedAt: ago(600), installed: true });
  const card = section("yn-197", "status", "CPU check", 45, { status: { asOf: ago(45), validFor: 86_400, stale: false }, card: bind("YN-197", "blocked") });
  const routedCard = { ...routed(card, "YN-197", "blocked"), task: { id: "YN-197", status: "blocked", archived: false, blocker: R14_BLOCKER },
    prs: { items: [pull(1040, "Deliver once"), pull(1042, "Read state once"), pull(1047, "Continue after the list")] } };
  return { requests: [request(14, 900, "doing", [routedCard])], sections: [card] };
};

test("R-68 passive requests show the condition while Details keeps the full record", async () => {
  for (const lang of ["en", "zh"]) {
    const page = mount({ lang });
    page.window.renderPage(r14());
    await tick();
    const b = page.block(14);
    const summary = () => page.text(b.querySelector("[data-wait-summary]"));
    assert.equal(summary(), R14_BLOCKER);
    assert.equal(b.querySelector(".request-bar, [data-look]"), null);
    b.querySelector('[data-view="cards"]').click();
    await tick();
    const details = b.querySelector(".request-block-body");
    assert.equal(summary(), R14_BLOCKER);
    assert.equal(b.querySelectorAll(".request-next").length, 1);
    details.querySelector(".request-progress").click();
    await tick();
    assert.deepEqual([...page.document.querySelectorAll(".request-outcomes strong")].map(page.text),
      ["#1040 Deliver once", "#1042 Read state once", "#1047 Continue after the list"]);
    assert.ok(details.querySelector("[data-look]"));
    assert.ok(details.querySelector(".request-task-line"));
    b.querySelector('[data-view="thread"]').click();
    await tick();
    assert.equal(summary(), R14_BLOCKER);
    assert.equal(b.querySelector(".request-bar"), null);
    assert.deepEqual(page.errors, []);
  }
});

test("R-68 lists distinct blockers without PRs and preserves active work and unanswered follow-ups", async () => {
  const page = mount();
  const data = r14();
  const req = data.requests[0];
  req.cards[0].prs.items = [];
  const extra = routed(null, "YN-198", "blocked");
  extra.task.blocker = "Waiting for an export sample.";
  req.cards.push(extra);
  page.window.renderPage(data);
  await tick();
  const b = () => page.block(14);
  assert.deepEqual([...b().querySelectorAll("[data-wait-summary] .request-next-text")].map((el) => page.text(el)),
    [R14_BLOCKER, extra.task.blocker]);
  const mixed = structuredClone(data);
  mixed.requests[0].cards[1].task = { id: "YN-198", status: "doing", archived: false };
  page.window.renderPage(mixed);
  await tick();
  assert.equal(b().querySelector("[data-wait-summary]"), null);
  assert.ok(b().querySelector("[data-look]"));
  const pending = structuredClone(data);
  pending.requests[0].replies = r44("waiting").requests[0].replies;
  page.window.renderPage(pending);
  await tick();
  assert.ok(b().querySelector('[data-look="follow"]'));
  assert.equal(b().querySelector("[data-wait-summary]"), null);
  pending.requests[0].cards.pop();
  page.window.renderPage(pending);
  await tick();
  assert.equal(b().querySelector(".request-bar"), null);
  assert.equal(page.text(b().querySelector(".request-next-text")), R14_BLOCKER, "even without a bar the next step stays visible");
  assert.deepEqual(page.errors, []);
});

// R-68: an author's Plan shows folded the same, dimmed as before when written before what came after (YN-245); a
// request with no bar shows none. A next step the first look already says has no line under the bar: a confirmation
// is its state and its Confirm done, and a joined task's Ask its Needs you line.
test("R-68 folded, a Plan's bar and next step show, dimmed as before; no line repeats the first look", async () => {
  const page = mount();
  page.window.renderPage(yn245());
  await tick();
  for (const n of [41, 42]) {
    const now = page.block(n).querySelector(".request-block-now:not([data-track])");
    assert.ok(now, `R-${n}: its Plan's bar, folded`);
    assert.ok(now.querySelector(".request-progress").hasAttribute("data-dim"), `R-${n}: dimmed as before`);
    assert.equal(page.text(now.querySelector(".request-bar-now-title")), n === 41 ? "Export CSV" : "Import CSV", `R-${n}`);
  }
  // R-7 to R-11 have no bar: nothing is drawn for them.
  page.window.renderPage(fixtures());
  await tick();
  for (const n of [7, 8, 9, 10, 11]) assert.equal(page.block(n).querySelector(".request-block-now"), null, `R-${n}`);

  const plan = (steps) => ({ root: "body", elements: {
    body: { type: "BriefBody", props: { summary: { lead: "lead", progress: "plan", size: "wide" } }, children: ["lead", "plan"] },
    lead: { type: "Markdown", props: { text: "Steps." } }, plan: { type: "Plan", props: { steps } } } });
  // R-43 delivered and ended, its Plan done: the user's to accept, said by its state and Confirm done, not again as Next.
  const done = section("yn-243", "report", "Export delivered", 10, { card: bind("YN-243", "done"),
    body: plan([{ id: "a", text: "Export CSV", state: "done" }, { id: "b", text: "Export JSON", state: "done" }]) });
  const report = { kind: "report", title: "Export delivered", note: null, key: "yn-243", version: 2, sectionId: done.id, state: "live", currentVersion: 2 };
  // R-51 joined R-50's task, whose Ask is open; its own task has a Plan in progress.
  const ask = section("yn-250/pick", "ask", "Pick a format", 20, { card: bind("YN-250"),
    ask: { question: "Which format?", state: "open", reply: { options: [{ id: "a", label: "CSV" }], freeText: true } } });
  const own = section("yn-251", "status", "Import", 5, { status: { asOf: ago(5), validFor: 3600, stale: false }, card: bind("YN-251"),
    body: plan([{ id: "a", text: "Import CSV", state: "doing" }, { id: "b", text: "Import JSON", state: "todo" }]) });
  page.window.renderPage({ requests: [
    request(43, 300, "ended", [routed(done, "YN-243", "done", designer, [report], 10)]),
    request(51, 100, "doing", [routed(own, "YN-251"), routed(null, "YN-250")]),
    request(50, 200, "doing", [routed(null, "YN-250")]),
  ], sections: [done, ask, own] });
  await tick();
  const accept = page.block(43);
  assert.equal(page.text(accept.querySelector(".request-state")), "For you to accept");
  assert.ok(accept.querySelector('.request-block-action[data-action="confirm"]'));
  assert.equal(page.text(accept.querySelector(".request-block-now .request-bar-label")), "Done 2/2");
  assert.equal(accept.querySelector(".request-next"), null, "no Next saying Confirm done again");
  assert.equal(accept.querySelector(".request-bar-now"), null, "R-113 §2.1: all done, no line under the bar, no empty row");
  const joined = page.block(51);
  assert.equal(page.text(joined.querySelector(".request-block-now .request-bar-label")), "Done 0/2");
  assert.match(page.text(lineOf(page, 51, "ask")), /Which format\?/);
  assert.match(page.text(lineOf(page, 51, "ask")), /R-50/);
  assert.equal(joined.querySelector(".request-next"), null, "no Next saying the Needs you line again");
  assert.deepEqual(page.errors, []);
});

test("R-43 with no word of its task yet, the front desk's newest reply is its now line, in both languages", async () => {
  const said = "I'll write the rule into what Agents see when they submit a Job, and check whether main allows a fast-forward.";
  const leadHere = { agentId: "d", name: "Dev Lead", kind: "lead", state: "active" };
  const r42 = request(42, 4, "doing", [routed(null, "YN-230", "doing", leadHere)], { notes: [{ note: said, by: desk, at: ago(3) }] });
  for (const lang of ["en", "zh"]) {
    const page = mount({ lang });
    page.window.renderPage({ requests: [r42], sections: [] });
    assert.deepEqual([...look(page, 42).querySelectorAll(".request-look-line")].map((el) => el.dataset.look), ["fact", "reply"]);
    const reply = lineOf(page, 42, "reply");
    assert.ok(reply, "in the first look");
    assert.equal(page.text(reply.querySelector(".request-look-said")), said);
    assert.equal(page.text(reply.querySelector(".request-look-label")), lang === "en" ? "Project" : "项目", "the project speaks; who, in its tip");
    assert.equal(reply.querySelector("time").getAttribute("datetime"), r42.notes[0].at);
    assert.deepEqual(page.errors, []);
  }
});

test("R-38 §2.2 unfolded, Details list the hand-offs its lead planned after the outcomes, in order, as words", async () => {
  for (const [lang, title] of [["en", "Planned hand-offs after this"], ["zh", "之后的接力（计划）"]]) {
    const page = mount({ lang, opened: ["r31"] });
    const card = section("yn-221", "status", "R-31 runtime", 4, { status: { asOf: ago(4), validFor: 3600, stale: false }, card: bind("YN-221"),
      body: { root: "body", elements: {
        body: { type: "BriefBody", props: { summary: { lead: "lead", progress: "plan", relay: "next", size: "wide" } }, children: ["lead", "plan", "next"] },
        lead: { type: "Markdown", props: { text: "Five of six usable." } },
        plan: { type: "Plan", props: { steps: [{ id: "a", text: "Caching", state: "done" }, { id: "b", text: "Locate Core CPU", state: "blocked" }] } },
        next: { type: "Plan", props: { steps: [{ id: "r", text: "Release", state: "doing" }, { id: "i", text: "You install", state: "todo" },
          { id: "c", text: "YN-221 re-measures", state: "todo" }] } } } } });
    page.window.renderPage({ requests: [request(31, 300, "doing", [routed(card, "YN-221")])], sections: [card] });
    await tick();
    const relay = page.block(31).querySelector(".request-block-details [data-relay]");
    assert.ok(relay, lang);
    assert.equal(page.text(relay.querySelector("h4")), title);
    assert.deepEqual([...relay.querySelectorAll("li")].map((li) => [page.text(li), li.dataset.state]),
      [["Release", "doing"], ["You install", "todo"], ["YN-221 re-measures", "todo"]]);
    assert.equal(page.block(31).dataset.group, "doing", "a planned step of the user's is no to-do");
    assert.deepEqual(page.errors, []);
  }
});

// R-55 (design A §4, §5.7–5.9), in R-60's and R-54's shapes (synthetic): a status older than the user's follow-up comes
// first, said to be older; a Plan's step not begun is planned, not counted done; a status that only promises says
// nothing is delivered yet, until the result comes after it and takes its place; reading sends nothing.
test("R-55: the older status marked before the follow-up, a planned step, not delivered yet until the result takes the status's place", async () => {
  for (const lang of ["en", "zh"]) {
    const t = (en, zh) => (lang === "en" ? en : zh);
    const page = mount({ lang });
    const sent = [];
    page.window.fetch = async (url, init) => { sent.push([init?.method ?? "GET", String(url)]); return { ok: false, status: 500, json: async () => ({}), text: async () => "" }; };
    const plan = { root: "body", elements: {
      body: { type: "BriefBody", props: { summary: { lead: "lead", progress: "plan", size: "wide" } }, children: ["lead", "plan"] },
      lead: { type: "Markdown", props: { text: "Dedupe in one round passed review, waiting to queue." } },
      plan: { type: "Plan", props: { steps: [{ id: "a", text: "First ten", state: "done" }, { id: "b", text: "Dedupe", state: "doing" },
        { id: "c", text: "Windows check", state: "todo" }] } } } };
    const card = section("yn-221", "status", "R-60 runtime", 120, { status: { asOf: ago(120), validFor: 14_400, stale: false }, card: bind("YN-221"), body: plan });
    const r60 = request(60, 2900, "doing", [routed(card, "YN-221")], {
      replies: [{ n: 3, text: "Keep one list by number; build it", textBlocks: null, images: [], files: [], at: ago(90), messageId: "m60-3",
        deliveredTo: [{ agentId: "d", name: "Dev Lead", delivery: "accepted" }] }],
      notes: [{ n: 1, note: "On it.", by: desk, at: ago(2899) }, { n: 2, note: "I'll build it: one list by number.", by: desk, at: ago(80), replyTo: [3] }],
    });
    page.window.renderPage({ requests: [r60], sections: [card] });
    await tick();
    const kinds = () => [...look(page, 60).querySelectorAll(".request-look-line")].map((el) => el.dataset.look);
    assert.deepEqual(kinds(), ["now", "follow", "project"], "work first, then the latest follow-up with its reply");
    assert.equal(page.text(lineOf(page, 60, "now").querySelector(".request-look-before")), t("Written before your follow-up", "写于你追问之前"));
    assert.equal(page.text(lineOf(page, 60, "now").querySelector(".request-look-said")), "Dedupe in one round passed review, waiting to queue.");
    assert.equal(page.text(lineOf(page, 60, "project").querySelector(".request-look-said")), "I'll build it: one list by number.");
    assert.doesNotMatch(page.text(page.block(60)), /\b0 PRs?\b|0 个 PR|No progress summary|还没有进度摘要/, "no count of nothing, no placeholder");
    // Unfolded: its bar says the step not begun is planned, and so does Details.
    page.block(60).querySelector('.request-block-foot > .request-block-more[data-view="cards"]').click();
    await tick();
    assert.equal(page.text(page.block(60).querySelector(".request-bar-label")), t("Done 1/3", "完成 1/3"));
    const bar = page.block(60).querySelector(".request-progress");
    assert.equal(bar.querySelector(".request-bar-cells > .request-bar-seg:last-child").dataset.state, "todo");
    assert.ok(bar.getAttribute("aria-label").endsWith(t("Windows check: planned", "Windows check：计划")));
    const planned = page.block(60).querySelector('.request-details li[data-plan][data-state="todo"]');
    assert.match(page.text(planned), t(/^Windows check — planned/, /^Windows check — 计划/));
    // Its status's page, and folding again: nothing is sent (§5.9).
    lineOf(page, 60, "now").querySelector('[data-step="status"]').click();
    page.block(60).querySelector('.request-block-foot > .request-block-more[data-view="cards"]').click();
    await tick();
    assert.deepEqual(sent.filter(([method]) => method !== "GET"), [], "reading answers nothing");
    // R-54: a status that only promises its report; then the report, after it.
    const promise = section("yn-239", "status", "R-54 researching", 1, { status: { asOf: ago(1), validFor: 10_800, stale: false }, card: bind("YN-239") });
    const r54 = request(54, 3, "doing", [routed(promise, "YN-239")]);
    page.window.renderPage({ requests: [r54], sections: [promise] });
    await tick();
    assert.equal(page.text(lineOf(page, 54, "now").querySelector('.request-look-tag[data-state="undelivered"]')), t("Not delivered yet", "未交付"));
    const report = section("yn-239", "report", "R-54 conclusion", 0, { version: 3, card: bind("YN-239", "review"),
      revisions: [{ version: 2, author: { agentId: "x", name: "YN-91 · Design" }, at: ago(1) }] });
    const item = { kind: "report", title: "R-54 conclusion", note: null, key: "yn-239", version: 3, sectionId: report.id, state: "live", currentVersion: 3 };
    page.window.renderPage({ requests: [request(54, 3, "ended", [routed(report, "YN-239", "review", designer, [item], 0)])], sections: [report] });
    await tick();
    assert.deepEqual([...look(page, 54).querySelectorAll(".request-look-line")].map((el) => el.dataset.look), ["delivery"],
      "the delivery in the status's place");
    assert.equal(page.text(lineOf(page, 54, "delivery").querySelector(".request-look-lead")), "R-54 conclusion.");
    assert.equal(page.block(54).querySelector('[data-state="undelivered"]'), null);
    assert.deepEqual(page.errors, []);
  }
});

// R-45 §3.2–3.4: R-44 as it was, delivered and followed up twice (synthetic data in its shape), in three states: the
// newest follow-up waiting for a reply, answered by a note that names it, and an unmarked note said after both.
function r44(kind) {
  id = 400;
  const exec = { agentId: "x", name: "YN-91 · Design" };
  const lead = { agentId: "d", name: "Dev Lead" };
  const card = section("yn-91", "report", "R-44 · the sidebar's rule", 13, { card: bind("YN-91", "done", null) });
  const reply = (n, minutes, text, to) => ({ n, text, textBlocks: null, images: [], files: [], at: ago(minutes), messageId: `f${n}`,
    deliveredTo: [{ ...to, delivery: "accepted" }] });
  const notes = [{ note: "I'll reproduce it first.", by: desk, at: ago(19) },
    ...(kind === "answered" ? [{ note: "Yes: until you look at the turn, the row says Between turns.", by: desk, at: ago(11), replyTo: [2] }] : []),
    ...(kind === "later" ? [{ note: "Ask on here any time; I missed coming back.", by: desk, at: ago(3) }] : [])];
  return {
    requests: [request(44, 20, "ended", [{ ...routed(card, "YN-91", "done", null, [{ kind: "report", title: "R-44", note: null, key: "yn-91", version: 3,
      sectionId: card.id, state: "live", currentVersion: 3 }], 13), task: { id: "YN-91", status: "done", archived: false, progress: "Read-only check done." } }], {
      replies: [reply(1, 13, "What is the unread rule?", exec), reply(2, 12, "Will this request not answer me?", lead)], notes,
      lines: [{ kind: "done", task: "YN-91", status: "done", at: ago(12.5), cardSectionId: card.id, title: "R-44" }],
    })],
    sections: [card],
  };
}

test("R-45 the first look says the newest follow-up and what came of it; a reply is not the delivery; waiting is not the user's to accept", async () => {
  for (const lang of ["en", "zh"]) {
    const page = mount({ lang });
    const t = (en, zh) => (lang === "en" ? en : zh);
    page.window.renderPage(r44("waiting"));
    await tick();
    const b = page.block(44);
    const follow = lineOf(page, 44, "follow");
    assert.equal(look(page, 44).querySelector(".request-exchange")?.firstElementChild, follow);
    assert.equal(look(page, 44).querySelector(".request-look-line"), follow, "no obsolete progress above the follow-up");
    assert.equal(page.text(follow.querySelector(".request-look-label")), t("Follow-up #2", "追问 #2"));
    assert.equal(page.text(follow.querySelector(".request-look-said")), "Will this request not answer me?");
    assert.deepEqual([...follow.querySelectorAll(".request-look-tag")].map(page.text), [t("Waiting for the project's reply", "等项目回复")]);
    assert.doesNotMatch(page.text(follow), /Dev Lead|YN-91/, "only the project replies (YN-233)");
    assert.equal(page.text(b.querySelector(".request-state")), t("Waiting for a reply", "等回复"));
    assert.equal(b.dataset.group, "doing");
    assert.equal(b.querySelector('[data-action="confirm"]'), null, "nothing to confirm while it waits (R-61)");
    assert.equal(page.text(b.querySelector('.request-block-foot [data-action="follow"]')), t("↩ Follow up", "↩ 追问"));
    assert.equal(b.querySelector(".request-block-settle"), null, "nothing says it waits for the user to confirm");
    assert.equal(page.text(b.querySelector('.request-block-foot [data-view="thread"]')), t("Conversation 5", "对话 5"));
    // Unfolded, its line stays where it was; nothing says it a second time.
    b.querySelector('.request-block-foot [data-view="cards"]').click();
    await tick();
    assert.ok(lineOf(page, 44, "follow"));
    assert.equal(page.block(44).querySelectorAll('.request-look-line[data-look="follow"]').length, 1);
    assert.equal(page.block(44).querySelector(".request-follow"), null, "no second follow-up zone");
    assert.deepEqual(page.errors, []);
  }
  // Replied while the work goes on: replied and not delivered are two tags (the user's R-50).
  const data = r44("answered");
  data.requests[0] = { ...data.requests[0], state: "doing", cards: [{ ...data.requests[0].cards[0], task: { ...data.requests[0].cards[0].task, status: "doing" } }] };
  const page = mount();
  page.window.renderPage(data);
  await tick();
  const answered = lineOf(page, 44, "follow");
  assert.equal(page.text(answered.querySelector(".request-look-label")), "Follow-up #2");
  assert.equal(page.text(answered.querySelector(".request-look-said")), "Will this request not answer me?");
  assert.deepEqual([...answered.querySelectorAll(".request-look-tag")].map(page.text), ["Replied"]);
  // R-87 §3.2 rule 2: the reply right under it, in its words, never folded; not delivered yet is said by it.
  const reply = lineOf(page, 44, "project");
  assert.equal(answered.nextElementSibling, reply);
  assert.equal(reply.querySelector("details, summary"), null, "never folded");
  assert.equal(page.text(reply.querySelector(".request-look-label")), "Project reply", "only the project speaks; who, in its tip");
  assert.equal(page.text(reply.querySelector(".request-look-said")), "Yes: until you look at the turn, the row says Between turns.");
  assert.deepEqual([...reply.querySelectorAll(".request-look-tag")].map(page.text), ["Not delivered yet"]);
  assert.deepEqual(page.errors, []);
});

test("R-87 answered: the reply under its follow-up, then the delivery and Confirm done; an unmarked note replies to none", async () => {
  const page = mount();
  page.window.renderPage(r44("answered"));
  await tick();
  let follow = lineOf(page, 44, "follow");
  const reply = lineOf(page, 44, "project");
  const delivery = lineOf(page, 44, "delivery");
  assert.equal(look(page, 44).querySelector(".request-exchange")?.firstElementChild, follow);
  assert.equal(look(page, 44).querySelector(".request-look-line"), follow, "no obsolete progress above the follow-up");
  assert.equal(follow.nextElementSibling, reply);
  assert.equal(reply.nextElementSibling, delivery, "no older now line between: the delivery took its place");
  assert.ok(delivery.nextElementSibling.querySelector('[data-action="confirm"]'), "Confirm done after the delivery");
  assert.deepEqual([...follow.querySelectorAll(".request-look-tag")].map(page.text), ["Replied"]);
  assert.deepEqual([...reply.querySelectorAll(".request-look-tag")].map(page.text), [], "ended: delivery needs no further tag");
  // Delivered before the follow-up (13 min ago, the follow-up 12): said so, by its title only.
  assert.equal(page.text(delivery.querySelector(".request-look-label")), "Delivered before");
  assert.deepEqual([...delivery.querySelectorAll(".request-look-tag")].map(page.text), ["Delivered before your follow-up"]);
  assert.equal(delivery.querySelector(".request-look-lead"), null);
  assert.equal(page.text(page.block(44).querySelector(".request-state")), "For you to accept");
  assert.ok(page.block(44).querySelector('.request-block-action[data-action="confirm"]').classList.contains("is-primary"));
  // A note naming no follow-up: no reply; the follow-up still waits for the project's (R-87 §3.2 rule 1).
  page.window.renderPage(r44("later"));
  await tick();
  follow = lineOf(page, 44, "follow");
  assert.deepEqual([...follow.querySelectorAll(".request-look-tag")].map(page.text), ["Waiting for the project's reply"]);
  assert.equal(lineOf(page, 44, "project"), null);
  assert.doesNotMatch(page.text(look(page, 44)), /Ask on here any time/, "its words are in the conversation, not as a reply");
  assert.equal(page.text(page.block(44).querySelector(".request-state")), "Waiting for a reply");
  const zh = mount({ lang: "zh" });
  zh.window.renderPage(r44("later"));
  await tick();
  assert.deepEqual([...lineOf(zh, 44, "follow").querySelectorAll(".request-look-tag")].map(zh.text), ["等项目回复"]);
  assert.equal(lineOf(zh, 44, "project"), null);
  assert.deepEqual([...page.errors, ...zh.errors], []);
});

// R-61: R-54 as the screenshot showed it: followed up after its delivery and replied ("I'll redo it"), nothing delivered
// since. Core says so (`reopenedBy`); the block waits for a new delivery, with no Confirm done, until Core says one came.
test("R-61 replied with nothing delivered since: waiting for a new delivery, no Confirm done; delivered again, the user's to accept", async () => {
  for (const lang of ["en", "zh"]) {
    const t = (en, zh) => (lang === "en" ? en : zh);
    const data = r44("answered");
    data.requests[0] = { ...data.requests[0], deliveredAt: ago(12.5), reopenedBy: 2 };
    const page = mount({ lang });
    page.window.renderPage(data);
    await tick();
    const b = page.block(44);
    assert.equal(page.text(b.querySelector(".request-state")), t("Waiting for a new delivery", "等新交付"));
    assert.equal(b.dataset.group, "doing");
    assert.equal(b.querySelector('[data-action="confirm"]'), null);
    assert.equal(b.querySelector(".request-block-settle"), null);
    assert.equal(page.text(b.querySelector('.request-block-foot [data-action="follow"]')), t("↩ Follow up", "↩ 追问"));
    assert.deepEqual([...lineOf(page, 44, "follow").querySelectorAll(".request-look-tag")].map(page.text), [t("Replied", "已回复")]);
    assert.deepEqual([...lineOf(page, 44, "project").querySelectorAll(".request-look-tag")].map(page.text),
      [t("Nothing new delivered yet", "还没有新交付")]);
    // Something new delivered: Core says no follow-up came after it.
    page.window.renderPage({ ...data, requests: [{ ...data.requests[0], deliveredAt: ago(1), reopenedBy: null }] });
    await tick();
    assert.equal(page.text(page.block(44).querySelector(".request-state")), t("For you to accept", "等你验收"));
    assert.ok(page.block(44).querySelector('.request-block-action[data-action="confirm"]').classList.contains("is-primary"));
    assert.deepEqual([...lineOf(page, 44, "project").querySelectorAll(".request-look-tag")].map(page.text), []);
    assert.deepEqual(page.errors, []);
  }
});

// R-87 §4 (rewriting R-68's "puts the question before delivery"): the reply stays under its follow-up whatever comes
// after it, never folded or moved into the conversation by a delivery; the delivery is said as before the follow-up or
// as this round's, each thing it delivered before or new, and Confirm done comes after it.
test("R-87 the reply stays under its follow-up whatever comes after; the delivery before or this round, Confirm done after it", async () => {
  for (const lang of ["en", "zh"]) {
    const t = (en, zh) => (lang === "en" ? en : zh);
    const page = mount({ lang });
    const data = r44("answered");
    const r = data.requests[0];
    const card = r.cards[0];
    const note = r.notes.at(-1);
    const render = async () => {
      page.window.renderPage({ ...data, requests: [{ ...r, cards: [{ ...card }] }] });
      await tick();
    };
    const question = () => lineOf(page, 44, "follow");
    const reply = () => lineOf(page, 44, "project");
    const delivery = () => lineOf(page, 44, "delivery");
    const thread = () => page.block(44).querySelector('[data-view="thread"]');
    r.reopenedBy = 2;
    await render();
    assert.equal(page.text(delivery().querySelector(".request-look-label")), t("Delivered before", "上次交付"));
    assert.deepEqual([question().nextElementSibling, reply().nextElementSibling], [reply(), delivery()]);
    assert.equal(page.text(reply().querySelector(".request-look-said")), note.note);
    // Something new delivered after it: this round's; the reply stays where it was, and so does the report it named again.
    r.deliveredAt = ago(6);
    r.reopenedBy = null;
    card.deliverables = { ...card.deliverables, reportedAt: r.deliveredAt, reportedBy: { agentId: "d", name: "Dev Lead" },
      items: card.deliverables.items.map((item) => ({ ...item, since: ago(13) })) };
    await render();
    assert.deepEqual([question().nextElementSibling, reply().nextElementSibling], [reply(), delivery()], "nothing moves it");
    assert.equal(page.text(delivery().querySelector(".request-look-label")), t("Delivered", "交付"));
    assert.equal(page.text(delivery().querySelector(".request-look-by")), t("Dev Lead · 6 min ago", "Dev Lead · 6 分钟前"));
    assert.deepEqual([...delivery().querySelectorAll(".request-look-tag")].map(page.text), [t("Delivered before your follow-up", "追问前已交")]);
    assert.ok(delivery().nextElementSibling.querySelector('[data-action="confirm"]'), "Confirm done after the delivery");
    assert.equal(page.text(reply().querySelector(".request-look-said")), note.note);
    // First delivered now: new.
    card.deliverables = { ...card.deliverables, items: card.deliverables.items.map((item) => ({ ...item, since: ago(6) })) };
    await render();
    assert.deepEqual([...delivery().querySelectorAll(".request-look-tag")].map(page.text), [t("New", "新")]);
    thread().click();
    await tick();
    assert.ok(page.text(page.block(44).querySelector(".request-block-body")).includes(note.note), "the reply is in the conversation too");
    // A newer note naming #2 is the reply now.
    r.notes = [...r.notes.slice(0, -1), { ...note, at: ago(1), note: "One limitation remains on mobile." }];
    await render();
    assert.equal(page.text(reply().querySelector(".request-look-said")), "One limitation remains on mobile.");
    assert.deepEqual(page.errors, []);
  }
});

test("R-45 Conversation opens it at the follow-up, it and what came of it marked; each line says what it is", async () => {
  const page = mount();
  page.window.renderPage(r44("later"));
  await tick();
  assert.equal(lineOf(page, 44, "follow").querySelector("button"), null, "its line has no way of its own: Conversation is the one (R-55 §4 rule 3)");
  const step = page.block(44).querySelector('.request-block-foot > .request-block-more[data-view="thread"]');
  step.click();
  await tick();
  const b = page.block(44);
  assert.equal(b.querySelector(".request-block-body").dataset.view, "thread");
  assert.equal(page.document.activeElement, b.querySelector('.request-thread > li[data-reply="2"]'));
  assert.deepEqual([...b.querySelectorAll(".request-thread > li[data-focus]")].map((li) => li.dataset.threadItem), ["reply:2"],
    "R-87: a note naming no follow-up replies to none, so nothing is marked with it");
  const tags = (key) => [...b.querySelectorAll(`.request-thread > li[data-thread-item="${key}"] .request-thread-tag`)].map(page.text);
  assert.deepEqual(tags("note:2"), ["Doesn't say which it replies to"]);
  assert.deepEqual(tags("line:0"), ["Core's record · not a reply"]);
  assert.equal(page.text(b.querySelector('.request-thread > li[data-note="2"] > b')), "Project", "only the project speaks; who, in its tip");
  page.window.renderPage(r44("answered"));
  await tick();
  assert.deepEqual(tags("reply:2"), ["Delivered", "Replied ↓"]);
  assert.deepEqual(tags("note:2"), ["Replies to #2"]);
  assert.deepEqual(page.errors, []);
});

test("R-45 a follow-up not confirmed delivered: said so in its line with Send again, which sends that one again; none read only", async () => {
  const data = r44("waiting");
  data.requests[0].replies[1].deliveredTo[0].delivery = "sending";
  const page = mount();
  page.window.renderPage(data);
  await tick();
  const follow = lineOf(page, 44, "follow");
  assert.deepEqual([...follow.querySelectorAll(".request-look-tag")].map(page.text), ["Not confirmed delivered"]);
  assert.equal(page.text(page.block(44).querySelector(".request-state")), "Waiting for a reply");
  follow.querySelector(".request-look-meta button").click();
  assert.deepEqual(page.calls().at(-1), { resend: 44, reply: 2 });
  page.window.renderPage({ ...data, readOnly: true });
  await tick();
  assert.equal(lineOf(page, 44, "follow").querySelector(".request-look-meta button"), null);
  assert.deepEqual(page.errors, []);
});

// YN-237 ④: a lead's proposal is asked in the request it was made under, bound to no task: Needs you there, with what
// "new" would open shown above the Ask; once opened, both requests say so, each one step from the other.
test("a proposal is asked under its request with what new opens; once opened, both requests link to each other", async () => {
  const page = mount({ opened: ["r31"] });
  const card = section("yn-221", "status", "R-31 runtime", 4, { status: { asOf: ago(4), validFor: 3600, stale: false }, card: bind("YN-221") });
  const proposal = section("r31/split", "ask", "Split it off?", 2, {
    ask: { question: "Make it a request of its own?", state: "open", proposal: { request: 31, title: "Read a stage Job once", text: "Read it once a pass." },
      reply: { options: [{ id: "new", label: "New request, linked" }, { id: "merge", label: "Fold into R-31" }, { id: "later", label: "Note it" }], freeText: true } },
  });
  const r31 = request(31, 300, "doing", [routed(card, "YN-221")]);
  page.window.renderPage({ requests: [r31], sections: [card, proposal] });
  await tick();
  const b = page.block(31);
  assert.equal(b.dataset.group, "needs", "the user's to decide");
  assert.equal(page.text(b.querySelector(".request-state")), "Your decision");
  assert.equal(page.document.querySelector(".project-ask"), null, "not the Project's own Ask");
  const shown = b.querySelector('.request-proposal[data-proposal="r31/split"]');
  assert.equal(page.text(shown.querySelector(".request-proposal-preview")), "On “new”, Core opens this request:Read a stage Job onceRead it once a pass.");
  assert.ok(shown.querySelector('[data-section-key="r31/split"]'), "its Ask, answerable there");
  assert.deepEqual([...shown.querySelectorAll(".home-ask-pick input")].map((input) => [input.value, page.text(input.closest("label"))]),
    [["new", "New request, linked"], ["merge", "Fold into R-31"], ["later", "Note it"]]);
  // Answered "new": R-51 opened from it; each request one step from the other.
  const replied = { ...proposal, version: 3, ask: { ...proposal.ask, state: "replied", repliedAt: ago(0), replyText: "New request, linked" } };
  const link = (n) => ({ n, key: "r31/split", sectionId: proposal.id, version: 2, at: ago(0) });
  const r51 = request(51, 0, "waiting", [], { title: "Read a stage Job once", text: "Read it once a pass.", from: link(31) });
  page.window.renderPage({ requests: [r51, { ...r31, proposals: [link(51)] }], sections: [card, replied] });
  await tick();
  const opened = page.block(31).querySelector(".request-proposal-opened button");
  assert.equal(page.text(opened), "R-51, opened from a proposal here");
  opened.click();
  assert.deepEqual(page.calls().at(-1), { show: 51 });
  assert.equal(page.text(lineOf(page, 51, "related")), "RelatedOpened from a proposal in R-31");
  lineOf(page, 51, "related").querySelector("button").click();
  assert.deepEqual(page.calls().at(-1), { show: 31 });
  // Its words are the lead's proposal, which the user made a request: never said to be the user's.
  page.block(51).querySelector('.request-block-foot > .request-block-more[data-view="thread"]').click();
  await tick();
  assert.equal(page.text(page.block(51).querySelector('.request-thread > li[data-thread-item="mine"] > b')), "The proposal from R-31, which you made a request");
  const zh = mount({ lang: "zh" });
  zh.window.renderPage({ requests: [r51], sections: [] });
  assert.equal(zh.text(lineOf(zh, 51, "related")), "相关从 R-31 的提议拆出");
  assert.deepEqual([...page.errors, ...zh.errors], []);
});

// YN-248 ③: a follow-up the user asked for as a request of its own, opened as R-52 in their words: the first request's
// Related line and its follow-up's line in the conversation name R-52; R-52's Related line names the follow-up it came
// from; each one step from the other, in English and Chinese.
test("a follow-up opened as its own request: both requests link to each other, and its line says what it became", async () => {
  const data = r44("answered");
  const r44shown = data.requests[0];
  const split = { n: 52, followUp: 2, at: ago(11) };
  const first = { ...r44shown, replies: r44shown.replies.map((reply) => (reply.n === 2 ? { ...reply, splitTo: split } : reply)) };
  const r52 = request(52, 11, "waiting", [], { text: "Will this request not answer me?", splitFrom: { n: 44, followUp: 2, at: ago(11) } });
  for (const lang of ["en", "zh"]) {
    const page = mount({ lang });
    const t = (en, zh) => (lang === "en" ? en : zh);
    page.window.renderPage({ ...data, requests: [r52, first] });
    await tick();
    assert.equal(page.text(lineOf(page, 52, "related")), t("RelatedOpened from follow-up #2 of R-44", "相关从 R-44 的追问 #2 另开"));
    lineOf(page, 52, "related").querySelector('button[data-split="from"]').click();
    assert.deepEqual(page.calls().at(-1), { show: 44 });
    assert.equal(page.text(lineOf(page, 44, "related")), t("RelatedFollow-up #2, opened as R-52", "相关追问 #2 另开为 R-52"));
    lineOf(page, 44, "related").querySelector('button[data-split="to"]').click();
    assert.deepEqual(page.calls().at(-1), { show: 52 });
    page.block(44).querySelector('.request-block-foot > .request-block-more[data-view="thread"]').click();
    await tick();
    const tags = (key) => [...page.block(44).querySelectorAll(`.request-thread > li[data-thread-item="${key}"] .request-thread-tag`)].map(page.text);
    assert.deepEqual(tags("reply:2"), [t("Delivered", "已送达"), t("Replied ↓", "已回复 ↓"), t("Opened as R-52", "已另开为 R-52")]);
    assert.deepEqual(tags("reply:1").includes(t("Opened as R-52", "已另开为 R-52")), false, "only the follow-up opened");
    assert.deepEqual(page.errors, []);
  }
});

// YN-269 (R-82 §2.6): a follow-up written while reading a report says which version among its tags in Conversation;
// pressed, that very version opens, by its identity on Home, though the report is at a newer version now. A Core from
// before kept none: nothing is said.
test("R-82 a follow-up written beside a report names its version in Conversation, and that version opens", async () => {
  const data = r44("waiting");
  const r = data.requests[0];
  const about = { sectionId: 13, key: "yn-91", version: 2, title: "R-44 · the sidebar's rule" };
  const withAbout = { ...r, replies: r.replies.map((reply) => (reply.n === 2 ? { ...reply, about } : { ...reply, about: null })) };
  for (const lang of ["en", "zh"]) {
    const page = mount({ lang });
    const t = (en, zh) => (lang === "en" ? en : zh);
    page.window.reportLinks = true;
    page.window.renderPage({ ...data, requests: [withAbout] });
    await tick();
    page.block(44).querySelector('.request-block-foot > .request-block-more[data-view="thread"]').click();
    await tick();
    const link = page.block(44).querySelector('.request-thread > li[data-reply="2"] button.request-thread-about');
    assert.equal(page.text(link), t("Written while reading “R-44 · the sidebar's rule” v2", "读「R-44 · the sidebar's rule」第 2 版时写"));
    assert.equal(page.block(44).querySelector('.request-thread > li[data-reply="1"] .request-thread-about'), null, "none where it named none");
    link.click();
    assert.deepEqual(page.calls().at(-1), { opened: { workspaceId: "ws", projectId: "p1", key: "yn-91", version: 2, sectionId: 13 } },
      "version 2, though the report is at 3");
    assert.deepEqual(page.errors, []);
  }
});

// Review 4d93b1ad: a lead's proposal bound to no task, answered before this visit, is an Answered line under its
// request's Details, once, the request it opened named beside it; open under a request the user confirmed done, it
// lists that request in Needs you, which still says it is done.
test("a proposal bound to no task: answered, an Answered line under Details once; open under a done request, in Needs you, still done", async () => {
  const page = mount({ opened: ["r9"] });
  const { requests, sections } = fixtures();
  const reply = { options: [{ id: "new", label: "New request, linked" }, { id: "merge", label: "Fold in" }, { id: "later", label: "Note it" }], freeText: true };
  const answered = section("r9/split", "ask", "Split it off?", 30, { ask: { question: "Make JSON a request of its own?", state: "replied",
    repliedAt: ago(29), replyText: "New request, linked", reply, proposal: { request: 9, title: "Export JSON", text: "JSON too." } } });
  const open = section("r11/more", "ask", "One more?", 5, { ask: { question: "Another request for the rest?", state: "open", reply,
    proposal: { request: 11, title: "The rest", text: "The rest of it." } } });
  const link = { n: 51, key: "r9/split", sectionId: answered.id, version: 2, at: ago(29) };
  const r51 = request(51, 29, "waiting", [], { title: "Export JSON", from: link });
  page.window.renderPage({ requests: [r51, ...requests.map((r) => (r.n === 9 ? { ...r, proposals: [link] } : r))], sections: [...sections, answered, open] });
  await tick();
  const nine = page.block(9);
  const details = nine.querySelector(".request-block-details");
  assert.equal(page.document.querySelectorAll('[data-answered="r9/split"]').length, 1, "one Answered line");
  assert.ok(details.contains(page.document.querySelector('[data-answered="r9/split"]')), "under R-9's Details");
  assert.equal(page.document.querySelectorAll('[data-section-key="r9/split"]').length, 0, "drawn nowhere else");
  assert.match(page.text(lineOf(page, 9, "related")), /^RelatedR-51, opened from a proposal here$/, "the request it opened, in its first look, once");
  assert.doesNotMatch(page.text(details), /R-51/);
  const eleven = page.block(11);
  assert.equal(eleven.dataset.group, "needs", "the user's to decide");
  assert.match(page.text(lineOf(page, 11, "ask")), /Another request for the rest\?/);
  assert.match(page.text(eleven.querySelector(".request-block-fact-meta")), /^Confirmed by you · /, "still done");
  assert.equal(page.document.querySelector(".project-ask"), null, "neither is the Project's");
  assert.deepEqual(page.errors, []);
});

// R-87 §3.1 (YN-273 A): the images and files the user attached, under their own message in the request's conversation:
// the request's under its words, a follow-up's under that follow-up, whole, numbered in the order kept; one that cannot be
// read keeps its place and number. Synthetic image IDs; the page reads them from the Project's images.
function r87({ older = false } = {}) {
  id = 870;
  const card = section("yn-273", "status", "R-87 · images in the conversation", 5, { status: { asOf: ago(5), validFor: 3600, stale: false },
    card: bind("YN-273") });
  const follow = (n, minutes, text, images = []) => ({ n, text, textBlocks: null, images, files: [], at: ago(minutes), messageId: `f87-${n}`,
    deliveredTo: [{ agentId: "d", name: "Dev Lead", delivery: "accepted" }] });
  const r = request(87, 60, "doing", [routed(card, "YN-273")], {
    text: "See images 1 and 2: the project's answer is needed too. See image 3.",
    images: ["aaa1.png", "bbb2.png", "ccc3.png"],
    files: [{ id: "f-1", name: "notes.txt", bytes: 120 }],
    replies: [follow(1, 50, "Show my images in the conversation too."), follow(2, 10, "And this one, from the phone.", ["ddd4.png"])],
  });
  if (older) {
    delete r.images;
    delete r.files;
    r.replies = r.replies.map(({ images, files, ...rest }) => rest);
  }
  return { requests: [r], sections: [card] };
}

test("R-87 the request's images under its words, a follow-up's under it, whole and numbered; one unreadable keeps its place", async () => {
  for (const lang of ["en", "zh"]) {
    const t = (en, zh) => (lang === "en" ? en : zh);
    const page = mount({ lang });
    page.window.renderPage(r87());
    await tick();
    // Folded: the newest follow-up says it took an image, one step to it in the conversation.
    const figures = lineOf(page, 87, "follow").querySelector(".request-look-figures");
    assert.equal(page.text(figures), t("1 image ↓", "附图 1 ↓"));
    figures.click();
    await tick();
    const b = page.block(87);
    assert.equal(b.querySelector(".request-block-body").dataset.view, "thread");
    assert.equal(page.document.activeElement, b.querySelector('.request-thread > li[data-reply="2"]'), "it lands on that follow-up");
    const shots = (selector) => [...b.querySelectorAll(`${selector} .input-images[data-layout="whole"] > .input-image`)];
    const mine = shots('.request-thread > li[data-thread-item="mine"]');
    assert.deepEqual(mine.map((el) => el.dataset.figure), ["1", "2", "3"]);
    assert.deepEqual(mine.map((el) => el.querySelector("img").getAttribute("src")),
      ["aaa1.png", "bbb2.png", "ccc3.png"].map((image) => `/api/projects/p1/images/${image}?thumb=true`), "the thumbnails, in the order kept");
    assert.deepEqual(mine.map((el) => page.text(el.querySelector(".input-image-n"))), ["1", "2", "3"]);
    assert.deepEqual(mine.map((el) => el.querySelector("button").getAttribute("aria-label")),
      [1, 2, 3].map((n) => t(`Open image ${n}`, `打开图 ${n}`)));
    assert.ok(mine.every((el) => el.querySelector("img").getAttribute("decoding") === "async"));
    assert.equal(page.text(b.querySelector('.request-thread > li[data-thread-item="mine"] .input-file-name')), "notes.txt");
    assert.equal(shots('.request-thread > li[data-reply="1"]').length, 0, "follow-up #1 took none");
    const second = shots('.request-thread > li[data-reply="2"]');
    assert.deepEqual(second.map((el) => el.querySelector("img").getAttribute("src")), ["/api/projects/p1/images/ddd4.png?thumb=true"]);
    assert.equal(second[0].querySelector(".input-image-n"), null, "one image is not numbered");
    // Image 2's thumbnail cannot be read: its place and number stay, it says so, the others are as they were.
    mine[1].querySelector("img").dispatchEvent(new page.window.Event("error"));
    await tick();
    const after = shots('.request-thread > li[data-thread-item="mine"]');
    assert.deepEqual(after.map((el) => el.dataset.figure), ["1", "2", "3"]);
    assert.equal(page.text(after[1].querySelector(".input-image-missing")), t("Image 2 unavailable", "图 2 取不到"));
    assert.ok(after[1].hasAttribute("data-missing"));
    assert.ok(after[0].querySelector("img") && after[2].querySelector("img"));
    // It opens the viewer on the original, named by its number; closing it puts the focus back on the thumbnail.
    const open = after[0].querySelector("button");
    open.focus();
    open.click();
    await tick();
    const dialog = () => page.document.querySelector('[role="dialog"]');
    assert.ok(dialog(), "the viewer opens");
    assert.match(page.text(dialog()), lang === "en" ? /Image 1/ : /图 1/);
    assert.ok([...dialog().querySelectorAll("img")].some((img) => img.getAttribute("src") === "/api/projects/p1/images/aaa1.png"), "the original");
    // The page drawn again while it is open (the same images as new objects, as each read of the requests gives them): still image 1.
    page.window.renderPage(r87());
    await tick();
    assert.equal(page.text(dialog().querySelector("h2")), t("Image 1", "图 1"), "named by the number it was opened at");
    dialog().dispatchEvent(new page.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await tick(50);
    assert.equal(dialog(), null);
    assert.equal(page.document.activeElement, open, "focus back on image 1");
    assert.deepEqual(page.errors, []);
  }
});

test("R-87 a request from an older Core, without images or files, draws its conversation as before", async () => {
  const page = mount();
  page.window.renderPage(r87({ older: true }));
  await tick();
  assert.equal(lineOf(page, 87, "follow").querySelector(".request-look-figures"), null);
  page.block(87).querySelector('.request-block-foot > .request-block-more[data-view="thread"]').click();
  await tick();
  const thread = page.block(87).querySelector(".request-thread");
  assert.ok(thread);
  assert.equal(thread.querySelector(".input-images, .input-files, .request-thread-attached"), null);
  assert.deepEqual(page.errors, []);
});

// R-87 §3.2, §3.5 ③ and ⑤ (synthetic data in R-79's shape): the delivery says who delivered it and this round's short
// answer; a short answer naming no follow-up is no reply, so the follow-up still waits; the same author checking and
// then finding something are two lines, both said; only the same words are said once.
function r79(scenario) {
  id = 790;
  const report = section("yn-266", "report", "Core restarts and running turns", 14, { version: 8, card: bind("YN-266", "done", null),
    author: { agentId: "x", name: "YN-91 · Design" }, authorKnown: true });
  const v8 = { kind: "report", title: "Core restarts and running turns", note: null, key: "yn-266", version: 8, sectionId: report.id, state: "live",
    currentVersion: 8, since: ago(14) };
  const text = scenario === 5 ? "Not yet: the takeover failed while waiting for approval." : "Start with the local Claude host, dsh checking the interface.";
  const answer = { kind: "answer", title: scenario === 5 ? "Not yet" : "Go ahead", note: null, text, since: ago(2) };
  const reply = scenario === 5 ? "Checking both runners against version 8 first." : scenario === "same" ? ` ${text} ` : "Yes. Design the local host first.";
  const lead = { agentId: "d", name: "Dev Lead" };
  const card = { ...routed(report, "YN-266", "done", null), result: { id: "r2", status: "done", reportedAt: ago(2), reportedBy: lead },
    deliverables: { resultId: "r2", reportedAt: ago(2), reportedBy: lead, items: [answer, v8] },
    task: { id: "YN-266", status: "done", archived: false, progress: "Re-checking version 8.", progressAt: ago(2.4), progressBy: { ...lead, kind: "lead" } } };
  const r = request(79, 600, "ended", [card], {
    replies: [{ n: 6, text: "Can we start the detailed design now?", textBlocks: null, images: [], files: [], at: ago(9), messageId: "m79-6",
      deliveredTo: [{ agentId: "d", name: "Dev Lead", delivery: "accepted" }] }],
    notes: [{ note: "On it.", by: desk, at: ago(599) }, ...(scenario === 3 ? [] : [{ note: reply, by: desk, at: ago(8.9), replyTo: [6] }])],
    deliveredAt: ago(2), reopenedBy: null,
  });
  return { requests: [r], sections: [report] };
}

test("R-87 ③ and ⑤: the delivery by who and when with this round's answer; no reply until one names the follow-up", async () => {
  for (const lang of ["en", "zh"]) {
    const t = (en, zh) => (lang === "en" ? en : zh);
    const page = mount({ lang });
    const kinds = () => [...look(page, 79).querySelectorAll(".request-look-line")].map((el) => el.dataset.look);
    // ③ The result first.
    page.window.renderPage(r79(3));
    await tick();
    assert.deepEqual(kinds(), ["follow", "delivery"], "no project line; its now gave way to the delivery");
    assert.deepEqual([...lineOf(page, 79, "follow").querySelectorAll(".request-look-tag")].map(page.text), [t("Waiting for the project's reply", "等项目回复")]);
    const delivery = lineOf(page, 79, "delivery");
    assert.equal(page.text(delivery.querySelector(".request-look-label")), t("Delivered", "交付"));
    assert.equal(page.text(delivery.querySelector(".request-look-by")), t("Dev Lead · 2 min ago", "Dev Lead · 2 分钟前"));
    const rows = [...delivery.querySelectorAll(".request-look-item")];
    assert.deepEqual(rows.map((row) => row.dataset.item), ["answer", "report"], "its answer first, then the report");
    assert.equal(page.text(rows[0].querySelector(".request-look-said")), "Go ahead Start with the local Claude host, dsh checking the interface.");
    assert.equal(rows[0].querySelector(".request-look-said").dataset.lines, "2");
    assert.equal(page.text(rows[1].querySelector(".request-look-said")), t("Core restarts and running turns · version 8", "Core restarts and running turns · 第 8 版"));
    assert.equal(page.text(rows[1].querySelector(".request-look-tag")), t("Delivered before your follow-up", "追问前已交"));
    assert.equal(rows[1].querySelector(".request-look-lead"), null, "a report delivered before: its lead was said then");
    assert.equal(page.text(page.block(79).querySelector(".request-state")), t("For you to accept", "等你验收"));
    assert.ok(delivery.nextElementSibling.querySelector('[data-action="confirm"]'));
    // ⑤ The same author: checking, then a finding. Both stand.
    page.window.renderPage(r79(5));
    await tick();
    assert.deepEqual(kinds(), ["follow", "project", "delivery"]);
    assert.equal(page.text(lineOf(page, 79, "project").querySelector(".request-look-said")), "Checking both runners against version 8 first.");
    assert.equal(page.text(lineOf(page, 79, "delivery").querySelector('[data-item="answer"] .request-look-said')),
      "Not yet Not yet: the takeover failed while waiting for approval.");
    assert.equal(lineOf(page, 79, "delivery").querySelector('[data-state="same"]'), null);
    // The same words, spaces aside: said once, by the reply.
    page.window.renderPage(r79("same"));
    await tick();
    const same = lineOf(page, 79, "delivery").querySelector('[data-item="answer"]');
    assert.ok(same.hasAttribute("data-same"));
    assert.equal(page.text(same.querySelector('[data-state="same"]')), t("Same as the project's reply", "短答同项目回复"));
    assert.doesNotMatch(page.text(same), /Start with the local Claude host/);
    assert.deepEqual(page.errors, []);
  }
});

// R-87 §3.3 in R-85's shape (synthetic): opened, the conversation reads what its task said and delivered on the way,
// each by who the record names, the one Now shows marked; more than three progress writes in a row fold the older; an
// older Core without the read shows the rest as before.
/** `old`: an older Core, which names no writer of its tasks' progress. */
function r85({ old = false } = {}) {
  const progressBy = old ? {} : { progressBy: { agentId: "x", name: "YN-271 · Quick fix", kind: "executor" } };
  id = 850;
  const card = section("yn-271", "status", "Two rows apart", 2, { status: { asOf: ago(2), validFor: 3600, stale: false }, card: bind("YN-271"),
    author: { agentId: "x", name: "YN-271 · Quick fix" }, authorKnown: true });
  const r = request(85, 30, "doing", [{ ...routed(card, "YN-271"),
    task: { id: "YN-271", status: "doing", archived: false, progress: "PR #1195 open, waiting for CI.", progressAt: ago(1), ...progressBy } }], {
    images: ["r85a.png", "r85b.png"], notes: [{ note: "The two get folded together; I'll split them by author.", by: desk, at: ago(25) }],
    lines: [{ kind: "done", task: "YN-271", status: "done", at: ago(20), cardSectionId: card.id, title: "Two rows apart" }],
  });
  return { data: { requests: [r], sections: [card] }, card };
}
const exec271 = { agentId: "x", name: "YN-271 · Quick fix", kind: "executor" };
/** Core's updates for R-85; the last progress is the one its card reads, written at `progressAt`, the same record. */
const updates85 = (card, progressAt) => ({ items: [
  { kind: "progress", task: "YN-271", seq: 1, at: ago(24), by: exec271, text: "Step one.", status: null },
  { kind: "progress", task: "YN-271", seq: 2, at: ago(23), by: exec271, text: "Step two.", status: null },
  { kind: "progress", task: "YN-271", seq: 3, at: ago(22), by: null, text: "Step three.", status: null },
  { kind: "progress", task: "YN-271", seq: 4, at: ago(21.5), by: exec271, text: "Step three. ", status: null },
  { kind: "progress", task: "YN-271", seq: 5, at: ago(21), by: exec271, text: "Removed the fold; each letter is its own row.", status: null },
  { kind: "result", task: "YN-271", seq: 6, at: ago(20), by: exec271, resultId: "r6", status: "done",
    deliverables: [{ kind: "pr", title: "Split letters", note: null, url: "https://example.test/pull/1195", repository: "o/r", number: 1195 }] },
  { kind: "state", task: "YN-271", seq: 6, at: ago(20), by: exec271, from: "doing", to: "done" },
  { kind: "state", task: "YN-271", seq: 7, at: ago(10), by: { agentId: "d", name: "Dev Lead", kind: "lead" }, from: "done", to: "doing" },
  { kind: "progress", task: "YN-271", seq: 7, at: ago(10), by: { agentId: "d", name: "Dev Lead", kind: "lead" }, text: "Reopened for the phone layout.", status: "doing" },
  { kind: "status", task: "YN-271", at: ago(2), by: exec271, sectionId: card.id, key: "yn-271", version: 2, title: "Two rows apart",
    lead: "Two rows apart.", asOf: ago(2) },
  { kind: "progress", task: "YN-271", seq: 8, at: progressAt, by: exec271, text: "PR #1195 open, waiting for CI.", status: null },
], more: [{ task: "YN-271", kind: "progress" }] });

test("R-87 the conversation reads its task's progress, results and endings, by who the record names, Now marked", async () => {
  for (const lang of ["en", "zh"]) {
    const t = (en, zh) => (lang === "en" ? en : zh);
    const page = mount({ lang });
    const { data, card } = r85();
    const reads = [];
    const updates = updates85(card, data.requests[0].cards[0].task.progressAt);
    page.window.fetch = async (url) => {
      reads.push(String(url));
      return String(url).endsWith("/requests/85/updates")
        ? { ok: true, status: 200, json: async () => updates, text: async () => JSON.stringify(updates) }
        : { ok: false, status: 500, json: async () => ({}), text: async () => "" };
    };
    page.window.renderPage(data);
    await tick();
    assert.deepEqual(reads, [], "folded: nothing read");
    // Now on the card: the progress, by who wrote it.
    assert.equal(page.text(lineOf(page, 85, "now").querySelector(".request-look-sub")), t("YN-271 Quick fix · in progress", "YN-271 Quick fix · 进行中"));
    page.block(85).querySelector('.request-block-foot > .request-block-more[data-view="thread"]').click();
    await tick(60);
    assert.deepEqual(reads, ["/api/projects/p1/requests/85/updates"], "read once it opens");
    const b = page.block(85);
    const rows = [...b.querySelectorAll(".request-thread:not(.request-thread-folded) > li")];
    const said = (li) => [li.dataset.who, page.text(li.querySelector(":scope > b")), page.text(li.querySelector(":scope > span"))];
    assert.deepEqual(rows.map((li) => li.dataset.who),
      ["you", "project", "more", "fold", "progress", "progress", "progress", "result", "progress", "progress", "progress"]);
    assert.equal(page.text(rows[2]), t("Earlier ones are on YN-271", "更早的在 YN-271 上"));
    // R5: four progress writes in a row (R1 dropped the fifth, the same words again); the older one folds.
    const fold = rows[3].querySelector("details");
    assert.equal(fold.open, false);
    assert.equal(page.text(fold.querySelector("summary")), t("1 earlier progress update", "更早 1 条进展"));
    assert.deepEqual(said(fold.querySelector("li")), ["progress", t("Progress · YN-271 · Quick fix", "进展 · YN-271 · Quick fix"), "Step one."]);
    assert.deepEqual(said(rows[5]), ["progress", t("Progress · Task progress", "进展 · 任务进展"), "Step three."], "no author recorded: none");
    // R3: the result with its PR, written with Done: no Done line of its own, and Core's last Done line not said again.
    assert.equal(page.text(rows[7].querySelector(":scope > b")), t("Result · YN-271 · Quick fix", "结果 · YN-271 · Quick fix"));
    assert.equal(rows[7].querySelector("a").getAttribute("href"), "https://example.test/pull/1195");
    assert.deepEqual([...rows[7].querySelectorAll(".request-thread-tag")].map(page.text), [t("Task done", "任务完成")]);
    assert.equal(b.querySelectorAll('.request-thread > li[data-who="core"]').length, 0);
    // R2: the reopening is its progress, said so.
    assert.deepEqual(said(rows[8]), ["progress", t("Progress · Dev Lead", "进展 · Dev Lead"), "Reopened for the phone layout."]);
    assert.deepEqual([...rows[8].querySelectorAll(".request-thread-tag")].map(page.text), [t("Task reopened", "任务重开")]);
    // A status version, opening at that version; R6: the progress Now shows.
    assert.equal(page.text(rows[9].querySelector(":scope > span")), "Two rows apart.");
    rows[9].querySelector(".request-thread-step").click();
    assert.deepEqual(page.calls().at(-1), { report: { key: "yn-271", version: 2, sectionId: card.id } });
    assert.ok(rows[10].hasAttribute("data-now"));
    assert.deepEqual([...rows[10].querySelectorAll(".request-thread-tag")].map(page.text), [t("Now", "现在")]);
    assert.equal(b.querySelectorAll("[data-now]").length, 1);
    // The request's own images under its words, as before.
    assert.equal(rows[0].querySelectorAll(".input-image").length, 2);
    assert.deepEqual(page.errors, []);
  }
});

test("R-87 an older Core without the read: the conversation as before, its Done line kept", async () => {
  const page = mount();
  const { data } = r85({ old: true });
  page.window.fetch = async () => ({ ok: false, status: 404, json: async () => ({ error: "not found" }), text: async () => "not found" });
  page.window.renderPage(data);
  await tick();
  assert.equal(page.text(lineOf(page, 85, "now").querySelector(".request-look-sub")), "Task progress · YN-271 · in progress",
    "no writer recorded: said so, never who answers for it");
  page.block(85).querySelector('.request-block-foot > .request-block-more[data-view="thread"]').click();
  await tick(60);
  const b = page.block(85);
  assert.deepEqual([...b.querySelectorAll(".request-thread > li")].map((li) => li.dataset.who), ["you", "project", "core"]);
  assert.equal(b.querySelector('[data-who="progress"], [data-who="result"]'), null);
  assert.deepEqual(page.errors, []);
});

// R-113 §2.3 (A): the popup reads nothing; its foot opens the request's conversation landed on its newest progress, the
// one its first look shows, else the last there, once its tasks' updates are read; with none to read, on the conversation.
test("R-113 the popup's Progress history opens the conversation landed on its newest progress; an older Core, on the list", async () => {
  for (const lang of ["en", "zh"]) {
    const page = mount({ lang });
    const reads = [];
    page.window.fetch = async (url) => {
      reads.push(String(url));
      const body = { items: [
        { task: "YN-231", kind: "progress", seq: 1, text: "First version", at: ago(10), by: desk },
        { task: "YN-231", kind: "progress", seq: 2, text: "CSV verified", at: ago(2), by: designer },
      ], more: [{ task: "YN-231" }] };
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
    };
    page.window.renderPage(yn245());
    await tick();
    const history = () => reads.filter((url) => url.endsWith("/updates"));
    const button = page.block(41).querySelector(".request-progress");
    const popup = () => page.document.querySelector(".request-progress-menu");
    button.click();
    await tick();
    assert.deepEqual(history(), [], "opening the popup reads nothing");
    const foot = popup().querySelector(".request-progress-foot button.talk-link");
    assert.equal(page.text(foot), lang === "en" ? "Progress history →" : "查看进展记录 →");
    foot.click();
    await tick(60);
    assert.equal(popup(), null);
    assert.equal(history().length, 1);
    assert.match(history()[0], /\/projects\/p1\/requests\/41\/updates$/);
    const landed = page.block(41).querySelector('.request-thread > li[data-who="progress"][data-update="progress:YN-231:2"]');
    assert.ok(landed, "its newest progress is in the conversation");
    assert.equal(page.document.activeElement, landed, "landed on its newest progress");
    assert.ok(landed.hasAttribute("data-focus"));
    assert.equal(page.block(41).querySelectorAll(".request-thread [data-focus]").length, 1, "only it is marked, not the request's words");
    assert.equal(page.block(42).querySelector(".request-thread"), null);
    assert.deepEqual(page.errors, []);
  }
  // The entry its first look's Now shows, when Core gives one: that one, though a later one is listed.
  const page = mount();
  const data = yn245();
  const [card41] = data.sections;
  page.window.fetch = async () => {
    const body = { items: [
      { task: "YN-231", kind: "status", sectionId: card41.id, key: card41.key, version: card41.version, title: card41.title,
        lead: "Exporting.", at: card41.updatedAt, by: designer },
      { task: "YN-231", kind: "progress", seq: 2, text: "JSON started", at: ago(1), by: desk },
    ], more: [] };
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  page.window.renderPage(data);
  await tick();
  page.block(41).querySelector(".request-progress").click();
  await tick();
  page.document.querySelector(".request-progress-foot button").click();
  await tick(60);
  const now = page.block(41).querySelector(".request-thread > li[data-now]");
  assert.equal(now?.dataset.update, `status:${card41.id}:${card41.version}`, "its first look's Now, marked in the conversation");
  assert.ok(page.block(41).querySelector('.request-thread > li[data-update="progress:YN-231:2"]'), "a later progress is listed too");
  assert.equal(page.document.activeElement, now, "landed on the progress its first look shows, not the later one");
  // An older Core without the read: the conversation itself.
  const old = mount();
  old.window.fetch = async () => ({ ok: false, status: 404, json: async () => ({ error: "not found" }), text: async () => "not found" });
  old.window.renderPage(yn245());
  await tick();
  old.block(41).querySelector(".request-progress").click();
  await tick();
  old.document.querySelector(".request-progress-foot button").click();
  await tick(60);
  assert.equal(old.document.activeElement, old.block(41).querySelector("ol.request-thread"));
  assert.deepEqual([...page.errors, ...old.errors], []);
});

test("R-105 one panel keeps previews, earlier delivery, and the user's original and follow-up inputs distinct", async () => {
  const page = mount();
  const data = yn245();
  const [s] = data.sections, [r] = data.requests;
  s.updatedAt = s.status.asOf = ago(1);
  const name = "working.png";
  s.attachments = [{ kind: "image", name, snapshot: true, size: 12 }];
  s.body.elements.body.children.push("files");
  s.body.elements.files = { type: "Attachments", props: { items: [{ name }] } };
  r.cards[0].deliverables = { reportedAt: ago(15), items: [
    { kind: "report", key: "old", sectionId: 870, version: 3, title: "Old design", state: "history", since: ago(15) },
  ] };
  r.images = ["sample.png"];
  r.replies[0].images = ["second.png"];
  page.window.renderPage(data);
  await tick();
  const block = page.block(41);
  assert.equal(block.querySelectorAll(".request-output").length, 1);
  assert.equal(block.querySelectorAll(`time[datetime="${s.updatedAt}"]`).length, 1);
  const panel = block.querySelector(".request-output");
  assert.equal(page.text(panel.querySelector(".request-look-label")), "Previews");
  assert.equal(page.text(panel.querySelector(".home-card-file")), name);
  panel.querySelector(".request-output-toggle").click();
  await tick();
  assert.match(page.text(panel), /Delivered before.*Old design.*version 3/);
  panel.querySelector('[data-step="deliverable"]').click();
  assert.deepEqual(page.calls().at(-1), { report: { key: "old", version: 3, sectionId: 870 } });
  const inputs = [...panel.querySelectorAll(".request-output-input button")];
  assert.deepEqual(inputs.map(page.text), ["Original request (1)", "Follow-up #1 (1)"]);
  inputs[0].click();
  await tick();
  assert.equal(page.document.activeElement, block.querySelector('[data-thread-item="mine"]'));
  inputs[1].click();
  await tick();
  assert.equal(page.document.activeElement, block.querySelector('[data-thread-item="reply:1"]'));
  assert.deepEqual(page.errors, []);
});

// R-124: Core closes a question answered as one, or the one setting a request asked for, on its own (state "done" with
// autoClosed). Its block says so, with when Core closed it, never as the user's confirmation, whatever an earlier round's
// confirmedAt says; the user's own confirmation and an older Core's requests read as before. The same short answer is
// said once in the first look, closed on its own or still to confirm (never told apart by autoClosed); different answers,
// follow-ups, Confirm done and the conversation stay.
function r124() {
  id = 1240;
  const desk1 = { agentId: "d", name: "Dev Lead" };
  const answerRoute = (n, minutes) => ({ kind: "answer", index: 0, request: n, at: ago(minutes), state: "done", why: "One line answers it", by: desk1,
    to: null, task: null, cardKey: null, sectionId: null });
  const asked = (n, minutes, state, note, extra = {}) => request(n, minutes, state, [], {
    notes: [{ note, by: desk, at: ago(minutes - 2) }], routes: [answerRoute(n, minutes - 2)], ...extra });
  const SET = "New design executors use high effort; existing ones are unchanged.";
  const LA = "From now on new LA executors default to Auto; existing ones are unchanged.";
  const setCard = (key, task, title) => section(key, "status", title, 60, { status: { asOf: ago(60), validFor: 3600, stale: false },
    card: { ...bind(task, "done", null), placeholder: true } });
  const card42 = setCard("yn-12", "YN-12", "Design template: high effort");
  const card43 = setCard("yn-13", "YN-13", "LA executors: Auto by default");
  const card49 = setCard("yn-15", "YN-15", "Design template: fast tier");
  const card48 = section("yn-14", "status", "Switching the export default to Excel", 5, { status: { asOf: ago(5), validFor: 3600, stale: false }, card: bind("YN-14") });
  const said = (card, task, text, progress) => ({ ...routed(card, task, "done", null, [{ kind: "answer", title: "Set", text }], 20),
    task: { id: task, status: "done", archived: false, ...(progress ? { progress, progressAt: ago(15) } : {}) } });
  const ended = (task, card) => [{ kind: "done", task, status: "done", at: ago(20), cardSectionId: card.id, title: card.title }];
  const followUp = (n, minutes, text) => ({ n, text, textBlocks: null, images: [], files: [], at: ago(minutes), messageId: `f${n}`,
    deliveredTo: [{ agentId: "d", delivery: "accepted" }] });
  const requests = [
    asked(41, 40, "done", "Settings → Export; files are named by date.", { confirmedAt: null, autoClosed: { at: ago(38), kind: "answer" } }),
    request(42, 70, "done", [said(card42, "YN-12", SET, SET)], { lines: ended("YN-12", card42),
      autoClosed: { at: ago(20), kind: "setting", task: "YN-12", setting: { kind: "executorTemplate", version: 33, template: "design" } } }),
    request(43, 70, "ended", [said(card43, "YN-13", LA, LA)], { lines: ended("YN-13", card43), autoClosed: null }),
    asked(44, 400, "done", "Settings → Export.", {
      replies: [followUp(1, 100, "What is the file named?")],
      notes: [{ note: "Settings → Export.", by: desk, at: ago(398) }, { note: "By date, such as 2026-12-24.csv.", by: desk, at: ago(90), replyTo: [1], answerOnly: true }],
      confirmedAt: ago(250), autoClosed: { at: ago(90), kind: "answer" } }),
    asked(45, 30, "done", "The build takes about ten minutes.", { confirmedAt: ago(10), autoClosed: null }),
    asked(46, 30, "answered", "Tests are included."),
    asked(47, 600, "done", "Yes, on both.", { confirmedAt: ago(500) }),
    asked(48, 300, "doing", "Both are there.", { cards: [routed(card48, "YN-14")], replies: [followUp(1, 60, "Make Excel the default")], autoClosed: null }),
    request(49, 70, "ended", [said(card49, "YN-15", "The design template now uses the fast tier.", null)], { lines: ended("YN-15", card49), autoClosed: null }),
  ];
  return { requests, sections: [card42, card43, card48, card49], SET, LA };
}

test("R-124 closed on its own is said so with Core's time, never as yours; one answer once; Confirm done and history stay", async () => {
  for (const lang of ["en", "zh"]) {
    const page = mount({ lang });
    const t = (en, zh) => (lang === "en" ? en : zh);
    const data = r124();
    page.window.renderPage(data);
    await tick();
    const b = page.block;
    const meta = (n) => b(n).querySelector(".request-block-fact-meta");
    const settled = (n) => page.text(b(n).querySelector(".request-block-settle"));
    const when = (n) => meta(n)?.querySelector("time")?.getAttribute("datetime") ?? null;
    const times = (n, words) => page.text(look(page, n)).split(words).length - 1;
    const closedAt = (n) => data.requests.find((r) => r.n === n).autoClosed.at;
    const confirmedAt = (n) => data.requests.find((r) => r.n === n).confirmedAt;
    const confirm = (n) => b(n).querySelector('.request-block-action[data-action="confirm"]');
    // A question answered as one: its answer, closed on its own when Core closed it; no task said to have ended.
    assert.equal(page.text(b(41).querySelector(".request-block-fact-line")), t("The project answered: Settings → Export; files are named by date.",
      "项目答复：Settings → Export; files are named by date."));
    assert.equal(settled(41), t("Closed on its own", "已自动结束"));
    assert.equal(when(41), closedAt(41));
    assert.equal(times(41, "files are named by date"), 1);
    // The one setting asked for: its short answer once, the same words of its task's progress not again; when Core closed it.
    assert.equal(settled(42), t("Closed on its own", "已自动结束"));
    assert.equal(when(42), closedAt(42));
    assert.equal(times(42, data.SET), 1, "the delivery says it; the progress in the same words is not said again");
    // The same answer Core did not close (a multi-step setting): once, still yours to confirm, Follow up beside it.
    assert.equal(times(43, data.LA), 1);
    assert.ok(confirm(43), "Confirm done stays");
    assert.equal(b(43).querySelector(".request-block-settle"), null, "its state and Confirm done say it waits for you");
    assert.equal(b(43).dataset.group, "needs");
    // Confirmed in an earlier round, then a question answered as one: closed on its own now, at Core's time, never the
    // earlier confirmation; the follow-up and its reply, a different answer, stay.
    assert.equal(settled(44), t("Closed on its own", "已自动结束"));
    assert.equal(when(44), closedAt(44));
    assert.notEqual(when(44), confirmedAt(44));
    assert.match(page.text(lineOf(page, 44, "follow")), /What is the file named\?/);
    assert.equal(times(44, "By date, such as 2026-12-24.csv."), 1);
    // The user's own confirmation, on this Core and an older one, as before: when they confirmed it.
    for (const n of [45, 47]) {
      assert.equal(settled(n), t("Confirmed by you", "你已确认"), `R-${n}`);
      assert.equal(when(n), confirmedAt(n), `R-${n}`);
    }
    assert.match(page.text(b(45).querySelector(".request-block-fact-line")), /about ten minutes/, "a confirmed answer keeps its words");
    // An older Core's answered one, a failed or not taken setting: Confirm done, in Needs you.
    for (const n of [46, 49]) {
      assert.ok(confirm(n), `R-${n}`);
      assert.equal(b(n).dataset.group, "needs", `R-${n}`);
    }
    // A follow-up that became work: in progress, nothing settled.
    assert.equal(b(48).dataset.group, "doing");
    assert.equal(b(48).querySelector(".request-block-settle"), null);
    for (const n of [41, 42, 44]) {
      assert.equal(confirm(n), null, `R-${n}: nothing to confirm`);
      assert.equal(b(n).dataset.group, "done", `R-${n}`);
    }
    assert.doesNotMatch(page.text(b(41)) + page.text(b(42)) + page.text(b(44)), /Confirmed by you|你已确认/);
    // Its conversation keeps the answer (R-124: the result stays in the request's history).
    b(41).querySelector('.request-block-more[data-view="thread"]').click();
    await tick();
    assert.match(page.text(b(41).querySelector(".request-block-body")), /files are named by date/);
    assert.deepEqual(page.errors, []);
  }
});

test("R-124 closed on its own keeps the foot's Follow up, never Confirm done; the user's own, an older Core's and read-only as before", async () => {
  for (const lang of ["en", "zh"]) {
    const page = mount({ lang });
    const data = r124();
    page.window.renderPage(data);
    await tick();
    page.window.calls.length = 0;
    const foot = (n) => page.block(n).querySelector(".request-block-foot .request-block-follow");
    const actions = (n) => [...page.block(n).querySelectorAll(".request-block-action")].map((b) => b.dataset.action);
    for (const n of [41, 42, 44]) {
      assert.ok(foot(n), `R-${n}: its foot's Follow up`);
      assert.equal(page.text(foot(n)), lang === "en" ? "↩ Follow up" : "↩ 追问", `R-${n}`);
      assert.equal(foot(n).getAttribute("aria-label"), lang === "en" ? `Follow up: R-${n}` : `追问：R-${n}`, `R-${n}`);
      assert.deepEqual(actions(n), [], `R-${n}: no Confirm done`);
      assert.equal(page.block(n).dataset.group, "done", `R-${n}`);
    }
    // The user's own confirmation, an older Core's done: no way in it did not have; still to confirm, its Follow up beside
    // Confirm done, not twice.
    for (const n of [45, 47]) assert.equal(foot(n), null, `R-${n}`);
    for (const n of [43, 46, 49]) {
      assert.equal(foot(n), null, `R-${n}`);
      assert.deepEqual(actions(n), ["confirm", "follow"], `R-${n}`);
    }
    // Pressed, it asks the composer to follow that request up and nothing else: nothing confirmed, the block as it was.
    foot(42).click();
    await tick();
    assert.deepEqual(page.calls(), [{ action: "follow", n: 42, key: null }]);
    assert.equal(page.block(42).dataset.group, "done");
    assert.equal(page.text(page.block(42).querySelector(".request-block-settle")), lang === "en" ? "Closed on its own" : "已自动结束");
    // Followed up (Core keeps it on R-41, its answer taken back): in progress, the earlier round's closed mark gone; answered
    // again as a question only, closed on its own again at that answer's time.
    const r41 = data.requests.find((r) => r.n === 41);
    const asked = { n: 1, text: "Per project too?", textBlocks: null, images: [], files: [], at: ago(5), messageId: "f41",
      deliveredTo: [{ agentId: "d", delivery: "accepted" }] };
    const reopened = { ...r41, state: "waiting", autoClosed: null, replies: [asked] };
    const at41 = (r) => ({ ...data, requests: data.requests.map((one) => (one.n === 41 ? r : one)) });
    page.window.renderPage(at41(reopened));
    await tick();
    assert.equal(page.block(41).dataset.group, "doing");
    assert.equal(page.block(41).querySelector(".request-block-settle"), null);
    assert.ok(foot(41), "its follow-up waits: Follow up as for any request going");
    const again = { ...reopened, state: "done", autoClosed: { at: ago(2), kind: "answer" },
      notes: [...r41.notes, { note: "Yes, per project too.", by: desk, at: ago(2), replyTo: [1], answerOnly: true }] };
    page.window.renderPage(at41(again));
    await tick();
    assert.equal(page.block(41).dataset.group, "done");
    assert.equal(page.text(page.block(41).querySelector(".request-block-settle")), lang === "en" ? "Closed on its own" : "已自动结束");
    assert.equal(page.block(41).querySelector(".request-block-fact-meta time")?.getAttribute("datetime"), again.autoClosed.at);
    assert.ok(foot(41));
    // Read-only: no Follow up.
    page.window.renderPage({ ...data, readOnly: true });
    await tick();
    for (const n of [41, 42, 44]) assert.equal(foot(n), null, `R-${n} read-only`);
    assert.deepEqual(page.errors, []);
  }
});

test("R-124 the request's trail keeps the user's confirmation at its time and Core's closing apart", async () => {
  const page = mount();
  const data = r124();
  // Read out of the page's realm, so its arrays compare as plain values.
  const trail = (n) => JSON.parse(JSON.stringify(page.window.requestTrail(data.requests.find((r) => r.n === n)).map((e) => [e.kind, e.at])));
  const r44 = data.requests.find((r) => r.n === 44);
  assert.deepEqual(trail(44).filter(([kind]) => kind === "confirmed" || kind === "closed"), [["confirmed", r44.confirmedAt], ["closed", r44.autoClosed.at]]);
  assert.deepEqual(trail(41).filter(([kind]) => kind === "confirmed" || kind === "closed"), [["closed", data.requests[0].autoClosed.at]]);
  assert.deepEqual(trail(45).filter(([kind]) => kind === "confirmed" || kind === "closed").map(([kind]) => kind), ["confirmed"]);
  assert.deepEqual(trail(43).filter(([kind]) => kind === "confirmed" || kind === "closed"), []);
});
