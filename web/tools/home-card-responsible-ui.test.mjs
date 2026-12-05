import "./jsdom-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { JSDOM, VirtualConsole } from "jsdom";
import { noTipOf, tipOf } from "./tip-dom.mjs";
import { unfoldBlocks } from "./request-blocks-driver.mjs";

// YN-86 S2b: a card bound to a task says at its foot who answers for it, in
// the rail's words; Reply goes to them by default, Open session opens their
// conversation, the task's key and Reassign open the task; a card archived
// with its task is in Done, with who did it. The real Home on a Project's
// page, with a stand-in Core. Synthetic data only; no Core, browser or
// web/dist writes. R-55 (design A §4 rule 2): in its request's own block, its
// task's line says the task and who answers for it, so a card's foot keeps its
// actions and who wrote it when that is someone else; the whole line stands on
// a card of no request, under Other.
const root = fileURLToPath(new URL("../", import.meta.url));
const cache = path.join(root, "node_modules/.cache");
await mkdir(cache, { recursive: true });
const fixture = await mkdtemp(path.join(cache, "home-card-responsible-"));
let bundle;
try {
  const entry = path.join(fixture, "entry.tsx");
  await writeFile(
    entry,
    `import React from 'react';
import {createRoot} from 'react-dom/client';
import {Home} from ${JSON.stringify(path.join(root, "src/home/Home.tsx"))};
const root=createRoot(document.getElementById('root'));
window.navigated=[];
window.renderHome=({agents, projects, revision = 0, visit = 0})=>root.render(<Home workspaceId="ws-1" revision={revision} jobsRevision={0} agents={agents} projects={projects} readOnly={false} onNavigate={(target)=>window.navigated.push(target)} onChanged={()=>{}} visit={visit} project="p1" onOpenProject={()=>{}} onCloseProject={()=>{}}/>);`,
  );
  const result = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [react()],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: { write: false, lib: { entry, name: "HomeCardResponsible", formats: ["iife"] } },
  });
  bundle = (Array.isArray(result) ? result[0] : result).output.find((item) => item.type === "chunk").code;
} finally {
  await rm(fixture, { recursive: true, force: true });
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(read, description, ms = 4000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await tick(15);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const owner = (agentId, name) => ({ agentId, name, state: "active" });
const mori = owner("a", "Mori");
const body = (text) => ({ root: "body", elements: {
  body: { type: "BriefBody", props: {}, children: ["text"] },
  text: { type: "Markdown", props: { text } },
} });
const ids = { spec: 11, question: 12, plain: 13, late: 14, design: 15, old: 16, loose: 17, steady: 18, side: 19 };
const section = (key, kind, title, version, by, extra = {}) => ({ id: ids[key], key, kind, title, version, owner: by,
  updatedAt: ago(20), updatedTurnId: null, body: body(`${title}: what it says.`), attachments: [], refs: {}, seen: null,
  history: false, ...extra });
const read = (version) => ({ seen: { version, at: ago(10) } });
/** What the page handed over, as plain data of this realm: its objects are the jsdom window's. */
const realm = (value) => JSON.parse(JSON.stringify(value));

// Two tasks: YN-7 goes on with its executor x; YN-5 is done, its executor z released since.
const buildTask = { id: "YN-7", title: "Build the page", shortName: "Build page", status: "doing", archived: false };
const designTask = { id: "YN-5", title: "Design the page", shortName: "Design page", status: "done", archived: false };
// A task no request on the page was routed to: its card stands under Other.
const sideTask = { id: "YN-9", title: "Tidy the icons", shortName: "Icons", status: "doing", archived: false };
const builder = { agentId: "x", name: "YN-7 · Build page", kind: "executor", state: "running" };

const base = { model: "m", color: "sage", cwd: "/w/atlas", goal: "", createdAt: "2026-11-12T00:00:00Z", updatedAt: "",
  unreadCount: 0, pendingCount: 0, lastSeq: 1, reviewedSeq: 1, projectId: "p1" };
const agents = [
  { ...base, id: "a", name: "Mori", kind: "lead", status: "idle" },
  { ...base, id: "x", name: "YN-7 · Build page", kind: "executor", status: "working",
    executor: { state: "running", agentId: "x", task: { id: "YN-7", title: "Build the page", shortName: "Build page" }, dispatchedAt: ago(90) } },
  { ...base, id: "z", name: "YN-5 · Design page", kind: "executor", status: "idle", closedAt: ago(60),
    executor: { state: "archived", agentId: "z", task: { id: "YN-5", title: "Design the page", shortName: "Design page" }, dispatchedAt: ago(600), since: ago(60) } },
];
const projects = [{ id: "p1", name: "atlas-notes", defaultDirs: {}, createdAt: "", updatedAt: "" }];

/** Home's read; `answered`: the user has replied to the Ask on YN-7's card since (it then needs no one). */
function homeData(answered = false, loose = false) {
  return {
    generatedAt: ago(0),
    order: ["p1"],
    needsYou: answered ? [] : [{ kind: "ask", projectId: "p1", agentId: "a", agentName: "Mori", sectionKey: "question", title: "Which layout?", since: ago(30) }],
    projects: [{
      project: { id: "p1", name: "atlas-notes" },
      contentEditors: { version: 1, editorAgentIds: ["a"] },
      agents: { working: 1, idle: 1, waiting: 0, error: 0, offline: 0, total: 2 },
      errors: [], pending: [], jobs: [], missing: [], unseen: 2,
      brief: {
        version: 9,
        sections: [
          // Read, but its task goes on: in progress (§2.2).
          section("spec", "report", "Page spec", 3, mori, { ...read(3), card: { task: buildTask, responsible: builder } }),
          section("question", "ask", "Which layout?", 1, mori, {
            ask: { question: "Left or right?", reply: { options: [{ id: "left", label: "Left" }], freeText: true },
              ...(answered ? { state: "replied", repliedAt: ago(1), replyText: "Left" } : { state: "open" }) },
            card: { task: buildTask, responsible: builder } }),
          // No task: as before.
          section("plain", "report", "Plain notes", 1, mori, read(1)),
          // Its task in no request on the page: under Other, with the whole line.
          section("side", "report", "Icon notes", 2, mori, { ...read(2), card: { task: sideTask, responsible: builder } }),
          // R-27: a lead's status of no task, read: the card the page leads with (its banner); "plain" is a Project card.
          section("steady", "status", "Standing note", 1, mori, { ...read(1), status: { asOf: ago(20), validFor: 31_536_000, stale: false } }),
          // `loose`: an Ask of no task, the Project's own; answered with the rest.
          ...(loose ? [section("loose", "ask", "Which colour?", 1, mori, { ask: { question: "Blue or green?", reply: { freeText: true },
            ...(answered ? { state: "replied", repliedAt: ago(1), replyText: "Blue" } : { state: "open" }) } })] : []),
          // Its task is done, not read yet: in Done until it is (§3.4). Core has no responsible Agent for it now.
          section("late", "report", "Design notes", 2, mori, { card: { task: designTask, responsible: null } }),
        ],
        history: [
          // Archived with its task, never marked seen; Core reads its assignee as responsible now.
          section("design", "report", "Design v2", 4, mori, { history: true, historyReason: "archived",
            card: { task: designTask, responsible: { agentId: "a", name: "Mori", kind: "lead", state: "idle" } } }),
          section("old", "report", "Last week", 1, mori, { ...read(1), history: true, historyReason: "seen" }),
        ],
      },
    }],
  };
}

// YN-212: a Project's page reads by request. R-1 went to YN-7, which goes on; R-2 to YN-5, done and confirmed.
const desk = { agentId: "a", name: "Mori" };
const routedTo = (sectionId, key, title, task, responsible) => ({ sectionId, key, title, live: true,
  task: { id: task.id, status: task.status, archived: false }, responsible });
const pageRequests = () => [
  { id: "r2", n: 2, text: "Design the page", textBlocks: null, title: "Design the page", createdAt: ago(700), frontAgentId: "a", messageId: "m2",
    delivery: "accepted", replies: [], notes: [{ note: "A design.", by: desk, at: ago(699) }], routes: [],
    cards: [routedTo(ids.late, "late", "Design notes", designTask, null)], state: "done", confirmedAt: ago(50), progress: { cards: 1, ended: 1 }, lines: [] },
  { id: "r1", n: 1, text: "Build the page", textBlocks: null, title: "Build the page", createdAt: ago(100), frontAgentId: "a", messageId: "m1",
    delivery: "accepted", replies: [], notes: [{ note: "Building it.", by: desk, at: ago(99) }], routes: [],
    cards: [routedTo(ids.spec, "spec", "Page spec", buildTask, builder)], state: "doing", progress: { cards: 1, ended: 0 }, lines: [] },
];

function mount({ language, loose = false } = {}) {
  const errors = [];
  const requests = [];
  const opened = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error.message));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "https://responsible.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole,
  });
  const { window } = dom;
  if (language) window.localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
  window.matchMedia = (query) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} });
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.HTMLElement.prototype.scrollIntoView = function () {};
  window.HTMLElement.prototype.scrollTo = function () {};
  window.addEventListener("yuzuno:open-task-review", (event) => opened.push(event.detail));
  // `requests`: the Project's requests Core reads now, instead of pageRequests().
  const state = { answered: false, loose, requests: null };
  window.fetch = async (url, init = {}) => {
    const method = init.method || "GET";
    const request = { url: String(url), method, body: init.body ? JSON.parse(init.body) : null };
    requests.push(request);
    let answer = { repositories: [], links: [] };
    if (request.url === "/api/home") answer = homeData(state.answered, state.loose);
    else if (method === "GET" && /\/requests(\?|$)/.test(request.url)) answer = { requests: state.requests ?? pageRequests(), hasMore: false };
    else if (request.url.endsWith("/brief/reply"))
      answer = { input: { ...request.body, expectedTurnId: null, question: null }, status: "accepted", turnId: "t2", error: null };
    return { ok: true, status: 200, json: async () => structuredClone(answer), text: async () => JSON.stringify(answer) };
  };
  window.eval(bundle);
  const document = window.document;
  const card = (key) => (unfoldBlocks(document), document.querySelector(`.project-home [data-section-key="${key}"]`));
  const strip = (key) => card(key)?.querySelector(".home-card-responsible") ?? null;
  const words = (element) => element.textContent.replace(/\s+/g, " ").trim();
  // A menu item by what it says, an icon's by its name.
  const named = (element) => words(element) || element.getAttribute("aria-label");
  return { window, document, errors, requests, opened, state, card, strip, words, named, close: () => window.close() };
}

async function openPage(options) {
  const p = mount(options);
  p.window.renderHome({ agents, projects });
  await until(() => p.card("spec") && p.card("design"), "the Project's page with its cards");
  await tick(40);
  return p;
}

test("a card bound to a task says who answers for it at its foot, in the rail's words; its key opens the task, Reassign its dialog (which can open the task too), Open session the conversation (YN-86 S2b, S3b)", async (t) => {
  const p = await openPage();
  t.after(p.close);
  // Under Other, a card of no request: the whole line.
  const side = p.card("side");
  const full = p.strip("side");
  assert.ok(side.closest("[data-project-block]"), "under Other");
  assert.equal(full.getAttribute("aria-label"), "Who answers for “Icon notes”");
  assert.equal(full.querySelector(".home-card-responsible-label").textContent, "Responsible");
  assert.equal(full.querySelector(".home-card-responsible-name strong").textContent, "YN-7 · Build page");
  // The executor's state as its row on the rail says it (executorView, ExecutorRowState.tsx): running and working.
  assert.equal(full.querySelector(".home-card-responsible-state").textContent, "Working");
  assert.ok(full.querySelector(".status-dot").classList.contains("working"));
  // It takes the author's byline: who wrote this version follows the task's key (YN-212 W4), here its owner, as an
  // older Core says it; a version another wrote names them, its owner in its tip.
  assert.equal(side.querySelector(".home-summary-byline .home-owner"), null, "no byline with the author");
  assert.equal(full.querySelector(".home-card-author").textContent, "Written by Mori");
  assert.ok(await noTipOf(full.querySelector(".home-card-author")), "its owner wrote it: no tip");
  const key = full.querySelector(".home-card-task");
  assert.equal(key.textContent, "YN-9");
  assert.equal(key.getAttribute("aria-label"), "Open task YN-9");
  key.click();
  assert.deepEqual(realm(p.opened), [{ taskId: "YN-9" }]);
  // In R-1's block: its task's line says the task and who answers for it; the foot keeps its actions, and who wrote
  // it, someone else (R-55 §4 rule 2).
  const spec = p.card("spec");
  const strip = p.strip("spec");
  assert.ok(strip, "the card has its responsible line");
  assert.ok(strip.classList.contains("is-compact"));
  assert.equal(strip.getAttribute("aria-label"), "Who answers for “Page spec”");
  assert.equal(strip.querySelector(".home-card-responsible-label, .home-card-responsible-name, .home-card-responsible-state, .home-card-task"), null,
    "said by its task's line");
  assert.equal(p.words(p.document.querySelector('[data-request-block="1"] .request-task[data-task="YN-7"] .request-task-meta')), "Build page · in progress");
  assert.equal(strip.querySelector(".home-card-author").textContent, "Written by Mori");
  // Reply moved into the line: not also in the card's head.
  assert.equal(spec.querySelector(".home-summary-head .home-reply-open"), null);
  // Its actions under one "More actions" button (R-55 §6.4); the whole line's are its own buttons.
  assert.deepEqual([...full.querySelectorAll(".home-card-responsible-actions button")].map(p.words), ["Reply", "Open session", "Reassign"]);
  assert.equal(full.querySelector(".home-card-more-open"), null);
  const more = strip.querySelector(".home-card-more-open");
  const menu = strip.querySelector(".home-card-more .home-summary-more-list");
  assert.equal(more.getAttribute("aria-label"), "More actions for “Page spec”");
  assert.equal(more.getAttribute("aria-controls"), menu.id);
  assert.deepEqual([more.getAttribute("aria-expanded"), menu.hidden], ["false", true]);
  // The card's one More actions (Lead 13004): its task's actions, then its own Pin and Copy report, which leave its head;
  // Pin in words, as the others are.
  assert.deepEqual([...menu.querySelectorAll("button")].map(p.named),
    ["Reply", "Open session", "Reassign", "Pin to My widgets", "Copy report"]);
  assert.deepEqual([...strip.querySelectorAll("button")].filter((b) => !menu.contains(b)), [more], "nothing else in its foot");
  assert.equal(spec.querySelectorAll(".home-summary-more").length, 1, "one More actions on the card");
  assert.equal(spec.querySelector(".home-summary-head .home-summary-more, .home-summary-head .home-pin"), null);
  assert.ok(side.querySelector(".home-summary-head .home-summary-more"), "under Other, its head keeps its own, as before");
  more.click();
  await tick();
  assert.deepEqual([more.getAttribute("aria-expanded"), menu.hidden], ["true", false]);
  menu.querySelector("button").focus();
  menu.dispatchEvent(new p.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await tick();
  assert.deepEqual([more.getAttribute("aria-expanded"), menu.hidden], ["false", true], "Escape closes it");
  assert.equal(p.document.activeElement, more, "the focus back on its button");
  // Moving within it keeps it open; tabbed past it, it closes where the focus went, which stays there (review
  // b021789d, P3).
  more.click();
  await tick();
  const items = [...menu.querySelectorAll("button")];
  items[0].focus();
  items.at(-1).focus();
  await tick();
  assert.deepEqual([more.getAttribute("aria-expanded"), menu.hidden], ["true", false], "the focus within it");
  const away = p.document.querySelector('[data-request-block="1"] .request-block-foot button');
  away.focus();
  await tick();
  assert.deepEqual([more.getAttribute("aria-expanded"), menu.hidden], ["false", true], "closed once the focus left it");
  assert.equal(p.document.activeElement, away, "the focus where it went");
  // Reassign its dialog (S3b, §4.3); cancelled, the focus is back on More actions.
  more.click();
  await tick();
  strip.querySelector(".home-card-reassign").click();
  let dialog = await until(() => p.document.querySelector('[role="dialog"]'), "the reassign dialog");
  assert.equal(menu.hidden, true, "the menu closed for it");
  dialog.dispatchEvent(new p.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await until(() => !p.document.querySelector('[role="dialog"]'), "the dialog cancelled");
  await until(() => p.document.activeElement === more, "the focus back on More actions after the dialog");
  // From the dialog, the task opens too.
  more.click();
  await tick();
  strip.querySelector(".home-card-reassign").click();
  dialog = await until(() => p.document.querySelector('[role="dialog"]'), "the reassign dialog again");
  [...dialog.querySelectorAll("button")].find((b) => b.textContent.trim() === "Open YN-7 in Tasks instead").click();
  assert.deepEqual(realm(p.opened), [{ taskId: "YN-9" }, { taskId: "YN-7" }]);
  await until(() => !p.document.querySelector('[role="dialog"]'), "the dialog closed");
  // Open session: the executor's conversation (App opens an executor on its Overview first).
  strip.querySelector(".home-card-session").click();
  assert.deepEqual(realm(p.window.navigated), [{ kind: "agent", agentId: "x" }]);
  assert.equal(strip.querySelector(".home-card-session").getAttribute("aria-label"), "Open YN-7 · Build page's session");
  // A card with no task is as before: its author's byline and the Reply in its head; no line.
  const plain = p.card("plain");
  assert.equal(p.strip("plain"), null);
  assert.equal(plain.querySelector(".home-summary-byline .home-owner").textContent, "Mori");
  assert.ok(plain.querySelector(".home-summary-head .home-reply-open"));
  assert.deepEqual(p.requests.filter((r) => r.method !== "GET" && !r.url.endsWith("/github_repositories")), [], "showing and opening writes nothing");
  assert.deepEqual(p.errors, []);
});

test("Reply on a bound card and an Ask on it go to whoever answers for the card by default; with no one, to its author (YN-86 §3.3)", async (t) => {
  const p = await openPage();
  t.after(p.close);
  const reply = p.strip("spec").querySelector(".home-reply-open");
  const more = p.strip("spec").querySelector(".home-card-more-open");
  assert.equal(reply.getAttribute("aria-expanded"), "false");
  more.click();
  await tick();
  reply.click();
  const box = await until(() => p.card("spec").querySelector(".home-card-reply"), "the card's reply");
  assert.equal(reply.getAttribute("aria-expanded"), "true");
  assert.equal(more.getAttribute("aria-expanded"), "false", "the menu closed for it");
  const to = box.querySelector(".home-reply-target select");
  assert.equal(to.value, "x", "to the card's executor, not its author");
  assert.equal(to.selectedOptions[0].textContent, "YN-7 · Build page");
  assert.equal(box.querySelector(".home-note"), null, "nothing to choose: its responsible Agent is open here");
  // Closed, the focus is back on More actions, where it was opened from (R-55 §6.4).
  box.querySelector(".home-card-reply-head .icon-button").click();
  await until(() => !p.card("spec").querySelector(".home-card-reply"), "the reply closed");
  assert.equal(p.document.activeElement, more);
  // The ask on the same card: its reply goes to the card's executor too, until the user picks another.
  const ask = p.card("question");
  assert.equal(ask.querySelector(".home-ask-reply .home-reply-target select").value, "x");
  // An ask has its own reply in place: its line has no Reply, nor its author in the head.
  assert.deepEqual([...p.strip("question").querySelectorAll(".home-card-more .home-summary-more-list button")].map(p.words), ["Open session", "Reassign"]);
  assert.equal(ask.querySelector(".home-section-meta .home-owner"), null);
  // A card whose task is over has no responsible Agent from Core: its reply goes to its author, and its Reply's tip
  // says so, not the released executor its foot names (S2b review 3e7b4dec, P3).
  assert.equal(p.words(p.document.querySelector('[data-request-block="2"] .request-task[data-task="YN-5"] .request-task-meta')), "Design page · done",
    "its task's line says who did it");
  assert.deepEqual(await tipOf(p.strip("late").querySelector(".home-reply-open")), ["Reply to Mori"]);
  assert.deepEqual(await tipOf(p.strip("spec").querySelector(".home-reply-open")), ["Reply to YN-7 · Build page"]);
  p.strip("late").querySelector(".home-reply-open").click();
  const late = await until(() => p.card("late").querySelector(".home-card-reply"), "the late card's reply");
  assert.equal(late.querySelector(".home-reply-target select").value, "a");
  assert.deepEqual(p.errors, []);
});

// YN-212: a card is in its request's block, the block in its group; a card of no request is in the Project's cards (R-27).
test("a card whose task is done is in its request's block in Done: a report not read yet with its tag, an archived card with who did it and their session, nothing to reassign (YN-86 §3.4)", async (t) => {
  const p = await openPage();
  t.after(p.close);
  const block = (n) => p.document.querySelector(`[data-request-block="${n}"]`);
  assert.ok(block(1).contains(p.card("spec")) && block(1).contains(p.card("question")), "R-1's task: its card and its Ask");
  assert.equal(block(1).closest(".request-group").dataset.group, "needs", "its Ask waits for the user");
  const done = p.document.querySelector(".request-done");
  for (const key of ["late", "design"]) assert.ok(block(2).contains(p.card(key)) && done.contains(p.card(key)), `${key} is in Done, under R-2`);
  assert.ok(p.card("plain").closest("[data-project-block]"), "a card of no request: the Project's cards, under Other (YN-237 ①)");
  assert.equal(p.card("plain").closest(".request-group").dataset.group, "project", "a group of their own, no request's");
  // The 30-day list keeps what no block shows: not the archived card again.
  done.open = true;
  await tick();
  const listed = [...done.querySelectorAll(".home-history li summary")].map((s) => s.textContent);
  assert.equal(listed.length, 1);
  assert.match(listed[0], /Last week/);
  // Not read yet, its task done: it waits here with its tag, still taking a reply.
  const late = p.card("late");
  assert.equal(late.querySelector(".home-task-ended").textContent, "Task done");
  // Archived with its task: as it was, with who did it, from the Agent list, and their session to read.
  const design = p.card("design");
  assert.equal(design.querySelector(".home-task-ended").textContent, "Task done, archived");
  assert.equal(design.querySelector(".home-changed"), null, "nothing left to read on it: never New");
  // Who did it, once, on its task's line; the foot keeps its actions.
  assert.equal(p.words(block(2).querySelector('.request-task[data-task="YN-5"] .request-task-meta')), "Design page · done");
  for (const key of ["late", "design"]) {
    const strip = p.strip(key);
    assert.equal(strip.querySelector(".home-card-responsible-name, .home-card-task"), null, `${key}: said by its task's line`);
    assert.equal(strip.querySelector(".home-card-reassign"), null, `${key}: nothing to reassign`);
  }
  assert.deepEqual([...p.strip("design").querySelectorAll(".home-card-more .home-summary-more-list button")].map(p.named), ["Open session", "Copy report"],
    "no reply to an archived card, nothing to pin; its copy, as its head offered it");
  assert.equal(design.querySelector(".home-seen"), null, "nothing to mark seen");
  p.strip("design").querySelector(".home-card-session").click();
  assert.deepEqual(realm(p.window.navigated), [{ kind: "agent", agentId: "z" }], "the released executor's session");
  assert.equal(p.strip("design").querySelector(".home-card-session").getAttribute("aria-label"), "Open YN-5 · Design page's session");
  assert.deepEqual(p.errors, []);
});

// PR 1092 R1: a request's block keeps the group this visit first showed it in (useHeldBlocks). Its Ask answered
// meanwhile, nothing needs the user any more, yet the block stays in Needs you, where the user's finger is, until the
// next visit; the group's heading counts what it holds.
test("a block whose Ask the user just answered stays in Needs you for the visit, the heading counting what it holds", async (t) => {
  const p = await openPage();
  t.after(p.close);
  const needs = () => p.document.querySelector('.project-home .request-group[data-group="needs"]');
  const chip = () => p.document.querySelector(".project-home-head .home-chip.is-attention");
  assert.ok(needs()?.querySelector('[data-request-block="1"]'), "R-1, its Ask open, in Needs you");
  assert.equal(needs().querySelector(".request-group-title span").textContent, "1");
  assert.ok(chip(), "something needs the user");
  p.state.answered = true;
  p.document.querySelector('.project-home [aria-label="Refresh Home"]').click();
  await until(() => !chip(), "Core's next read: nothing needs the user");
  await tick(40);
  assert.ok(needs()?.querySelector('[data-request-block="1"]'), "R-1 stays in Needs you, not dropped from the page");
  assert.equal(needs().querySelector(".request-group-title span").textContent, "1", "counted once");
  assert.equal(p.document.querySelectorAll('.project-home [data-request-block="1"]').length, 1, "once on the page");
  assert.deepEqual(p.errors, []);
});

// YN-241, the lead's comments 12964 and 12965: a request that waits only for the user to accept it, its task taken on
// again in the same visit with no Ask open, goes from Needs you to In progress at once, the groups' headings and the
// chips with it; once it waits for the user again, it is back in Needs you. Two of Core's reads in one visit, as
// App's change events bring them (`revision`); a block held by an Ask answered here is the test above.
test("a request waiting only for acceptance, taken on again in the same visit, goes to In progress at once and comes back", async (t) => {
  const p = mount();
  t.after(p.close);
  const done = { ...buildTask, status: "done" };
  const r1 = (settled) => {
    const [r2, r1] = pageRequests();
    const task = settled ? done : buildTask;
    return [r2, { ...r1, state: settled ? "ended" : "doing", progress: { cards: 1, ended: settled ? 1 : 0 },
      cards: [routedTo(ids.spec, "spec", "Page spec", task, builder)] }];
  };
  // The Ask on YN-7's card was answered before this visit: nothing of it holds R-1 anywhere.
  p.state.answered = true;
  p.state.requests = r1(true);
  let revision = 0;
  const read = async (settled) => {
    p.state.requests = r1(settled);
    const before = p.requests.length;
    p.window.renderHome({ agents, projects, revision: ++revision });
    await until(() => p.requests.slice(before).some((r) => r.method === "GET" && /\/requests(\?|$)/.test(r.url)), "the requests read again");
    await tick(60);
  };
  p.window.renderHome({ agents, projects, revision });
  await until(() => p.document.querySelector('.project-home [data-request-block="1"]'), "R-1's block");
  await tick(40);
  const group = (name) => p.document.querySelector(`.project-home .request-group[data-group="${name}"]`);
  const count = (name) => group(name)?.querySelector(".request-group-title span")?.textContent ?? null;
  const where = () => p.document.querySelector('.project-home [data-request-block="1"]').closest(".request-group")?.dataset.group;
  const chip = () => p.document.querySelector(".project-home-head .home-chip.is-attention")?.textContent ?? null;
  const tab = () => p.document.querySelector('.project-view-tabs [data-tab="requests"]').textContent;
  assert.equal(where(), "needs", "it waits for the user to accept it");
  assert.deepEqual([count("needs"), count("doing"), chip(), tab()], ["1", null, "1 needs you", "Requests 1"]);
  assert.match(p.words(group("needs")), /Confirm done/);

  // The same visit: its task goes on again, no Ask open. In progress at once, counted there.
  await read(false);
  assert.equal(where(), "doing", "out of Needs you, not held there");
  assert.deepEqual([count("needs"), count("doing"), chip(), tab()], [null, "1", null, "Requests 1"]);
  assert.ok(p.document.querySelector('.project-home .request-group-none[data-group="needs"]'), "Needs you says nothing waits");
  assert.equal(p.document.querySelectorAll('.project-home [data-request-block="1"]').length, 1, "once on the page");

  // Delivered again: it waits for the user once more, back in Needs you.
  await read(true);
  assert.equal(where(), "needs");
  assert.deepEqual([count("needs"), count("doing"), chip(), tab()], ["1", null, "1 needs you", "Requests 1"]);
  assert.deepEqual(p.errors, []);
});

// PR 1093 R1 (P3), R-27 §3.5: the Project's own open Ask stands in Needs you on its own, its cards in their group;
// answered, the Ask stays where it was until the next visit, as a request's block keeps its group.
test("the Project's own Ask stands in Needs you on its own and, answered, stays there for the visit", async (t) => {
  const p = await openPage({ loose: true });
  t.after(p.close);
  const needs = () => p.document.querySelector('.project-home .request-group[data-group="needs"]');
  const shown = () => needs()?.querySelector('.project-ask [data-section-key="loose"]');
  const chip = () => p.document.querySelector(".project-home-head .home-chip.is-attention");
  assert.ok(shown(), "its Ask open, in Needs you");
  assert.equal(needs().querySelector(".project-ask .home-from").textContent, "Project · From Mori");
  assert.equal(needs().querySelector(".request-group-title span").textContent, "2", "R-1's block and the Project's Ask");
  assert.equal(chip().textContent, "2 need you");
  assert.equal(needs().querySelector("[data-project-block]"), null, "its cards are not in Needs you");
  assert.equal(p.document.querySelector('.project-view-tabs [data-tab="requests"]').textContent, "Requests 1", "requests only");
  p.state.answered = true;
  p.document.querySelector('.project-home [aria-label="Refresh Home"]').click();
  await until(() => !chip(), "Core's next read: nothing needs the user");
  await tick(40);
  assert.ok(shown(), "held where it was");
  assert.equal(needs().querySelector(".request-group-title span").textContent, "2", "counted where it is shown");
  assert.equal(p.document.querySelectorAll('.project-home [data-section-key="loose"]').length, 1, "once on the page");
  assert.deepEqual(p.errors, []);
});

test("the responsible line and Done's archived cards in Chinese (YN-86 S2b)", async (t) => {
  const p = await openPage({ language: "zh-Hans" });
  t.after(p.close);
  const full = p.strip("side");
  assert.equal(full.getAttribute("aria-label"), "“Icon notes”的负责人");
  assert.equal(full.querySelector(".home-card-responsible-label").textContent, "负责人");
  assert.equal(full.querySelector(".home-card-responsible-state").textContent, "在做");
  assert.equal(full.querySelector(".home-card-task").getAttribute("aria-label"), "打开任务 YN-9");
  const strip = p.strip("spec");
  assert.equal(strip.getAttribute("aria-label"), "“Page spec”的负责人");
  assert.deepEqual([...strip.querySelectorAll(".home-card-more .home-summary-more-list button")].map(p.named),
    ["回复", "打开会话", "改派", "固定到我的组件", "复制报告"]);
  assert.equal(strip.querySelector(".home-card-more-open").getAttribute("aria-label"), "「Page spec」的更多操作");
  assert.equal(strip.querySelector(".home-card-author").textContent, "Mori 写");
  assert.equal(p.words(p.document.querySelector('[data-request-block="2"] .request-task[data-task="YN-5"] .request-task-meta')), "Design page · 已完成");
  assert.equal(p.card("late").querySelector(".home-task-ended").textContent, "任务已完成");
  assert.equal(p.card("design").querySelector(".home-task-ended").textContent, "任务完成，已归档");
  assert.match(p.document.querySelector(".request-done summary").textContent, /^已完成/);
  assert.deepEqual(p.errors, []);
});
