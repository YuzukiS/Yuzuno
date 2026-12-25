import "./jsdom-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { JSDOM, VirtualConsole } from "jsdom";

// YN-289 A: a card's new issue on Home's main page, between Needs you and the projects. The real Home and report page,
// with a stand-in Core that answers Home's read, the refreshes' list (each card's `issue`) and the receipts it is sent.
// Synthetic data only; no Core, browser or web/dist writes. The design's acceptance numbers (r3 §8) are named.
const root = fileURLToPath(new URL("../", import.meta.url));
const cache = path.join(root, "node_modules/.cache");
await mkdir(cache, { recursive: true });
const fixture = await mkdtemp(path.join(cache, "home-issue-"));
let bundle;
try {
  const entry = path.join(fixture, "entry.tsx");
  await writeFile(
    entry,
    `import React from 'react';
import {createRoot} from 'react-dom/client';
import {Home} from ${JSON.stringify(path.join(root, "src/home/Home.tsx"))};
import {MessageLinks, reportLinkHref} from ${JSON.stringify(path.join(root, "src/deep-link.ts"))};
const root=createRoot(document.getElementById('root'));
const links={href:()=>null,open:()=>{},reportHref:(link)=>reportLinkHref('https://issue.test/',{workspaceId:'ws-1',...link}),openReport:()=>{}};
function Shell({revision,refreshRevision}){
  const [project,setProject]=React.useState(window.startProject??null);
  return <MessageLinks.Provider value={links}><Home workspaceId="ws-1" revision={revision} refreshRevision={refreshRevision} jobsRevision={0} agents={[]} projects={[]} readOnly={false}
    onNavigate={()=>{}} onChanged={()=>{}} onNeedsYou={(items)=>{window.needsYou=items.length;}} visit={0}
    project={project} onOpenProject={(id)=>setProject(id)} onCloseProject={()=>setProject(null)}/></MessageLinks.Provider>;
}
window.renderHome=({revision=0,refreshRevision=0}={})=>root.render(<Shell revision={revision} refreshRevision={refreshRevision}/>);`,
  );
  const result = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [react()],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: { write: false, lib: { entry, name: "HomeIssue", formats: ["iife"] } },
  });
  bundle = (Array.isArray(result) ? result[0] : result).output.find((item) => item.type === "chunk").code;
} finally {
  await rm(fixture, { recursive: true, force: true });
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(read, description, ms = 3000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await tick(15);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

const KEY = "digest/weekly";
const owner = { agentId: "a", name: "Mori", state: "active" };
const body = (text, edition) => ({ root: "body", elements: {
  body: { type: "BriefBody", props: { summary: { lead: "lead", ...(edition ? { edition } : {}) } }, children: ["lead", "more"] },
  lead: { type: "Markdown", props: { text } },
  more: { type: "Markdown", props: { text: "The rest of the synthetic issue." } },
} });
// A body no part of the page can draw (its Sources carry a prop the contract has not): never shown whole.
const unreadable = { root: "body", elements: {
  body: { type: "BriefBody", props: {}, children: ["links"] },
  links: { type: "Sources", props: { items: [{ id: "s1", label: "Spec", href: "https://example.test/spec" }], note: "older" } },
} };
const refreshView = { version: 2, cadence: { every: "week", days: [1], at: "09:00" }, zone: "local", utcOffset: "+00:00",
  instruction: "Write this week's synthetic issue.", enabled: true, pausedReason: null, weeklyRuns: 1, nextAt: "2027-01-04T09:00:00Z",
  lastSlot: "2026-12-28T09:00:00Z", run: { slot: "2026-12-28T09:00:00Z", missed: 0, state: "refreshed" }, recent: [], failures: 0,
  waiting: null, versions: 4, createdAt: "2026-12-01T00:00:00Z", createdBy: "a", updatedAt: "2026-12-28T09:05:00Z" };
const weekly = (version, text, edition, extra = {}) => ({ id: 7, key: KEY, kind: "report", title: "AI weekly · Code", version, owner,
  updatedAt: "2026-12-28T09:05:00Z", updatedTurnId: null, body: body(text, edition), attachments: [], refs: {}, seen: null, history: false,
  refresh: refreshView, ...extra });
const issueOf = (extra = {}) => ({ id: "2026-12-28", title: "Agents that listen while they work", version: 5, live: true, read: false,
  cardTitle: "AI weekly · Code", cover: null, lead: "Dec 28 issue: what changed this week.", past: 4, ...extra });

/** A stand-in Core: Home's read of one Project with the weekly, the refreshes' list with its `issue`, the past issues
 * by version, and the opened receipts, which read the issue as Core does when its live version is published. */
function core(state) {
  state.opened ??= {};
  const panel = () => ({
    project: { id: "p1", name: "Code" },
    agents: { working: 0, idle: 0, waiting: 0, error: 0, offline: 0, total: 0 },
    errors: [], pending: [], jobs: [], missing: [], unseen: 1,
    brief: { version: 3, history: [], sections: [{ ...state.live, opened: state.opened[state.live.id] ?? null }] },
  });
  const item = () => ({ projectId: "p1", projectName: "Code", identity: 7, key: KEY, title: "AI weekly · Code", live: true, ...refreshView,
    ...(state.issue === undefined ? {} : { issue: state.issue }) });
  return {
    read: () => ({ generatedAt: "2026-12-28T10:00:00Z", order: ["p1"], needsYou: [], projects: [panel()] }),
    refreshes: () => ({ limits: { version: 1, minHours: 1, maxActive: 10, pauseAfterFailures: 3, ranges: {} },
      total: { cards: 1, active: 1, weeklyRuns: 1 }, items: [item()] }),
    version: (version) => state.past?.[version] ?? new Error("version_not_found: This card has no such version kept now."),
    open(receipt) {
      const live = state.live;
      if (receipt.sectionId !== live.id || receipt.version !== live.version) return new Error("version_changed: not live.");
      state.opened[live.id] = { version: live.version, at: "2026-12-28T10:01:00Z" };
      const published = live.body.elements.body.props.summary?.edition?.state === "published";
      const issueRead = published && !!state.issue && !state.issue.read;
      if (issueRead) state.issue = { ...state.issue, read: true };
      return { projectId: "p1", sectionId: live.id, key: live.key, version: live.version, at: "2026-12-28T10:01:00Z", recorded: true, issueRead };
    },
  };
}

function mount(state, { visible = true, storage = {}, project = null } = {}) {
  const fake = core(state);
  const errors = [];
  const requests = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error.message));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "https://issue.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole,
  });
  const { window } = dom;
  for (const [key, value] of Object.entries(storage)) window.localStorage.setItem(key, value);
  window.matchMedia = (query) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} });
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.HTMLElement.prototype.scrollIntoView = function () {};
  window.HTMLElement.prototype.scrollTo = function () {};
  let shown = visible;
  Object.defineProperty(window.document, "visibilityState", { configurable: true, get: () => (shown ? "visible" : "hidden") });
  window.fetch = async (url, init = {}) => {
    const method = init.method || "GET";
    const where = String(url);
    requests.push({ url: where, method, body: init.body ? JSON.parse(init.body) : null });
    let answer;
    if (where === "/api/home") answer = fake.read();
    else if (where === "/api/brief-refreshes") answer = fake.refreshes();
    else if (where.endsWith("/brief/opened")) answer = fake.open(JSON.parse(init.body));
    else if (/\/refreshes\/7\/versions\/\d+$/.test(where)) answer = fake.version(Number(where.split("/").pop()));
    else if (where.endsWith("/refreshes/7/versions")) answer = { projectId: "p1", identity: 7, key: KEY, versions: state.versions ?? [] };
    else if (where === "/api/machine-load") answer = { at: "2026-12-28T10:00:00Z", cpu: { cores: 4, totalPct: 0, jobsPct: 0, agentsPct: 0, otherPct: 0 },
      memory: { totalMiB: 4096, usedMiB: 0, availableMiB: 4096, jobsMiB: 0, agentsMiB: 0 }, gpus: null, jobs: [] };
    else answer = { repositories: [], links: [] };
    if (answer instanceof Error) {
      const refused = { error: answer.message };
      return { ok: false, status: 404, json: async () => refused, text: async () => JSON.stringify(refused) };
    }
    return { ok: true, status: 200, json: async () => structuredClone(answer), text: async () => JSON.stringify(answer) };
  };
  window.eval(bundle);
  window.startProject = project;
  const document = window.document;
  return {
    window, document, errors, requests,
    strip: () => document.querySelector(".home-issue"),
    page: () => document.querySelector(".home-report"),
    receipts: () => requests.filter((r) => r.method === "POST" && r.url.endsWith("/brief/opened")),
    button: (label) => [...(document.querySelector(".home-issue")?.querySelectorAll("button") ?? [])].find((b) => b.textContent.trim() === label),
    setVisible(value) {
      shown = value;
      document.dispatchEvent(new window.Event("visibilitychange"));
    },
    close: () => window.close(),
  };
}
async function openHome(state, options = {}) {
  const p = mount(state, options);
  p.window.renderHome();
  await until(() => p.document.querySelector(options.project ? ".project-home" : ".home-layout [data-project-row]"), "Home read");
  await tick(60);
  return p;
}
const published = (id) => ({ id, state: "published", title: "Agents that listen while they work" });
const fresh = (extra = {}) => ({ live: weekly(5, "Dec 28 issue: what changed this week.", published("2026-12-28")), issue: issueOf(), ...extra });

test("§8 #1: the newest unread issue shows once between Needs you and the projects, and nothing else counts it", async (t) => {
  const state = fresh({ issue: issueOf({ cover: "cover.png" }) });
  const p = await openHome(state);
  t.after(p.close);
  const strip = await until(p.strip, "the strip");
  const layout = p.document.querySelector(".home-layout");
  assert.ok(layout.classList.contains("has-issues"));
  assert.deepEqual([...layout.children].map((el) => el.className.split(" ")[0]).slice(0, 3), ["home-needs-area", "home-issues", "home-projects"]);
  assert.equal(p.document.querySelectorAll(".home-issue").length, 1, "one row for the card");
  assert.equal(strip.getAttribute("aria-label"), "New issue: AI weekly Dec 28 issue");
  assert.equal(strip.querySelector(".home-issue-kicker").textContent.replace(/\s+/g, " ").trim(), "AI weekly · Dec 28 issue · New");
  assert.equal(strip.querySelector(".home-issue-headline").textContent, "Agents that listen while they work");
  assert.equal(strip.querySelector(".home-issue-lead").textContent, "Dec 28 issue: what changed this week.");
  assert.equal(strip.querySelector("img.home-issue-cover").getAttribute("src"), "/api/projects/p1/brief/attachments/digest%2Fweekly/cover.png?version=5");
  assert.deepEqual([...strip.querySelectorAll("button")].map((b) => b.textContent.trim()), ["Read this issue", "Later", "Past issues"]);
  assert.equal(p.window.needsYou, 0, "Needs you counts nothing new");
  assert.equal(p.receipts().length, 0, "showing it sends nothing");
  assert.ok(!strip.contains(p.document.activeElement), "it takes no focus");
  assert.deepEqual(p.errors, []);
});

test("§8 #1, #5: Read this issue opens that very version; the strip leaves only once Core has it read", async (t) => {
  const state = fresh();
  const p = await openHome(state);
  t.after(p.close);
  await until(p.strip, "the strip");
  p.button("Read this issue").click();
  const page = await until(() => p.page()?.querySelector(".report-head h1") && p.page(), "the issue's page");
  assert.match(page.textContent, /Dec 28 issue: what changed this week\./);
  await until(() => p.receipts().length === 1, "the receipt once drawn whole");
  assert.deepEqual(p.receipts()[0].body, { workspaceId: "ws-1", sectionId: 7, key: KEY, version: 5 });
  assert.ok(p.strip(), "not hidden on the press: Home has not read Core again");
  page.querySelector(".report-back").click();
  await until(() => !p.page() && !p.document.querySelector(".home-view")?.hasAttribute("inert"), "back on Home, in reach");
  // Core's change reaches Home (a Brief event): the next read has it read.
  p.window.renderHome({ refreshRevision: 1 });
  await until(() => !p.strip(), "the strip gone after the next read");
  assert.ok(!p.document.querySelector(".home-layout").classList.contains("has-issues"), "Home laid out as before");
});

test("§8 #5: a page that does not draw whole, or one in the background, sends no receipt and keeps the strip", async (t) => {
  const state = fresh({ live: weekly(5, "", published("2026-12-28"), { body: unreadable }) });
  const p = await openHome(state);
  t.after(p.close);
  p.button("Read this issue").click();
  const page = await until(() => p.page()?.querySelector(".report-head h1") && p.page(), "the page");
  await tick(200);
  assert.equal(p.receipts().length, 0, "a block that cannot draw: no receipt");
  page.querySelector(".report-back").click();
  await until(() => !p.page() && !p.document.querySelector(".home-view")?.hasAttribute("inert"), "back on Home, in reach");
  p.window.renderHome({ refreshRevision: 1 });
  await tick(80);
  assert.ok(p.strip(), "still there");

  const hidden = await openHome(fresh(), { visible: false });
  t.after(hidden.close);
  hidden.button("Read this issue").click();
  await until(() => hidden.page()?.querySelector(".report-head h1"), "the page");
  await tick(200);
  assert.equal(hidden.receipts().length, 0, "not while the page is in the background");
  hidden.setVisible(true);
  await until(() => hidden.receipts().length === 1, "sent once it is seen");
});

test("§8 #11, R3: Later folds it to one line on this device; the next issue starts unfolded", async (t) => {
  const state = fresh();
  const p = await openHome(state);
  t.after(p.close);
  p.button("Later").click();
  const slim = await until(() => p.document.querySelector(".home-issue.is-slim"), "one line");
  assert.equal(slim.querySelector(".home-issue-line").textContent.replace(/\s+/g, " ").trim(),
    "AI weekly · Dec 28 issue unread · Agents that listen while they work");
  // What a narrow line shortens to an ellipsis (the name, the headline) stays whole in its text above and the row's
  // label; the app's tip, not a native title, shows it while cut (home-issue-lab.mjs measures that in a browser).
  assert.equal(slim.querySelector(".home-issue-line").hasAttribute("title"), false);
  assert.equal(slim.getAttribute("aria-label"), "New issue: AI weekly Dec 28 issue");
  assert.deepEqual([...slim.querySelectorAll("button")].map((b) => b.textContent.trim()), ["Read this issue"]);
  assert.equal(p.document.activeElement, slim.querySelector("button"), "Later's focus goes to Read, never lost");
  assert.equal(p.window.localStorage.getItem("yuzuno.issueNotices"), JSON.stringify(["p1/7/2026-12-28"]));
  assert.equal(p.receipts().length, 0, "Later reads nothing");
  // A revision of the same issue (its title edited): still folded.
  state.issue = issueOf({ version: 6, title: "Agents that listen while they work (fixed)" });
  p.window.renderHome({ refreshRevision: 1 });
  await until(() => p.document.querySelector(".home-issue.is-slim .home-issue-headline")?.textContent.includes("(fixed)"), "the revised words");
  // The card's next issue: unfolded, and the old fold forgotten.
  state.issue = issueOf({ id: "2027-01-04", version: 7, past: 6 });
  p.window.renderHome({ refreshRevision: 2 });
  await until(() => p.strip() && !p.strip().classList.contains("is-slim") && p.strip().textContent.includes("Jan 4 issue"), "the next issue, unfolded");
  assert.equal(p.window.localStorage.getItem("yuzuno.issueNotices"), null);

  // Another page on this device keeps the fold.
  const again = await openHome(fresh(), { storage: { "yuzuno.issueNotices": JSON.stringify(["p1/7/2026-12-28"]) } });
  t.after(again.close);
  await until(() => again.document.querySelector(".home-issue.is-slim"), "folded on this device");
});

test("§8 #4, #7: Past issues opens the newest earlier issue read only, and reads nothing", async (t) => {
  const state = fresh({ past: { 4: { ...weekly(4, "Dec 21 issue, as it was.", published("2026-12-21")), history: true, historyReason: "refreshed" } } });
  const p = await openHome(state);
  t.after(p.close);
  p.button("Past issues").click();
  const page = await until(() => p.page()?.textContent.includes("Dec 21 issue, as it was.") && p.page(), "the past issue");
  assert.ok(p.requests.some((r) => r.url === "/api/projects/p1/brief/refreshes/7/versions/4"));
  await tick(200);
  assert.equal(p.receipts().length, 0, "a past issue is never recorded");
  page.querySelector(".report-back").click();
  await until(() => !p.page() && !p.document.querySelector(".home-view")?.hasAttribute("inert"), "back on Home, in reach");
  p.window.renderHome({ refreshRevision: 1 });
  await tick(80);
  assert.ok(p.strip() && !p.strip().classList.contains("is-slim"), "this issue is still new");
  // Only the newest issue is ever given, with no count of others.
  assert.doesNotMatch(p.strip().textContent, /\d+ more|unread/);
});

test("§8 #3: with a draft in the live place, Read opens the issue history keeps, never the draft", async (t) => {
  const state = fresh({
    live: weekly(6, "Draft of the next issue.", { id: "2027-01-04", state: "editing" }),
    issue: issueOf({ live: false }),
    past: { 5: { ...weekly(5, "Dec 28 issue: what changed this week.", published("2026-12-28")), history: true, historyReason: "refreshed" } },
  });
  const p = await openHome(state);
  t.after(p.close);
  p.button("Read this issue").click();
  await until(() => p.page()?.textContent.includes("Dec 28 issue: what changed this week."), "the kept issue");
  assert.ok(p.requests.some((r) => r.url === "/api/projects/p1/brief/refreshes/7/versions/5"));
  await tick(200);
  assert.equal(p.receipts().length, 0, "neither the draft nor the kept issue is recorded");
});

test("§8 #10: no strip for an issue read, a card without one, a Core before issues, or on a Project's page", async (t) => {
  for (const [what, issue] of [["read", issueOf({ read: true })], ["no edition", null], ["an older Core", undefined]]) {
    const p = await openHome(fresh({ issue }));
    t.after(p.close);
    await tick(60);
    assert.equal(p.strip(), null, what);
    assert.ok(!p.document.querySelector(".home-layout").classList.contains("has-issues"), what);
  }
  const page = await openHome(fresh(), { project: "p1" });
  t.after(page.close);
  // A Project's page reads the same list for its schedules (ProjectSchedules, as before), never for a strip.
  assert.equal(page.strip(), null, "only the main page");
  assert.equal(page.document.querySelector(".home-issues"), null, "only the main page");
});

test("names, dates and the issues given, from the card alone", async () => {
  const notices = await import("../src/issue-notices.ts");
  assert.equal(notices.issueDate("2026-12-28", "zh-Hans"), "12 月 28 日刊");
  assert.equal(notices.issueDate("2026-12-28", "en"), "Dec 28 issue");
  assert.equal(notices.issueDate("2027-01-04", "en"), "Jan 4 issue");
  assert.equal(notices.issueDate("w52", "zh-Hans"), "w52 期");
  assert.equal(notices.issueDate("2026-13-01", "en"), "Issue 2026-13-01");
  assert.equal(notices.issueName("AI / Agent 技术周报 · yuzuno-next", "yuzuno-next", "k"), "AI / Agent 技术周报");
  assert.equal(notices.issueName("Weekly", "Code", "k"), "Weekly");
  assert.equal(notices.issueName(" · Code", "Code", "digest/weekly"), "· Code", "never an empty name");
  assert.equal(notices.issueName(null, "Code", "digest/weekly"), "digest/weekly");
  const item = (projectId, identity, issue) => ({ projectId, projectName: "Code", identity, key: `k${identity}`, title: "T · Code", issue });
  const given = notices.unreadIssues([item("p1", 1, issueOf()), item("p1", 2, issueOf({ read: true })), item("p2", 3, null), item("p2", 4, undefined),
    item("p2", 5, issueOf({ id: "w1", cardTitle: null })), item("p3", 6, issueOf({ id: "w2", pending: true }))]);
  // An issue asking for a check or a decision (R-107 §2.7) is Needs you's alone.
  assert.deepEqual(given.map((n) => [n.laterKey, n.name]), [["p1/1/2026-12-28", "AI weekly"], ["p2/5/w1", "T"]]);
});
