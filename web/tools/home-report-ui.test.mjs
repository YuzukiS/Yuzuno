import "./jsdom-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { JSDOM, VirtualConsole } from "jsdom";
import { composerText, setComposerText } from "./composer-driver.mjs";
import { checkBriefSection } from "../src/intelligent-ui/brief-contract.ts";
import { doseStudy, fixtureFiles } from "./research-fixtures.mjs";
import { unfoldBlocks } from "./request-blocks-driver.mjs";

// T-18: a section's report, a page over Home. The real Home, with Core
// answered here and the app's links stood in for. Synthetic data only; no
// Core, browser or web/dist writes.
const root = fileURLToPath(new URL("../", import.meta.url));
const cache = path.join(root, "node_modules/.cache");
await mkdir(cache, { recursive: true });
const fixture = await mkdtemp(path.join(cache, "home-report-"));
let bundle;
try {
  const entry = path.join(fixture, "entry.tsx");
  await writeFile(
    entry,
    `import React from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {Home} from ${JSON.stringify(path.join(root, "src/home/Home.tsx"))};
import {MessageLinks, reportLinkHref} from ${JSON.stringify(path.join(root, "src/deep-link.ts"))};
const root=createRoot(document.getElementById('root'));
const links={href:()=>null,open:(link)=>window.actions.push(['open',link]),
  reportHref:(link)=>reportLinkHref('https://report.test/',{workspaceId:'ws-1',...link}),
  openReport:(link,from)=>window.actions.push(['report',link,from])};
// A Project's page, where its cards are (YN-86): p1's unless a test starts on the whole of Home (startProject null);
// opening one is recorded, and opens it as the app does, at the card named.
function Shell({report,revision,workspaceId,visit,arrival}){
  const [project,setProject]=React.useState(window.startProject===undefined?'p1':window.startProject);
  const [jump,setJump]=React.useState(null);
  return <MessageLinks.Provider value={links}><Home workspaceId={workspaceId} revision={revision} jobsRevision={0} agents={window.agents??[]} projects={[]} readOnly={false} onNavigate={()=>{}} onChanged={()=>{}} onBackToReply={(link)=>window.actions.push(['back',link])}
    project={project} jumpTo={jump} onCloseProject={()=>setProject(null)}
    onOpenProject={(id,key)=>{window.actions.push(['project',id,key]);setProject(id);setJump((j)=>({projectId:id,sectionKey:key,n:(j?.n??0)+1}));}}
    onOpenRequest={(id,n,follow,words,reply)=>{window.actions.push(['request',id,n,!!follow,reply??null]);setProject(id);setJump((j)=>({projectId:id,request:n,follow,words,reply,n:(j?.n??0)+1}));}}
    report={report} visit={visit} arrival={arrival}/></MessageLinks.Provider>;
}
const home=(report,revision,workspaceId,visit,arrival)=><Shell report={report} revision={revision} workspaceId={workspaceId} visit={visit} arrival={arrival}/>;
// visit: bumped on each explicit way to Home (App's goHome); arrival: a reply's Open on Home.
window.renderHome=(report=null,revision=0,workspaceId='ws-1',visit=0,arrival=null)=>root.render(home(report,revision,workspaceId,visit,arrival));
// Drawn before returning: what the first frame shows.
window.renderHomeNow=(report=null,revision=0,workspaceId='ws-1')=>flushSync(()=>root.render(home(report,revision,workspaceId,0,null)));`,
  );
  const result = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [react()],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: { write: false, lib: { entry, name: "HomeReport", formats: ["iife"] } },
  });
  bundle = (Array.isArray(result) ? result[0] : result).output.find((item) => item.type === "chunk").code;
} finally {
  await rm(fixture, { recursive: true, force: true });
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
// Closed: the page gone and Home in reach again. The page goes at the press (R-126 M-04); Home is inert until the
// report's entry has left (its Back's popstate), and only then are its address, its focus and where it returns settled.
const closed = (page) => !page.report() && !page.document.querySelector(".home-view")?.hasAttribute("inert");
async function until(read, description, ms = 3000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await tick(15);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

// Home, as Core reads it. Section `id` is Core's identity on Home: kept
// through edits, a resolve and a seen card written again; new for a key
// written anew. Versions only rise under a key.
const owner = { agentId: "a", name: "Mori", state: "active" };
const longText = Array.from({ length: 30 }, (_, i) => `Line ${i + 1} of the notes.`).join("\n\n");
// The author names the summary (conclusion, conditions, one figure) and the
// part that starts folded on the root (T-18 contract), by the blocks' ids.
const reportBody = (conclusion = "Model B lowers validation loss by 4% on the synthetic set.") => ({ root: "body", elements: {
  body: { type: "BriefBody", props: { summary: { lead: "answer", visual: "loss", conditions: "holds" }, details: ["method"] },
    children: ["answer", "holds", "loss", "method", "long", "evidence", "sources"] },
  answer: { type: "Markdown", props: { text: conclusion } },
  holds: { type: "Checklist", props: { items: [{ id: "def", text: "Scoring definition v2", done: true }, { id: "data", text: "Synthetic data, 100 items per arm", done: true }] } },
  loss: { type: "Metrics", props: { items: [{ label: "Validation loss", value: 0.412, previous: 0.429 }] } },
  method: { type: "Group", props: { title: "Method" }, children: ["method-text"] },
  "method-text": { type: "Markdown", props: { text: "Three seeds per arm, the same data order." } },
  long: { type: "Markdown", props: { text: longText } },
  evidence: { type: "Group", props: { title: "Evidence" }, children: ["results"] },
  results: { type: "Table", props: { id: "results", title: "Results", columns: [{ key: "model", label: "Model" }, { key: "loss", label: "Loss" }],
    rows: [{ id: "a", cells: { model: "A", loss: 0.429 }, sourceIds: ["run-a"] }, { id: "b", cells: { model: "B", loss: 0.412 }, sourceIds: ["run-b"] }] } },
  sources: { type: "Sources", props: { items: [{ id: "run-a", label: "Run A log", href: "https://example.test/run-a" }, { id: "run-b", label: "Run B log", href: "https://example.test/run-b" }] } },
} });
const section = (key, id, version, extra = {}) => ({ id, key, kind: "report", title: "Synthetic eval: model B vs A", version, owner,
  updatedAt: "2026-11-02T10:05:00Z", updatedTurnId: null, body: reportBody(), attachments: [], refs: {}, seen: null, history: false, ...extra });
const ask = section("paging", 10, 2, { kind: "ask", title: "Rows per page?", body: { root: "b", elements: { b: { type: "BriefBody", props: {}, children: [] } } },
  ask: { question: "How many rows per page?", reply: { options: [{ id: "fifty", label: "50" }], freeText: true }, state: "open" } });
// A lead's standing status, read and older than any report here: one more of the Project's cards under Other, which no
// card leads (R-70), so each test's own card is drawn as a card beside it.
const steady = { id: 90, key: "steady", kind: "status", title: "Standing note", version: 1, owner, updatedAt: "2026-11-01T09:00:00Z",
  updatedTurnId: null, body: { root: "s", elements: { s: { type: "BriefBody", props: {}, children: ["t"] }, t: { type: "Markdown", props: { text: "All steady." } } } },
  attachments: [], refs: {}, seen: { version: 1, at: "2026-11-01T10:00:00Z" }, history: false,
  status: { asOf: "2026-11-01T09:00:00Z", validFor: 31_536_000, stale: false } };
const homeData = (sections, history = []) => ({
  generatedAt: "2026-11-02T10:30:00Z", order: ["p1"], needsYou: [],
  projects: [{ project: { id: "p1", name: "atlas-notes" }, agents: { working: 0, idle: 0, waiting: 0, error: 0, offline: 0, total: 0 },
    // Something unseen, so the panel is open (a quiet one starts folded).
    errors: [], pending: [], jobs: [], unseen: 1, missing: [], brief: { version: 3, sections: [...sections, steady], history } }],
});
const machine = { at: "2026-11-02T10:30:00Z", cpu: { cores: 4, totalPct: 0, jobsPct: 0, agentsPct: 0, otherPct: 0 },
  memory: { totalMiB: 4096, usedMiB: 0, availableMiB: 4096, jobsMiB: 0, agentsMiB: 0 }, gpus: null, jobs: [] };
const linkTo = (version, extra = {}) => ({ workspaceId: "ws-1", projectId: "p1", key: "eval", version, sectionId: 7, ...extra });
const address = (version) => `#/report?w=ws-1&p=p1&k=eval&v=${version}&s=7`;
const back = { workspaceId: "ws-1", agentId: "a", turnId: "t1", itemId: "i-2" };

const REFUSED = Symbol("refused");
/** Core refusing a reply before anything is sent (project_brief/home.rs `ask_reply`), as `answer` gives it. */
const refusal = (error) => ({ [REFUSED]: 409, error, code: "message_not_submitted" });

function mount(read, answer = () => undefined) {
  const errors = [];
  const requests = [];
  const copied = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error.message));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "https://report.test/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole,
  });
  const { window } = dom;
  window.matchMedia = (query) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} });
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.HTMLElement.prototype.scrollIntoView = function () {};
  // jsdom has no element scrolling; a Project's page starts at its top (Home.tsx).
  window.HTMLElement.prototype.scrollTo = function () {};
  // The composer (CodeMirror) measures text ranges when it scrolls its caret into view; jsdom has no layout.
  window.Range.prototype.getClientRects ||= () => [];
  window.Range.prototype.getBoundingClientRect ||= () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 });
  Object.defineProperty(window.navigator, "clipboard", { value: { writeText: async (text) => { copied.push(text); } } });
  window.actions = [];
  window.fetch = async (url, init = {}) => {
    requests.push({ url: String(url), method: init.method || "GET", body: init.body ?? null, signal: init.signal });
    // Home's read may be held (a promise) or refused (an Error), as Core's can.
    const body = String(url) === "/api/home" ? await read() : String(url) === "/api/machine-load" ? machine : answer(String(url), init) ?? { repositories: [], links: [] };
    if (body instanceof Error) {
      const refused = { error: body.message };
      return { ok: false, status: 503, json: async () => refused, text: async () => JSON.stringify(refused) };
    }
    // Core's refusal as it sends one: an HTTP status with its body (`refusal` below).
    if (body?.[REFUSED]) {
      const { [REFUSED]: status, ...refused } = body;
      return { ok: false, status, json: async () => refused, text: async () => JSON.stringify(refused) };
    }
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  window.eval(bundle);
  const document = window.document;
  const report = () => document.querySelector(".home-report");
  const card = (key) => (unfoldBlocks(document), document.querySelector(`.home-view [data-section-key="${key}"]`));
  const button = (scope, label) => [...scope.querySelectorAll("button")].find((b) => b.textContent.trim() === label);
  const press = async (scope, label) => {
    const found = button(scope, label);
    assert.ok(found, `no button ${label}`);
    found.click();
    await tick();
    return found;
  };
  return { window, document, errors, requests, copied, report, card, button, press, close: () => window.close() };
}
// agents: the Agents open in the Workspace, whom a reply may go to (none unless a test sends one).
async function openHome(read, incoming = null, answer, project = "p1", agents = []) {
  const page = mount(read, answer);
  page.window.startProject = project;
  page.window.agents = agents;
  page.window.renderHome(incoming);
  await until(() => page.document.querySelector(".project-home, .home-layout"), "Home read");
  // A Project's page draws its cards once its requests are read (YN-212): wait a moment for them, as a reader would.
  // An open Ask is drawn up front from the first render (W5; the Project's own in Needs you, R-27), so it does not say
  // the requests were read.
  const drawn = () => [...page.document.querySelectorAll(".project-home [data-section-key]")].some((el) => !el.closest(".request-block-asks, .project-ask"));
  for (let i = 0; i < 50 && page.document.querySelector(".project-home") && !drawn(); i++)
    await tick(20);
  await tick(40);
  return page;
}
const notice = (page) => page.report()?.querySelector(".report-notice p")?.textContent ?? null;
const flow = (page) => [...page.report().querySelectorAll(".report-main > .report-block")].map((b) => b.id.replace("report-block-", ""));
const once = (page, text) => page.report().textContent.split(text).length - 1;

test("a compact Home report link reads its exact archived version and keeps it read-only when a newer entry exists", async (t) => {
  const snapshot = homeData([]);
  snapshot.projects[0].brief.historyCount = 539;
  const archived = section("eval", 7, 3, { history: true, historyReason: "seen" });
  const index = { ...archived, bodyOmitted: true, body: undefined, attachments: undefined, refs: undefined };
  const page = await openHome(() => snapshot, { link: linkTo(3), back: null, fromAddress: true, n: 1 }, (url) => {
    const path = new URL(url, "https://report.test/");
    if (path.pathname.endsWith("/history/page")) {
      assert.equal(path.searchParams.get("key"), "eval");
      const rows = path.searchParams.get("version") === "3" ? [index] : [{ ...index, version: 4 }];
      return { entries: rows, nextCursor: null };
    }
    if (path.pathname.endsWith("/brief/history")) {
      assert.equal(path.searchParams.get("entries"), "7:3");
      return { entries: [archived], missing: [] };
    }
  }, null);
  t.after(page.close);
  await until(() => page.report()?.querySelector(".report-lead"), "the linked version's body");
  assert.match(notice(page), /marked this report seen/);
  assert.match(page.report().querySelector(".report-meta").textContent, /version 3/);
  assert.equal(page.button(page.report(), "Reply"), undefined);
  assert.equal(page.requests.filter((r) => r.url.endsWith("/opened") || r.url.endsWith("/seen")).length, 0);
  assert.deepEqual(page.errors, []);
});

test("a compact Home resolves a reply by its original section identity when its key is reused", async (t) => {
  const snapshot = homeData([section("eval", 41, 8)]);
  snapshot.projects[0].brief.historyCount = 539;
  const page = await openHome(() => snapshot, null, (url) => {
    const path = new URL(url, "https://report.test/");
    if (path.pathname.endsWith("/history/page")) {
      assert.equal(path.searchParams.get("sectionId"), "7");
      assert.equal(path.searchParams.get("limit"), "1");
      return { entries: [section("eval", 7, 4, { history: true, historyReason: "archived" })], nextCursor: null };
    }
  }, null);
  t.after(page.close);
  page.window.renderHome(null, 0, "ws-1", 1, { origin: linkTo(3), back, n: 1 });
  await until(() => page.document.querySelector(".home-reply-arrival")?.textContent.includes("archived"), "the original identity's archive status");
  assert.deepEqual(page.errors, []);
});

test("a card opens its report as a page over Home: the summary its author named first, each block once, then the rest in order", async (t) => {
  const page = await openHome(() => homeData([section("eval", 7, 3), ask]));
  t.after(page.close);
  // An Ask keeps its quick reply on Home and has no report.
  assert.equal(page.card("paging").querySelector(".home-report-open"), null);
  const opener = page.card("eval").querySelector(".home-report-open");
  assert.equal(opener.textContent.trim(), "Open report");
  const before = page.window.history.length;
  opener.click();
  const report = await until(page.report, "the report");
  // Home stays mounted below, laid out but out of reach.
  const view = page.document.querySelector(".home-view");
  assert.ok(view.hasAttribute("inert") && view.classList.contains("is-under-report"));
  assert.ok(page.card("eval"), "the card is still there");
  // One history entry of its own, with the report's link in the address.
  assert.equal(page.window.history.length, before + 1);
  assert.equal(typeof page.window.history.state?.yuzunoReport, "number");
  assert.equal(page.window.location.hash, address(3));
  const heading = report.querySelector(".report-head h1");
  assert.equal(heading.textContent, "Synthetic eval: model B vs A");
  assert.equal(page.document.activeElement, heading, "the title takes focus");
  assert.match(report.querySelector(".report-meta").textContent, /Mori.*version 3/);
  assert.match(report.querySelector(".report-crumb").textContent, /atlas-notes.*Report.*Synthetic eval/);
  // The summary, as named: the conclusion, what it holds under (whole), the figure.
  assert.equal(report.querySelector(".report-lead").textContent.trim(), "Model B lowers validation loss by 4% on the synthetic set.");
  assert.match(report.querySelector(".report-conditions").textContent, /Conditions.*Scoring definition v2.*Synthetic data, 100 items per arm/);
  assert.match(report.querySelector(".report-hero").textContent, /Validation loss.*0\.412/);
  // Each block once; the rest in the author's order; sources beside the body, not in it.
  for (const text of ["Model B lowers validation loss", "Scoring definition v2", "Validation loss"]) assert.equal(once(page, text), 1, text);
  assert.deepEqual(flow(page), ["method", "long", "evidence"]);
  assert.ok(report.querySelector(".report-rail #report-block-sources"));
  assert.equal(report.querySelector(".report-main #report-block-sources"), null);
  // Nothing folds but what the author named: long text whole, the method folded under its title.
  assert.equal(report.querySelector("#report-block-long .report-detail-toggle"), null);
  assert.match(report.querySelector("#report-block-long").textContent, /Line 30 of the notes\./);
  const method = report.querySelector("#report-block-method");
  const toggle = method.querySelector(".report-detail-toggle");
  assert.equal(toggle.textContent, "Method");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.ok(method.querySelector(".report-detail-body").hasAttribute("inert"), "a folded preview is not reached");
  toggle.click();
  await tick();
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.ok(!method.querySelector(".report-detail-body").hasAttribute("inert"));
  // The outline and figures: titled parts in the rail, and as Contents with the sources.
  const outline = (selector) => [...report.querySelectorAll(`${selector} .report-outline button`)].map((b) => b.textContent);
  assert.deepEqual(outline("nav.report-rail-part"), ["Method", "Evidence"]);
  assert.deepEqual(outline(".report-contents"), ["Method", "Evidence", "Sources & attachments"]);
  assert.deepEqual([...report.querySelectorAll(".report-figures button")].map((b) => b.textContent), ["Results2 rows"]);
  // Jumping in the outline adds no history entry.
  const length = page.window.history.length;
  report.querySelector(".report-contents .report-outline button").click();
  await tick();
  assert.equal(page.window.history.length, length);
  assert.equal(page.window.location.hash, address(3));
  assert.deepEqual(page.errors, []);
});

test("the fixture is a section the contract accepts, and its card shows the named conclusion with its conditions and figure, and no other block", async (t) => {
  // The body this page reads is one Core takes (brief-contract.ts), summary and details included.
  const checked = checkBriefSection({ key: "eval", kind: "report", title: "Synthetic eval: model B vs A", body: reportBody() });
  assert.deepEqual(checked.body.elements.body.props, { summary: { lead: "answer", visual: "loss", conditions: "holds" }, details: ["method"] });
  const page = await openHome(() => homeData([section("eval", 7, 3)]));
  t.after(page.close);
  const card = page.card("eval");
  assert.equal(card.querySelector(".home-summary-lead").textContent.trim(), "Model B lowers validation loss by 4% on the synthetic set.");
  const conditions = card.querySelector(".home-card-conditions");
  assert.equal(conditions.getAttribute("aria-label"), "Conditions");
  assert.deepEqual([...conditions.querySelectorAll(".home-card-condition-chips li")].map((li) => li.textContent), ["Scoring definition v2", "Synthetic data, 100 items per arm"]);
  // Two Metrics values make a small card: its figure as big numbers, no frame (T-18, Dev 7's v12).
  assert.equal(card.dataset.cardSize, "small");
  assert.ok(!card.querySelector(".home-card-frame"), "a small card has no frame");
  assert.match(card.querySelector(".home-card-numbers").textContent, /Validation loss.*0\.412/);
  // Nothing else of the body is on Home: the method, the notes and the table are read on the page.
  assert.doesNotMatch(card.textContent, /Three seeds per arm|Line 1 of the notes|Results/);
  assert.equal(card.querySelector(".home-fold"), null, "no fold: the body is read on its page");
  assert.deepEqual(page.errors, []);
});

test("Copy report is the card's own, and Copy link names the section and version shown", async (t) => {
  const page = await openHome(() => homeData([section("eval", 7, 3)]));
  t.after(page.close);
  await page.press(page.card("eval"), "Copy report");
  page.card("eval").querySelector(".home-report-open").click();
  const report = await until(page.report, "the report");
  await page.press(report.querySelector(".report-actions"), "Copy report");
  await page.press(report.querySelector(".report-actions"), "Copy link");
  await until(() => page.copied.length === 3, "three copies");
  assert.equal(page.copied[1], page.copied[0]);
  assert.match(page.copied[0], /Model B lowers validation loss/);
  assert.match(page.copied[0], /Line 30 of the notes\./, "the whole body, the folded part and the long text too");
  assert.equal(page.copied[2], `https://report.test/${address(3)}`);
  assert.deepEqual(page.errors, []);
});

test("Back, Escape and the browser's Back close the report, and focus returns to the card's button", async (t) => {
  const page = await openHome(() => homeData([section("eval", 7, 3)]));
  t.after(page.close);
  const opener = page.card("eval").querySelector(".home-report-open");
  const closes = [
    ["Back", (report) => report.querySelector(".report-back").click()],
    ["Escape", (report) => report.querySelector(".report-head h1").dispatchEvent(new page.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }))],
    ["browser Back", () => page.window.history.back()],
  ];
  for (const [how, close] of closes) {
    opener.click();
    const report = await until(page.report, `the report, before ${how}`);
    close(report);
    await until(() => closed(page), `the report closed by ${how}`);
    await tick();
    assert.equal(page.document.activeElement, opener, `${how}: focus is back on Open report`);
    assert.ok(page.card("eval").hasAttribute("data-report-return"), `${how}: the card says where the page returned`);
    assert.ok(!page.document.querySelector(".home-view").hasAttribute("inert"));
    assert.equal(page.window.history.state?.yuzunoReport, undefined, `${how}: the report's entry is left`);
    assert.equal(page.window.location.hash, "", `${how}: the address is Home's again`);
  }
  // Escape in a text field is the field's; a draft written there stays the card's.
  opener.click();
  const report = await until(page.report, "the report again");
  await page.press(report.querySelector(".report-actions"), "Reply");
  const field = await until(() => report.querySelector(".home-card-reply [data-composer-input]"), "the reply field");
  field.dispatchEvent(new page.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await tick();
  assert.ok(page.report(), "Escape in the reply field leaves the report open");
  // Nothing was marked seen by opening and closing: each opening of the live version it drew only says it was
  // opened (YN-86), that version and no other.
  const written = page.requests.filter((r) => r.method !== "GET" && !r.url.endsWith("/github_repositories"));
  assert.ok(written.length > 0 && written.every((r) => r.url === "/api/projects/p1/brief/opened"), JSON.stringify(written.map((r) => r.url)));
  assert.deepEqual(JSON.parse(written[0].body), { workspaceId: "ws-1", sectionId: 7, key: "eval", version: 3 });
  assert.deepEqual(page.errors, []);
});

test("a report link from a conversation opens the report over Home, and Back returns to that message", async (t) => {
  const page = await openHome(() => homeData([section("eval", 7, 3)]), { link: linkTo(3), back, fromAddress: false, n: 1 });
  t.after(page.close);
  const report = await until(() => page.report()?.querySelector(".report-head h1") && page.report(), "the report");
  const backButton = report.querySelector(".report-back");
  assert.equal(backButton.textContent.trim(), "Back to the message");
  backButton.click();
  await until(() => page.window.actions.some(([kind]) => kind === "back"), "Back to the message");
  assert.deepEqual(page.window.actions.find(([kind]) => kind === "back")[1], back);
  assert.equal(page.report(), null);
  assert.deepEqual(page.errors, []);
});

test("a link from the address takes its own history entry, and the page's Back stays in Yuzuno", async (t) => {
  const page = mount(() => homeData([section("eval", 7, 3)]));
  t.after(page.close);
  page.window.history.replaceState(null, "", `/${address(3)}`);
  const length = page.window.history.length;
  page.window.renderHome({ link: linkTo(3), back: null, fromAddress: true, n: 1 });
  const report = await until(() => page.report()?.querySelector(".report-head h1") && page.report(), "the report");
  assert.equal(page.window.history.length, length, "no entry added");
  assert.equal(page.window.location.hash, address(3));
  report.querySelector(".report-back").click();
  await until(() => closed(page), "closed");
  assert.equal(page.window.history.length, length);
  assert.equal(page.window.location.hash, "");
  assert.equal(page.window.location.href, "https://report.test/", "still this page");
  assert.deepEqual(page.errors, []);
});

test("only the very version linked is shown, live or in History; otherwise the versions there are are offered", async (t) => {
  // Not kept: said, the current version offered, and no body of another version under its link.
  let page = await openHome(() => homeData([section("eval", 7, 5, { body: reportBody("Model B lowers loss by 5%.") })]), { link: linkTo(3), back: null, fromAddress: false, n: 1 });
  let report = await until(page.report, "the report");
  assert.equal(notice(page), "Version 3 of this report is not on Home: Home keeps a report's newest version and the versions in its History.");
  assert.equal(report.querySelector(".report-article"), null);
  await page.press(report, "Open version 5 (current)");
  report = await until(() => page.report()?.querySelector(".report-article") && page.report(), "version 5");
  assert.equal(notice(page), null);
  assert.match(report.querySelector(".report-meta").textContent, /version 5/);
  assert.equal(report.querySelector(".report-lead").textContent.trim(), "Model B lowers loss by 5%.");
  assert.equal(page.window.location.hash, address(5));
  page.close();

  // Kept in History while a newer one is live: that very version, why it is there, and the newer one offered.
  page = await openHome(() => homeData([section("eval", 7, 5, { body: reportBody("Model B lowers loss by 5%.") })],
    [section("eval", 7, 3, { history: true, historyReason: "seen", seen: { version: 3 } })]), { link: linkTo(3), back: null, fromAddress: false, n: 1 });
  report = await until(page.report, "the report");
  assert.equal(notice(page), "You marked this report seen; it is in History. Version 5 is current.");
  assert.equal(report.querySelector(".report-lead").textContent.trim(), "Model B lowers validation loss by 4% on the synthetic set.");
  assert.equal(page.button(report, "Seen"), undefined);
  assert.equal(page.button(report, "Reply"), undefined);
  assert.ok(page.button(report, "Open version 5"));
  page.close();

  // YN-86 S2a: archived with its card's task, said so, never as removed by its author.
  page = await openHome(() => homeData([], [section("eval", 7, 3, { history: true, historyReason: "archived" })]), { link: linkTo(3), back: null, fromAddress: false, n: 1 });
  report = await until(page.report, "the report");
  assert.equal(notice(page), "Archived: the task of this report's card ended; it is in History.");
  page.close();

  // Only other versions kept: each offered by where it is.
  page = await openHome(() => homeData([], [section("eval", 7, 4, { history: true, historyReason: "resolved" })]), { link: linkTo(3), back: null, fromAddress: false, n: 1 });
  report = await until(page.report, "the report");
  assert.match(notice(page), /^Version 3 of this report is not on Home/);
  assert.ok(page.button(report, "Open version 4 (in History)"));
  page.close();

  // Another section under the key now: never shown as the one linked. Over the whole of Home, it shows its project's page.
  page = await openHome(() => homeData([section("eval", 8, 3)]), { link: linkTo(3), back: null, fromAddress: false, n: 1 }, undefined, null);
  report = await until(page.report, "the report");
  assert.match(notice(page), /^Home has no report it can tell is the one linked/);
  assert.equal(report.querySelector(".report-article"), null);
  await page.press(report, "Show the project on Home");
  await until(() => closed(page), "the report closed");
  await until(() => page.window.actions.some(([kind]) => kind === "project"), "the Project's page opened");
  assert.deepEqual(JSON.parse(JSON.stringify(page.window.actions.find(([kind]) => kind === "project"))), ["project", "p1", "eval"]);
  await until(() => page.document.querySelector('[data-project-home="p1"]'), "on the Project's page");
  page.close();

  // Its project is not on Home.
  page = await openHome(() => homeData([section("eval", 7, 3)]), { link: linkTo(3, { projectId: "p9" }), back: null, fromAddress: false, n: 1 });
  await until(page.report, "the report");
  assert.equal(notice(page), "This report's project is not on Home.");
  assert.equal(page.report().querySelector(".report-article"), null);
  page.close();
});

test("a version arriving while the report is read keeps the version on screen, never mixed, and offers the new one", async (t) => {
  let current = homeData([section("eval", 7, 3)]);
  const page = await openHome(() => current);
  t.after(page.close);
  page.card("eval").querySelector(".home-report-open").click();
  const report = await until(page.report, "the report");
  current = homeData([section("eval", 7, 4, { body: reportBody("Model B lowers loss by 6%.") })]);
  page.window.renderHome(null, 1);
  await until(() => notice(page), "the notice");
  assert.equal(notice(page), "You are reading version 3. Version 4 has arrived; parts of version 3 read from its files may no longer show.");
  assert.equal(report.querySelector(".report-lead").textContent.trim(), "Model B lowers validation loss by 4% on the synthetic set.");
  assert.equal(once(page, "Model B lowers loss by 6%."), 0, "nothing of version 4 under version 3");
  assert.match(report.querySelector(".report-meta").textContent, /version 3/);
  assert.equal(page.button(report, "Seen"), undefined);
  assert.equal(page.button(report, "Reply"), undefined);
  await page.press(report, "Open version 4");
  await until(() => page.report()?.querySelector(".report-lead")?.textContent.trim() === "Model B lowers loss by 6%.", "version 4");
  assert.equal(notice(page), null);
  assert.deepEqual(page.errors, []);
});

test("Seen on the report marks the version shown; Back then focuses its project's page, the card having moved to History", async (t) => {
  let current = homeData([section("eval", 7, 3)]);
  const page = await openHome(() => current);
  t.after(page.close);
  page.card("eval").querySelector(".home-report-open").click();
  const report = await until(page.report, "the report");
  // A reply being written on the page (T-174) stays through its Seen: the version
  // seen is still one a reply can refer to (T-18, Lead 2655).
  await page.press(report.querySelector(".report-actions"), "Reply");
  const field = await until(() => report.querySelector(".home-card-reply [data-composer-input]"), "the reply field");
  setComposerText(field, "Kept through Seen");
  await tick();
  current = homeData([], [section("eval", 7, 3, { history: true, historyReason: "seen", seen: { version: 3 } })]);
  await page.press(report.querySelector(".report-actions"), "Seen");
  const seen = await until(() => page.requests.find((r) => r.method === "POST" && r.url.endsWith("/seen")), "the seen request");
  assert.equal(seen.url, "/api/projects/p1/brief/seen");
  assert.deepEqual(JSON.parse(seen.body), { sections: [{ key: "eval", version: 3 }] });
  await until(() => notice(page) === "You marked this report seen; it is in History.", "the History note");
  assert.equal(report.querySelector(".home-card-reply [data-composer-input]") === field, true, "the same reply field");
  assert.equal(composerText(field), "Kept through Seen");
  assert.equal(page.button(report.querySelector(".report-actions"), "Reply")?.getAttribute("aria-expanded"), "true", "Reply stays, open");
  report.querySelector(".report-back").click();
  await until(() => closed(page), "closed");
  await tick();
  assert.equal(page.card("eval"), null, "the card left for History");
  const head = page.document.querySelector('[data-project-home="p1"] .project-home-head h1');
  assert.ok(page.document.activeElement === head, "focus falls back to its project's page");
  assert.deepEqual(page.errors, []);
});

test("a body that names no summary opens as written: nothing lifted or folded", async (t) => {
  const plain = section("plain", 12, 2, { body: { root: "b", elements: {
    b: { type: "BriefBody", props: {}, children: ["t", "chart", "more"] },
    t: { type: "Markdown", props: { text: "Only words here." } },
    chart: { type: "Metrics", props: { items: [{ label: "Runs", value: 3 }] } },
    more: { type: "Markdown", props: { text: longText } },
  } } });
  const page = await openHome(() => homeData([plain]));
  t.after(page.close);
  page.card("plain").querySelector(".home-report-open").click();
  const report = await until(() => page.report()?.querySelector(".report-head h1") && page.report(), "the plain report");
  assert.equal(report.querySelector(".report-lead"), null);
  assert.equal(report.querySelector(".report-hero"), null);
  assert.equal(report.querySelector(".report-conditions"), null);
  assert.deepEqual(flow(page), ["t", "chart", "more"]);
  assert.equal(report.querySelector(".report-detail"), null);
  assert.deepEqual(page.errors, []);
});

test("a report open in one Workspace is gone from the first frame of another, even under the same project, key, identity and version (T-18 R2)", async (t) => {
  let current = homeData([section("eval", 7, 3)]);
  const page = await openHome(() => current);
  t.after(page.close);
  page.card("eval").querySelector(".home-report-open").click();
  await until(() => page.report()?.querySelector(".report-lead"), "the report in ws-1");
  // Core at this address answers as ws-2 now; its first read is held.
  let answer;
  current = new Promise((resolve) => { answer = resolve; });
  page.window.renderHomeNow(null, 0, "ws-2");
  assert.equal(page.report(), null, "not drawn in the first frame of ws-2");
  assert.doesNotMatch(page.document.body.textContent, /Model B lowers validation loss/);
  assert.ok(!page.document.querySelector(".home-view").hasAttribute("inert"), "ws-2's Home is not held under it");
  // Its read brings a section with the very same project, key, identity and version.
  answer(homeData([section("eval", 7, 3, { body: reportBody("Workspace two's own conclusion.") })]));
  await until(() => page.card("eval"), "ws-2's card");
  await tick(40);
  assert.equal(page.report(), null, "never drawn over ws-2's own section");
  assert.doesNotMatch(page.document.body.textContent, /Model B lowers validation loss/);
  assert.equal(page.window.location.hash, "", "the report's address is left");
  assert.equal(page.window.history.state?.yuzunoReport, undefined);
  // Only ws-1's own report said it was opened there (YN-86); nothing was done in ws-2.
  assert.deepEqual(page.requests.filter((r) => r.method !== "GET" && !r.url.endsWith("/github_repositories")
    && !(r.url === "/api/projects/p1/brief/opened" && JSON.parse(r.body).workspaceId === "ws-1")), [], "nothing was done in ws-2");
  // Back on ws-1, nothing of that report comes back by itself.
  page.window.renderHomeNow(null, 0, "ws-1");
  assert.equal(page.report(), null);
  assert.deepEqual(page.errors, []);
});

test("a report link whose first read of Home fails says so with Try again, never Reading; a failed refresh keeps the last reading (T-18 R2)", async (t) => {
  let refuse = true;
  const page = mount(() => (refuse ? new Error("Core is restarting") : homeData([section("eval", 7, 3)])));
  t.after(page.close);
  page.window.renderHome({ link: linkTo(3), back: null, fromAddress: false, n: 1 });
  const failure = await until(() => page.report()?.querySelector('.report-notice[role="alert"]'), "the failure");
  assert.match(failure.textContent, /Home couldn't be read, so this report can't be shown yet: .*Core is restarting/);
  assert.equal(page.report().querySelector(".loading-state"), null, "not shown as reading");
  assert.equal(page.report().querySelector(".report-article"), null);
  refuse = false;
  await page.press(failure, "Try again");
  await until(() => page.report()?.querySelector(".report-lead"), "the report after Try again");
  assert.equal(page.report().querySelector('.report-notice[role="alert"]'), null);
  // A later read that fails keeps what was read, and says so.
  refuse = true;
  page.window.renderHome(null, 1);
  await until(() => notice(page) === "Home couldn't be read just now; this is the last reading.", "the last-reading note");
  assert.ok(page.report().querySelector(".report-lead"), "the report stays as read");
  refuse = false;
  await page.press(page.report().querySelector(".report-notice"), "Try again");
  await until(() => notice(page) === null, "read again");
  assert.deepEqual(page.errors, []);
});

// T-18 R3: an explicit way to Home (the toolbar, a notification, a Home link, a
// reply's Open on Home) bumps App's visit; a report open over Home closes as its
// Back closes it, and then goes nowhere else.
const homeIsInReach = (page) => {
  const view = page.document.querySelector(".home-view");
  return !view.hasAttribute("inert") && !view.classList.contains("is-under-report");
};

test("an explicit way to Home closes a report a card opened: its entry left, the address Home's, Home in reach; not back to the card, and it does not come back (T-18 R3)", async (t) => {
  const page = await openHome(() => homeData([section("eval", 7, 3), ask]));
  t.after(page.close);
  const before = page.window.history.length;
  page.card("eval").querySelector(".home-report-open").click();
  await until(page.report, "the report");
  assert.equal(page.window.history.length, before + 1);
  page.window.renderHome(null, 0, "ws-1", 1);
  await until(() => closed(page), "the report closed");
  assert.equal(page.window.location.hash, "", "no report in the address");
  assert.equal(page.window.history.state?.yuzunoReport, undefined, "no report entry under Home");
  assert.equal(page.window.history.length, before + 1, "its entry left, as its Back leaves it; none added");
  assert.ok(homeIsInReach(page), "Home in reach, no layer over it");
  assert.equal(page.card("eval").hasAttribute("data-report-return"), false, "not taken back to the card");
  assert.deepEqual(page.window.actions.filter(([kind]) => kind === "back"), []);
  // Drawn again, the same visit: nothing opens or closes.
  page.window.renderHome(null, 0, "ws-1", 1);
  await tick(60);
  assert.equal(page.report(), null);
  // A later visit with no report open changes nothing.
  page.window.renderHome(null, 0, "ws-1", 2);
  await tick(60);
  assert.equal(page.window.history.length, before + 1);
  assert.equal(page.window.location.href, "https://report.test/");
  assert.deepEqual(page.errors, []);
});

test("an explicit way to Home closes a report from the address or a message: its entry becomes Home's, not back to the message, and that link does not open it again (T-18 R3)", async (t) => {
  const page = mount(() => homeData([section("eval", 7, 3)]));
  t.after(page.close);
  page.window.history.replaceState(null, "", `/${address(3)}`);
  const length = page.window.history.length;
  const incoming = { link: linkTo(3), back, fromAddress: true, n: 1 };
  page.window.renderHome(incoming);
  await until(() => page.report()?.querySelector(".report-head h1"), "the report");
  page.window.renderHome(incoming, 0, "ws-1", 1);
  await until(() => closed(page), "the report closed");
  assert.equal(page.window.location.hash, "");
  assert.equal(page.window.location.href, "https://report.test/", "still this page");
  assert.equal(page.window.history.length, length, "the same entry, Home's again");
  assert.equal(page.window.history.state?.yuzunoReport, undefined);
  assert.ok(homeIsInReach(page));
  assert.deepEqual(page.window.actions.filter(([kind]) => kind === "back"), [], "the report's way back to its message is not taken");
  await tick(60);
  assert.equal(page.report(), null, "the link it came from does not open it again");
  assert.deepEqual(page.errors, []);
});

test("an explicit way to Home while the report's own Back is under way keeps Home: that Back does not go on to the message, and the browser goes back once (T-18 R3)", async (t) => {
  const page = mount(() => homeData([section("eval", 7, 3)]));
  t.after(page.close);
  const history = page.window.history;
  const goBack = history.back.bind(history);
  // The browser's Back, held: its popstate comes when the test lets it.
  let backs = 0;
  history.back = () => { backs += 1; };
  const incoming = { link: linkTo(3), back, fromAddress: false, n: 1 };
  page.window.renderHome(incoming);
  await until(() => page.report()?.querySelector(".report-head h1"), "the report, opened from a message");
  page.report().querySelector(".report-back").click();
  await tick();
  assert.equal(backs, 1, "the report's Back asked the browser to go back");
  // The page goes at the press, not at its entry's Back (R-126 M-04): without motion, unseen at once, drawn only to keep
  // the focus it held until the entry has left, and taking nothing in.
  assert.equal(page.report()?.dataset.leaving, "hidden", "closed as Back is pressed: unseen at once");
  assert.ok(page.document.querySelector(".home-view").hasAttribute("inert"), "Home in reach only once the entry has left");
  // Before its popstate, an explicit way to Home (the toolbar, a push).
  page.window.renderHome(incoming, 0, "ws-1", 1);
  await tick(40);
  assert.equal(backs, 1, "not a second Back");
  history.back = goBack;
  goBack();
  await until(() => page.window.location.hash === "", "the report's entry left");
  await tick(40);
  assert.equal(page.report(), null, "and it does not come back");
  assert.deepEqual(page.window.actions.filter(([kind]) => kind === "back"), [], "the latest way out, Home, holds: not on to the message");
  assert.equal(page.window.location.hash, "");
  assert.deepEqual(page.errors, []);
});

test("a reply's Open on Home while a report is open lands on its card once the report has gone (T-18 R3)", async (t) => {
  const page = await openHome(() => homeData([section("eval", 7, 3), ask]));
  t.after(page.close);
  page.card("eval").querySelector(".home-report-open").click();
  await until(page.report, "the report");
  const origin = { workspaceId: "ws-1", projectId: "p1", key: "eval", version: 3, sectionId: 7 };
  page.window.renderHome(null, 0, "ws-1", 1, { origin, back, n: 1 });
  await until(() => closed(page), "the report closed");
  await until(() => page.card("eval").hasAttribute("data-home-highlight"), "the arrival lands on its card");
  assert.equal(page.document.activeElement, page.card("eval"), "the card has focus, Home being in reach");
  assert.equal(page.card("eval").hasAttribute("data-report-return"), false);
  assert.deepEqual(page.window.actions.filter(([kind]) => kind === "back"), []);
  assert.deepEqual(page.errors, []);
});

// YN-230 (the lead's 12496): Home opened as usual shows an answered Ask closed; a reply's Open on Home, a way to that
// very answer, lands on its card with its answer record open (the answer as given, the options not chosen, then the
// Ask's explanation), the card focused.
test("a reply's Open on Home opens its answered Ask's record, the card focused; Home opened as usual shows it closed (YN-230)", async (t) => {
  const options = [{ id: "fifty", label: "50" }, { id: "hundred", label: "100" }];
  const answered = section("paging", 10, 2, { kind: "ask", title: "Rows per page?", updatedAt: "2026-11-02T10:00:00Z",
    body: { root: "b", elements: { b: { type: "BriefBody", props: {}, children: ["t"] }, t: { type: "Markdown", props: { text: "Fifty keeps one screen." } } } },
    ask: { question: "How many rows per page?", reply: { options, freeText: true }, state: "replied", repliedAt: "2026-11-02T10:10:00Z", replyText: "50",
      replySnapshot: { format: 1, projectName: "atlas-notes", sectionKind: "ask", title: "Rows per page?", question: "How many rows per page?",
        options, choice: options[0], text: null, form: null } } });
  const page = await openHome(() => homeData([answered]));
  t.after(page.close);
  const toggle = () => page.card("paging")?.querySelector(".home-answer-toggle");
  await until(toggle, "its answer card");
  assert.equal(toggle().getAttribute("aria-expanded"), "false", "Home opened as usual: closed");
  assert.equal(page.card("paging").querySelector(".home-answer-record"), null);
  const origin = { workspaceId: "ws-1", projectId: "p1", key: "paging", version: 2, sectionId: 10 };
  page.window.renderHome(null, 0, "ws-1", 1, { origin, back, n: 1 });
  await until(() => page.card("paging")?.hasAttribute("data-home-highlight"), "the arrival lands on its card");
  assert.equal(toggle().getAttribute("aria-expanded"), "true", "what the user went to: its record");
  assert.deepEqual([...page.card("paging").querySelectorAll(".home-answer-others li")].map((li) => li.textContent), ["–100"]);
  assert.match(page.card("paging").querySelector(".home-answer-body").textContent, /Fifty keeps one screen\./);
  assert.equal(page.document.activeElement, page.card("paging"), "the card has focus");
  assert.deepEqual(page.errors, []);
});

// YN-7 item 8: a card's conditions box is named by its Checklist's own title, and its open items come first, each
// group in the author's order, so a fold hides what is done first. (The fold and its count need layout: the browser
// check home-desk-cards-check.mjs.) The report page keeps the author's order under "Conditions".
test("a card's Checklist conditions take the Checklist's title, open items first, each group in the author's order (YN-7)", async (t) => {
  const body = reportBody();
  body.elements.holds = { type: "Checklist", props: { title: "Before the test run", items: [
    { id: "protocol", text: "Protocol written", done: true }, { id: "cache", text: "Unlabelled inputs cached", done: true },
    { id: "freeze", text: "Freeze the new method", done: false }, { id: "seeds", text: "Seeds fixed", done: true },
    { id: "register", text: "Register the run", done: false } ] } };
  checkBriefSection({ key: "gate", kind: "report", title: "Test gate", body });
  const page = await openHome(() => homeData([section("gate", 9, 1, { title: "Test gate", body })]));
  t.after(page.close);
  const box = page.card("gate").querySelector(".home-card-conditions");
  assert.equal(box.getAttribute("aria-label"), "Before the test run", "the box is named by the Checklist's title");
  assert.equal(box.querySelector(".home-card-conditions-label").textContent, "Before the test run");
  const chips = [...box.querySelectorAll(".home-card-condition-chips li")];
  assert.deepEqual(chips.map((li) => li.textContent), ["Freeze the new method", "Register the run", "Protocol written", "Unlabelled inputs cached", "Seeds fixed"],
    "open items first, each group in the author's order");
  assert.deepEqual(chips.map((li) => li.hasAttribute("data-done")), [false, false, true, true, true]);
  page.card("gate").querySelector(".home-report-open").click();
  const report = await until(page.report, "the report");
  assert.equal(report.querySelector(".report-conditions-label").textContent, "Conditions", "the page keeps its label");
  assert.deepEqual([...report.querySelectorAll(".report-conditions li")].map((li) => li.textContent.trim()),
    ["Protocol written", "Unlabelled inputs cached", "Freeze the new method", "Seeds fixed", "Register the run"], "and the author's order");
  assert.deepEqual(page.errors, []);
});

// YN-7 item 7: a research desk named as a wide card's visual draws its lead claim, with the author's status, and the
// interval of the row it leads with, each number read as the report page reads it; a small card names it in a line.
const deskWith = (size) => {
  const desk = doseStudy.body.elements.desk;
  const second = { id: "c2", title: "The low dose's effect is unclear", statement: "Its interval crosses zero under the v2 outcome.", status: "open", primary: "low-v2" };
  return { root: "body", elements: { ...doseStudy.body.elements,
    body: { type: "BriefBody", props: { summary: { lead: "lead", visual: "desk", size } }, children: ["lead", "desk"] },
    lead: { type: "Markdown", props: { text: "Against placebo, the high dose shortens recovery under the v2 outcome." } },
    desk: { ...desk, props: { ...desk.props, claims: [...desk.props.claims, second] } } } };
};
/** Core's research read of the desk, from the fixture files, as research.rs answers it. */
function deskRead(version) {
  const values = {};
  for (const plot of doseStudy.body.elements.desk.props.plots)
    for (const row of plot.rows)
      for (const [id, estimate] of [[row.id, row.estimate], ...(row.parts ?? []).map((part) => [part.id, part.estimate])])
        for (const field of ["value", "low", "high"]) {
          const number = estimate[field];
          if (!number || typeof number !== "object") continue;
          const found = number.pointer.split("/").slice(1).reduce((value, part) => value?.[part], fixtureFiles[number.from]);
          values[`${id}.${field}`] = typeof found === "number" ? { status: "read", value: found, from: number.from } : { status: "missing", from: number.from };
        }
  return { key: "dose", version, elementId: "desk", values, sources: {} };
}
test("a wide card's research desk shows its lead claim with the author's status and the interval it leads with, read as its page reads it (YN-7)", async (t) => {
  for (const size of ["wide", "small"]) checkBriefSection({ ...doseStudy, key: "dose", body: deskWith(size) });
  const page = await openHome(() => homeData([section("dose", 12, 3, { title: doseStudy.title, body: deskWith("wide") }),
    section("dose-small", 13, 3, { title: "Dose study, small", body: deskWith("small") })]), null,
  (url) => (url.startsWith("/api/projects/p1/brief/research/dose/desk?") ? deskRead(3) : undefined));
  t.after(page.close);
  const card = page.card("dose");
  assert.equal(card.dataset.cardSize, "wide");
  const desk = card.querySelector(".home-card-frame.kind-desk .research-card");
  assert.ok(desk, "drawn in the card's frame");
  assert.equal(desk.querySelector(".research-card-question").textContent, "Does the higher dose shorten recovery?");
  assert.equal(desk.querySelector(".research-status").textContent, "Holds under conditions (the author's reading)");
  assert.equal(desk.querySelector(".research-status").dataset.status, "conditional");
  assert.equal(desk.querySelector(".research-card-claim").textContent, "High dose shortens recovery");
  assert.equal(desk.querySelector(".research-card-plot-title").textContent, "Recovery time vs placebo (v2)");
  // The claim's primary row, its numbers from the snapshot as the page reads them; signed, the reference being 0.
  const value = await until(() => desk.querySelector('.research-row-value .research-origin[data-origin="read"]')?.closest(".research-row-value"), "the read numbers");
  assert.equal(desk.querySelector(".research-row-label").textContent, "High dose");
  assert.equal(value.querySelector("b").textContent, "−2.04");
  assert.equal(value.querySelector(".research-row-interval").textContent, " [−3.12, −0.96]");
  assert.equal(desk.querySelectorAll(".research-row").length, 1, "only the row the claim leads with");
  assert.equal(desk.querySelector(".research-card-more").textContent, "+1 claim · interactive on the report page");
  assert.equal(card.querySelector(".home-card-desk"), null, "not the question and counts alone");
  assert.equal(page.requests.filter((request) => request.url === "/api/projects/p1/brief/research/dose/desk?version=3").length, 1);
  // A small card names the desk in a line and reads nothing for it.
  const small = page.card("dose-small");
  assert.equal(small.dataset.cardSize, "small");
  assert.equal(small.querySelector(".research-card"), null);
  assert.ok(small.querySelector(".home-card-figure-note"), "a line naming it");
  assert.equal(page.requests.filter((request) => request.url.includes("/research/dose-small/")).length, 0);
  assert.ok(page.requests.every((request) => request.method === "GET" || request.url.endsWith("/github_repositories")), JSON.stringify(page.requests.map((r) => [r.method, r.url])));
  assert.deepEqual(page.errors, []);
});


test("YN-16 a report page's blocks share its variables, which are not its card's", async (t) => {
  // The summary's Group of inputs and a later part of the page are drawn apart; a switch in one shows a block in the other.
  const body = { root: "body", elements: {
    body: { type: "BriefBody", props: { summary: { lead: "lead", visual: "try", size: "wide" } }, children: ["lead", "try", "method"] },
    lead: { type: "Markdown", props: { text: "Scones scale with the guests." } },
    try: { type: "Group", props: {}, children: ["vegan"] },
    vegan: { type: "Switch", props: { name: "vegan", label: "Vegan", value: false } },
    method: { type: "Group", props: { title: "Method" }, children: ["butter", "oil"] },
    butter: { type: "Markdown", visible: { $state: "/vegan", not: true }, props: { text: "Rub in the butter." } },
    oil: { type: "Markdown", visible: { $state: "/vegan" }, props: { text: "Stir in the olive oil." } },
  } };
  const scones = section("eval", 7, 3, { title: "Scones", body });
  assert.ok(checkBriefSection({ key: scones.key, kind: scones.kind, title: scones.title, body }), "the contract accepts it");
  const page = await openHome(() => homeData([scones]));
  t.after(page.close);
  // The card's switch is the card's own: set on the card, the page still starts from the section's value.
  const card = page.card("eval");
  card.querySelector('[role="switch"]').click();
  await until(() => card.querySelector('[role="switch"]').getAttribute("aria-checked") === "true", "the card's switch");
  card.querySelector(".home-report-open").click();
  const report = await until(page.report, "the report");
  const toggle = report.querySelector('.report-hero [role="switch"]');
  assert.equal(toggle.getAttribute("aria-checked"), "false", "the page's own value");
  assert.match(report.querySelector("#report-block-method").textContent, /Rub in the butter/);
  toggle.click();
  await until(() => /Stir in the olive oil/.test(report.querySelector("#report-block-method").textContent), "a block of another part follows");
  assert.doesNotMatch(report.querySelector("#report-block-method").textContent, /butter/);
  // Home reads its project's linked repositories with a POST (home-api.ts); nothing else is sent.
  // Nothing is written but that the report was opened (YN-86).
  assert.deepEqual(page.requests.filter((request) => request.method !== "GET").map((request) => request.url)
    .filter((url) => url !== "/api/collaboration/github_repositories" && url !== "/api/projects/p1/brief/opened"), [], "nothing is written");
  assert.deepEqual(page.errors, []);
});

test("Home reads one at a time: changes while a read is on its way ask for one more after it and abort nothing; another Workspace drops the read on its way (YN-221)", async () => {
  const held = [];
  const page = mount(() => new Promise((resolve) => held.push(resolve)));
  const reads = () => page.requests.filter((r) => r.url === "/api/home");
  try {
    page.window.startProject = "p1";
    page.window.renderHome(null, 1);
    await until(() => reads().length === 1, "the first read");
    for (let revision = 2; revision <= 6; revision++) {
      page.window.renderHome(null, revision);
      await tick();
    }
    await tick(50);
    assert.equal(reads().length, 1, "no read starts while one is on its way");
    held.shift()(homeData([section("eval", 7, 3)]));
    await until(() => reads().length === 2, "one read after it");
    await tick(50);
    assert.equal(reads().length, 2, "five changes, one more read");
    held.shift()(homeData([section("eval", 7, 4)]));
    await tick(80);
    assert.equal(reads().length, 2, "and none after that");
    assert.ok(reads().every((r) => !r.signal?.aborted), "nothing was aborted");
    // Another Workspace: the read on its way is dropped, and its own starts.
    page.window.renderHome(null, 7);
    await until(() => reads().length === 3, "a read for the next change");
    page.window.renderHome(null, 7, "ws-2");
    await until(() => reads().length === 4, "the other Workspace's read");
    assert.equal(reads()[2].signal.aborted, true, "the first Workspace's read is dropped");
    held.splice(0).forEach((resolve) => resolve(homeData([])));
    await tick(50);
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

test("a Home read Core never answers ends at the snapshot deadline, and the read asked for meanwhile goes next (YN-221)", async () => {
  let first = true;
  const page = mount(() => {
    if (first) {
      first = false;
      return new Promise(() => {});
    }
    return homeData([section("eval", 7, 3)]);
  });
  const reads = () => page.requests.filter((r) => r.url === "/api/home");
  try {
    page.window.startProject = "p1";
    page.window.renderHome(null, 1);
    await until(() => reads().length === 1, "the first read");
    page.window.renderHome(null, 2);
    await tick(200);
    assert.equal(reads().length, 1, "one read at a time");
    // SNAPSHOT_TIMEOUT_MS (snapshot-request.ts): 10 s.
    await until(() => reads().length === 2, "the next read after the deadline", 12_000);
    await until(() => page.document.querySelector(".project-home, .home-layout"), "Home drawn from it");
    assert.deepEqual(page.errors, []);
  } finally {
    page.close();
  }
});

// R-82: reading a report of the page's project while writing to it. The page's one composer stays in the dock below
// the report, the same draft; another project's report covers the dock, out of reach.
const deskAnswer = (extra = () => undefined) => (url) => {
  const path = new URL(url, "https://report.test/").pathname;
  if (path === "/api/projects/p1/front-desk") return { version: 1, agentId: null, effectiveAgentId: "lead-a" };
  if (path === "/api/projects/p1/requests") return { requests: [], hasMore: false };
  return extra(url);
};
const stage = (page) => page.document.querySelector(".home-stage");
const dock = (page) => page.document.querySelector(".home-dock");

test("R-82 S1: a report of the page's project leaves the dock live below it, after it in the DOM, the same composer", async (t) => {
  const page = await openHome(() => homeData([section("eval", 7, 3)]), null, deskAnswer());
  t.after(page.close);
  const form = await until(() => dock(page)?.querySelector(".project-dock-form"), "the page's composer in the dock");
  page.card("eval").querySelector(".home-report-open").click();
  const report = await until(page.report, "the report");
  assert.ok(stage(page).hasAttribute("data-report") && stage(page).hasAttribute("data-dock-live"));
  assert.ok(!dock(page).hasAttribute("inert"), "the dock is in reach");
  assert.equal(dock(page).querySelector(".project-dock-form"), form, "the same composer, never mounted again");
  const children = [...stage(page).children];
  assert.deepEqual(children.map((el) => el.className.split(" ")[0]), ["home-view", "home-report", "home-dock"], "the report, then the dock");
  assert.ok(children.indexOf(report) < children.indexOf(dock(page)));
  assert.ok(page.document.querySelector(".home-view").hasAttribute("inert"), "the page itself is still out of reach");
  // Escape in the field is the field's: the report stays open.
  form.querySelector("[data-composer-input]").dispatchEvent(new page.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await tick();
  assert.ok(page.report(), "Escape in the dock's field leaves the report open");
  // Closed, the dock is the page's as before.
  report.querySelector(".report-back").click();
  await until(() => closed(page), "the report closed");
  assert.ok(!stage(page).hasAttribute("data-report") && !stage(page).hasAttribute("data-dock-live"));
  assert.ok(!dock(page).hasAttribute("inert"));
  assert.equal(dock(page).querySelector(".project-dock-form"), form);
  assert.deepEqual(page.errors, []);
});

test("R-82 S1/S3 A15: another project's report has that project's composer in the dock, never the page's own", async (t) => {
  const data = homeData([section("eval", 7, 3)]);
  data.order.push("p2");
  data.projects.push({ ...data.projects[0], project: { id: "p2", name: "beta-notes" }, brief: { version: 1, sections: [section("other", 70, 2)], history: [] } });
  const page = await openHome(() => data, null, deskAnswer());
  t.after(page.close);
  await until(() => dock(page)?.querySelector(".project-dock-form"), "the page's composer in the dock");
  page.window.renderHome({ link: { workspaceId: "ws-1", projectId: "p2", key: "other", version: 2, sectionId: 70 }, back: null, fromAddress: false, n: 1 });
  await until(() => page.report()?.querySelector(".report-head h1"), "p2's report");
  await until(() => dock(page)?.querySelector(".project-dock-form"), "p2's composer");
  assert.ok(stage(page).hasAttribute("data-report") && stage(page).hasAttribute("data-dock-live"));
  assert.ok(!dock(page).hasAttribute("inert"));
  const forms = page.document.querySelectorAll(".project-dock-form");
  assert.equal(forms.length, 1, "one composer only");
  assert.match(forms[0].querySelector(".cm-placeholder")?.textContent ?? forms[0].textContent, /beta-notes/, "p2's, not p1's");
  // Closed, p1's own composer is back.
  page.report().querySelector(".report-back").click();
  await until(() => closed(page), "the report closed");
  await until(() => /atlas-notes/.test(dock(page)?.querySelector(".cm-placeholder")?.textContent ?? ""), "p1's composer again");
  assert.deepEqual(page.errors, []);
});

// R-82 S2: the requests a report came from, followed up from the report or above the field, with the page's one draft.
const DRAFTS = "yuzuno.project-talk-drafts.v1";
const SLOT = JSON.stringify(["ws-1", "p1", "request"]);
const asked = (n, title) => ({ n, title, at: "2026-11-01T09:00:00Z", merged: false, messageId: `m${n}` });
const cardOf = (requests, status = "doing") => ({ task: { id: "YN-266", title: "Standalone check", status, archived: false },
  responsible: { agentId: "x", name: "YN-266 · executor", kind: "executor", state: "released" },
  handoffs: { requests: requests.map(([n, title]) => asked(n, title)), events: [] } });
const requestRow = (n, title, replies = []) => ({ id: `r${n}`, n, text: `words of R-${n}`, textBlocks: null, title, createdAt: "2026-11-01T09:00:00Z",
  frontAgentId: "lead-a", messageId: `m${n}`, delivery: "accepted", replies, notes: [], routes: [], cards: [], state: "doing",
  progress: { cards: 0, ended: 0 }, lines: [] });
/** Home with p1's page, its draft as given, Core's requests and front desk answered here, and a report link opened. */
async function openReading({ sections = [], history = [], draft = null, desk = "lead-a", link, rows = () => [requestRow(77, "Paging"), requestRow(79, "Standalone check")], post = () => undefined }) {
  const page = mount(() => homeData(sections, history), (url) => {
    const path = new URL(url, "https://report.test/").pathname;
    if (path === "/api/projects/p1/front-desk") return { version: 1, agentId: null, effectiveAgentId: desk };
    if (path === "/api/projects/p1/requests") return { requests: rows(), hasMore: false };
    return post(path);
  });
  if (draft) page.window.localStorage.setItem(DRAFTS, JSON.stringify({ [SLOT]: { at: "2026-11-02T10:00:00Z", ...draft } }));
  page.window.startProject = "p1";
  page.window.renderHome();
  await until(() => page.document.querySelector(".home-dock .project-dock-form"), "the page's composer in the dock");
  await until(() => page.document.querySelector('[data-request-block="79"]'), "the requests read");
  page.window.renderHome({ link, back: null, fromAddress: false, n: 1 });
  await until(() => page.report()?.querySelector(".report-head h1"), "the report");
  await tick(40);
  return page;
}
const savedDraft = (page) => JSON.parse(page.window.localStorage.getItem(DRAFTS) ?? "{}")[SLOT] ?? null;
const sourceRows = (page) => [...page.report().querySelectorAll(".report-source li")].map((li) => [...li.children].map((el) => el.textContent.trim()).join(" "));
const suggestions = (page) => [...page.document.querySelectorAll(".home-dock .project-talk-suggest button")].map((b) => b.textContent.trim());
const chip = (page) => page.document.querySelector(".home-dock .project-talk-quoting span")?.textContent ?? null;

test("R-82 A1/A7/A13: an archived report of R-79 read while its follow-up is half written: the same draft below it, sent to R-79 by the front desk, and Show lands on that follow-up", async (t) => {
  const archived = section("yn-266", 266, 4, { history: true, historyReason: "archived", owner: { ...owner, state: "released" },
    card: cardOf([[79, "Standalone check"]], "done") });
  let replies = [];
  const posts = [];
  const page = await openReading({
    history: [archived],
    draft: { text: "你觉得独立", quote: 79 },
    link: { workspaceId: "ws-1", projectId: "p1", key: "yn-266", version: 4, sectionId: 266 },
    rows: () => [requestRow(77, "Paging"), requestRow(79, "Standalone check", replies)],
    post: (path) => {
      if (path !== "/api/projects/p1/requests/79/replies") return undefined;
      posts.push(path);
      replies = [{ n: 2, text: "你觉得独立", textBlocks: null, images: [], files: [], at: "2026-11-02T10:31:00Z", messageId: "f2", deliveredTo: [] }];
      return { reply: { n: 2 }, receipts: [] };
    },
  });
  t.after(page.close);
  // The report says where it came from, by number, that the draft follows it up already, and that it ended.
  assert.deepEqual(sourceRows(page), ["From request R-79 “Standalone check” Following up R-79 · back to the field"]);
  assert.ok(page.report().querySelector(".report-source-follow[data-following]"));
  assert.match(page.report().querySelector(".report-source-note").textContent, /front desk/);
  // The dock below is the page's own, its draft and tag as they were; nothing to suggest while it follows R-79 up.
  assert.match(chip(page), /^Follow-up to R-79/);
  assert.deepEqual(suggestions(page), []);
  const form = page.document.querySelector(".home-dock .project-dock-form");
  assert.match(form.querySelector(".project-talk-hint").textContent, /front desk .* R-79/);
  assert.equal(form.querySelector(".project-talk-send").getAttribute("aria-label"), "Send the follow-up to R-79");
  // Sent: to R-79's follow-ups, which Core gives the front desk; the report stays open and says nothing changed.
  form.dispatchEvent(new page.window.Event("submit", { bubbles: true, cancelable: true }));
  const show = await until(() => form.querySelector(".project-talk-notice .talk-link"), "where it went");
  assert.deepEqual(posts, ["/api/projects/p1/requests/79/replies"]);
  assert.match(form.querySelector(".project-talk-notice").textContent, /Added to R-79/);
  assert.equal(show.getAttribute("aria-label"), "Show this follow-up to R-79");
  assert.ok(page.report(), "the report is still open");
  assert.equal(page.report().querySelector(".home-unmaintained")?.textContent, "Not maintained", "still not maintained");
  // Show: the report goes, and R-79's conversation opens at that follow-up, marked.
  await until(() => page.document.querySelector('[data-request-block="79"]') && replies.length, "the reply listed");
  show.click();
  await until(() => closed(page), "the report closed");
  const landed = await until(() => page.document.querySelector('[data-request-block="79"] .request-thread li[data-reply="2"]'), "R-79's follow-up 2");
  await until(() => page.document.activeElement === landed, "the follow-up focused");
  assert.ok(landed.hasAttribute("data-focus"), "and marked");
  assert.deepEqual(page.errors, []);
});

test("R-82 A2/A5: an empty draft is not touched by reading; two requests each by number, above the field too; one chosen there follows it up", async (t) => {
  const page = await openReading({
    sections: [section("yn-270", 270, 2, { card: cardOf([[79, "Standalone check"], [77, null]]) })],
    link: { workspaceId: "ws-1", projectId: "p1", key: "yn-270", version: 2, sectionId: 270 },
  });
  t.after(page.close);
  assert.equal(savedDraft(page), null, "opening the report wrote no draft");
  assert.deepEqual(sourceRows(page), ["From request R-77 Follow up R-77", "From request R-79 “Standalone check” Follow up R-79"]);
  assert.deepEqual(suggestions(page), ["↳ Make it a follow-up to R-77", "↳ Make it a follow-up to R-79"]);
  assert.equal(chip(page), null, "nothing chosen for the user");
  page.document.querySelector('.home-dock [data-suggest="79"]').click();
  await until(() => chip(page), "the tag");
  assert.match(chip(page), /^Follow-up to R-79/);
  assert.equal(savedDraft(page)?.quote, 79);
  assert.deepEqual(suggestions(page), [], "a draft with a target is offered nothing");
  await until(() => page.report().querySelector('.report-source li[data-request="79"] .report-source-follow[data-following]'), "the report says so");
  assert.equal(page.report().querySelector('.report-source li[data-request="77"] .report-source-follow[data-following]'), null);
  assert.equal(page.document.querySelector(".home-dock .project-talk-send").getAttribute("aria-label"), "Send the follow-up to R-79");
  assert.deepEqual(page.errors, []);
});

test("R-82 A3/A4: a draft following up R-77 is never moved unasked: the report's Follow up R-79 asks, Keep keeps it, Move changes only its target", async (t) => {
  const page = await openReading({
    sections: [section("yn-270", 270, 2, { card: cardOf([[79, "Standalone check"]]) })],
    draft: { text: "about paging", quote: 77 },
    link: { workspaceId: "ws-1", projectId: "p1", key: "yn-270", version: 2, sectionId: 270 },
  });
  t.after(page.close);
  assert.match(chip(page), /^Follow-up to R-77/);
  assert.deepEqual(suggestions(page), [], "no suggestion over another request's follow-up");
  const follow = page.report().querySelector('.report-source li[data-request="79"] .report-source-follow');
  follow.click();
  const offer = await until(() => page.document.querySelector(".home-dock .project-talk-offer"), "the question");
  assert.match(offer.textContent, /Your draft follows up R-77\. Follow up R-79 with it instead\?/);
  offer.querySelector('[data-offer="keep"]').click();
  await tick();
  assert.equal(savedDraft(page).quote, 77);
  assert.ok(page.report(), "the report stays");
  follow.click();
  (await until(() => page.document.querySelector('.home-dock .project-talk-offer [data-offer="move"]'), "the question again")).click();
  await until(() => savedDraft(page)?.quote === 79, "moved to R-79");
  assert.equal(savedDraft(page).text, "about paging", "its words as they were");
  assert.deepEqual(page.errors, []);
});

test("R-82 A6/A13: a report no request came to offers no follow-up; with no front desk a follow-up cannot be sent, and says why", async (t) => {
  const page = await openReading({
    sections: [section("lead-note", 280, 1), section("yn-270", 270, 2, { card: cardOf([[79, "Standalone check"]]) })],
    desk: null,
    draft: { text: "still here", quote: 79 },
    link: { workspaceId: "ws-1", projectId: "p1", key: "lead-note", version: 1, sectionId: 280 },
  });
  t.after(page.close);
  assert.equal(page.report().querySelector(".report-source"), null, "no requests, no source");
  const form = page.document.querySelector(".home-dock .project-dock-form");
  assert.ok(form.querySelector(".project-talk-send").disabled, "a follow-up with no front desk is not sent");
  assert.ok(form.querySelector('.project-talk-hint[data-missing]'), "and the field says why");
  assert.equal(savedDraft(page).text, "still here");
  assert.deepEqual(page.errors, []);
});

test("R-82 S3 A1/A10: a report opened on the whole of Home has its project's composer below it, that project's draft; Show opens the project at the follow-up; closed, the dock goes", async (t) => {
  let replies = [];
  const posts = [];
  const page = mount(() => homeData([section("yn-270", 270, 2, { card: cardOf([[79, "Standalone check"]]) })]), (url) => {
    const path = new URL(url, "https://report.test/").pathname;
    if (path === "/api/projects/p1/front-desk") return { version: 1, agentId: null, effectiveAgentId: "lead-a" };
    if (path === "/api/projects/p1/requests") return { requests: [requestRow(77, "Paging"), requestRow(79, "Standalone check", replies)], hasMore: false };
    if (path === "/api/projects/p1/requests/79/replies") {
      posts.push(path);
      replies = [{ n: 3, text: "one more", textBlocks: null, images: [], files: [], at: "2026-11-02T10:31:00Z", messageId: "f3", deliveredTo: [] }];
      return { reply: { n: 3 }, receipts: [] };
    }
  });
  t.after(page.close);
  page.window.localStorage.setItem(DRAFTS, JSON.stringify({ [SLOT]: { at: "2026-11-02T10:00:00Z", text: "one more", quote: 79 } }));
  page.window.startProject = null;
  page.window.renderHome();
  await until(() => page.document.querySelector(".home-layout"), "the whole of Home");
  assert.equal(dock(page), null, "no dock on the whole of Home");
  page.window.renderHome({ link: { workspaceId: "ws-1", projectId: "p1", key: "yn-270", version: 2, sectionId: 270 }, back: null, fromAddress: false, n: 1 });
  await until(() => page.report()?.querySelector(".report-head h1"), "the report");
  const form = await until(() => dock(page)?.querySelector(".project-dock-form"), "p1's composer below the report");
  assert.ok(stage(page).hasAttribute("data-dock-live") && !dock(page).hasAttribute("inert"));
  assert.match(chip(page), /^Follow-up to R-79/, "p1's draft, its target kept");
  await until(() => page.report().querySelector(".report-source-follow[data-following]"), "the report says the draft follows R-79 up");
  assert.equal(page.document.querySelector(".project-talk-page"), null, "the composer alone, no conversation");
  form.dispatchEvent(new page.window.Event("submit", { bubbles: true, cancelable: true }));
  const show = await until(() => form.querySelector(".project-talk-notice .talk-link"), "where it went");
  assert.deepEqual(posts, ["/api/projects/p1/requests/79/replies"]);
  assert.equal(show.getAttribute("aria-label"), "Show this follow-up to R-79");
  show.click();
  await until(() => closed(page), "the report closed");
  await until(() => page.window.actions.some((a) => a[0] === "request"), "the request asked for");
  assert.deepEqual([...page.window.actions.find((a) => a[0] === "request")], ["request", "p1", 79, false, 3]);
  const landed = await until(() => page.document.querySelector('[data-request-block="79"] .request-thread li[data-reply="3"]'), "R-79's follow-up 3 on p1's page");
  await until(() => page.document.activeElement === landed, "the follow-up focused");
  assert.deepEqual(page.errors, []);
});

test("R-82 S3: closing a report on the whole of Home takes its dock away; the report's Follow up asks the composer, never the page", async (t) => {
  const page = mount(() => homeData([section("yn-270", 270, 2, { card: cardOf([[79, "Standalone check"]]) })]), deskAnswer());
  t.after(page.close);
  page.window.localStorage.setItem(DRAFTS, JSON.stringify({ [SLOT]: { at: "2026-11-02T10:00:00Z", text: "new idea" } }));
  page.window.startProject = null;
  page.window.renderHome({ link: { workspaceId: "ws-1", projectId: "p1", key: "yn-270", version: 2, sectionId: 270 }, back: null, fromAddress: false, n: 1 });
  await until(() => dock(page)?.querySelector(".project-dock-form"), "the composer below the report");
  await until(() => page.report()?.querySelector(".report-source-follow"), "the source");
  // A new request's words: Follow up asks first, in the composer here; nothing navigates.
  page.report().querySelector(".report-source-follow").click();
  const offer = await until(() => dock(page).querySelector(".project-talk-offer"), "the question");
  assert.match(offer.textContent, /Your draft is a new request\. Follow up R-79 with it instead\?/);
  assert.ok(page.report(), "still reading");
  assert.equal(page.window.actions.filter((a) => a[0] === "request").length, 0);
  page.report().querySelector(".report-back").click();
  await until(() => closed(page), "the report closed");
  assert.equal(dock(page), null, "the dock went with it");
  assert.deepEqual(page.errors, []);
});

test("R-107: a decision opens the report version it rests on, read by the report's identity; the page says reading is no reply, hides Seen and Go answer lands on the decision", async (t) => {
  // Report eval is at version 5; the user's decision rests on version 4 (synthetic data).
  const live = section("eval", 7, 5, { seen: { version: 3, at: "2026-11-02T09:00:00Z" } });
  const pick = section("eval/pick", 11, 1, { kind: "ask", title: "Keep model B?",
    body: { root: "b", elements: { b: { type: "BriefBody", props: {}, children: ["w"] }, w: { type: "Markdown", props: { text: "Keeping B ends the comparison." } } } },
    ask: { question: "Keep model B?", reply: { options: [{ id: "keep", label: "Keep B" }, { id: "more", label: "Run more seeds" }] }, state: "open",
      about: { key: "eval", version: 4, evidence: [] } } });
  const page = await openHome(() => homeData([live, pick]), null, (url) => {
    if (url === "/api/projects/p1/brief/refreshes/7/versions/4") return section("eval", 7, 4, { history: false, body: reportBody("Version 4: model B lowers loss by 3%.") });
  });
  t.after(page.close);
  // The decision is drawn inside its report's card, and the card offers no Seen while it waits.
  const decision = await until(() => page.document.querySelector('.home-decision[data-section-key="eval/pick"]'), "the decision in its report's card");
  assert.ok(decision.closest('[data-section-key="eval"]'), "inside the report's card");
  const opener = page.button(decision, "Open version 4");
  assert.ok(opener, "the version the decision rests on can be opened");
  opener.click();
  const report = await until(page.report, "the report");
  await until(() => report.querySelector(".report-lead")?.textContent.includes("Version 4"), "version 4 read from Core");
  assert.ok(page.requests.some((r) => r.url === "/api/projects/p1/brief/refreshes/7/versions/4"), "read by the report's identity");
  const notices = [...report.querySelectorAll(".report-notice p")].map((p) => p.textContent);
  assert.ok(notices.some((text) => /Version 4 of this report, the one your decision rests on; version 5 is current\./.test(text)), notices.join(" | "));
  assert.ok(notices.some((text) => /A decision on this report waits for you\. Reading it is not a reply\./.test(text)), notices.join(" | "));
  assert.equal(report.querySelector(".home-seen"), null, "no Seen while a decision on it waits");
  // Go answer closes the page and lands on the decision where it is answered; nothing was sent.
  await page.press(report, "Go answer");
  await until(() => closed(page), "the report closed");
  await until(() => page.document.activeElement?.getAttribute?.("data-section-key") === "eval/pick", "focus on the decision");
  assert.deepEqual(page.requests.filter((r) => r.method !== "GET" && /reply|seen|defer/.test(r.url)).map((r) => r.url), [], "reading and Go answer send nothing");
  assert.deepEqual(page.errors, []);
});

// R-107 (review aaffb82d): a decision drawn apart from the report it is on, which Home keeps among the Project's cards
// (another card than its task's) or its team's, which the whole of Home draws nowhere (its Project's page draws it
// among the team's cards, the decision in it). The reply carries the report's version as the
// card says it: begun on version 3 and refused there once the report is edited to 4, the reply stays and nothing more
// goes; the card says version 4 and whether what the decision rests on changed, opens it, and the reply goes to it only
// as the user confirms it there, once. Synthetic data only.
const planBody = (version) => ({ root: "body", elements: {
  body: { type: "BriefBody", props: { summary: { lead: "lead" } }, children: ["lead", "gap"] },
  lead: { type: "Markdown", props: { text: "Fifty rows fit one phone screen." } },
  gap: { type: "Markdown", props: { text: version < 4 ? "Twenty rows draw 40 ms sooner." : "Twenty rows draw 25 ms sooner." } },
} });
const sizeAsk = (key, about, extra = {}) => section(key, 32, 1, { kind: "ask", title: "Fifty rows per page?",
  body: { root: "b", elements: { b: { type: "BriefBody", props: {}, children: [] } } },
  ask: { question: "Fifty rows per page?", state: "open", reply: { freeText: true, options: [
    { id: "fifty", label: "Fifty", detail: "One page on a phone." }, { id: "twenty", label: "Twenty", detail: "A faster first draw." }] },
  about: { key: about, version: 3, evidence: ["gap"] } }, ...extra });
const rin = { agentId: "r", name: "Rin", state: "active" };
/** Mori and Rin, open in p1: whom these decisions' replies go to. */
const openAgents = [["a", "Mori"], ["r", "Rin"]].map(([id, name]) => ({ id, name, projectId: "p1", harness: "codex", status: "idle",
  cwd: "/fixture", model: "", color: "sage", goal: "", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0, lastSeq: 0, reviewedSeq: 0 }));
const pagingTask = { task: { id: "YN-1", title: "Paging", status: "doing", archived: false },
  responsible: { agentId: "a", name: "Mori", kind: "executor", state: "active" }, handoffs: { requests: [asked(1, "Paging")], events: [] } };
const pagingStatus = { id: 31, key: "yn-1", kind: "status", title: "Paging", version: 2, owner, updatedAt: "2026-11-02T10:00:00Z", updatedTurnId: null,
  body: { root: "s", elements: { s: { type: "BriefBody", props: {}, children: ["t"] }, t: { type: "Markdown", props: { text: "Asking the page size." } } } },
  attachments: [], refs: {}, seen: null, history: false, card: pagingTask, status: { asOf: "2026-11-02T10:00:00Z", validFor: 3600, stale: false } };
const pagingRow = () => ({ ...requestRow(1, "Paging"), cards: [{ sectionId: 31, key: "yn-1", title: "Paging", live: true, prs: { items: [] },
  responsible: pagingTask.responsible, task: { id: "YN-1", status: "doing", archived: false, progress: "Waiting on the page size.", progressAt: null, blocker: null } }] });
/** Core for these cases: the report at `version`, edited to 4 as the first reply is on its way when `edit`; a reply is
 * taken only for the report's version now, refused before anything is sent otherwise (home.rs `ask_reply`). */
function decidedCore({ version = 3, edit = true, answer = () => undefined } = {}) {
  const core = { version, replies: [] };
  core.answer = (url, init) => {
    const path = new URL(url, "https://report.test/").pathname;
    if (path === "/api/projects/p1/front-desk") return { version: 1, agentId: null, effectiveAgentId: "a" };
    if (path !== "/api/projects/p1/brief/reply") return answer(path);
    const body = JSON.parse(init.body);
    core.replies.push(body);
    if (edit && core.replies.length === 1) core.version = 4;
    return body.aboutVersion === core.version
      ? { input: { text: body.text, clientMessageId: body.clientMessageId }, status: "accepted", turnId: "t2", error: null }
      : refusal(`report_changed: the report changed after you saw version ${body.aboutVersion}. Look at what changed and answer again. Nothing was sent, and your reply is kept.`);
  };
  return core;
}
const radio = (scope, id) => scope.querySelector(`.home-ask-decision input[type="radio"][value="${id}"]`);
const decideOf = (scope) => scope.querySelector(".home-ask-decision .home-ask-actions .primary-button");
const wordsOf = (scope) => scope.querySelector(".home-text-reply [data-composer-input]");
const sent = ({ shownVersion, aboutVersion, choice, text }) => ({ shownVersion, aboutVersion, choice, text });

test("R-107: a decision apart from its report, another card of its Project, refused on the version it was begun on keeps the reply and sends nothing more; it says version 4 and what changed, opens it, and goes there once as confirmed", async (t) => {
  const core = decidedCore({ answer: (path) => (path === "/api/projects/p1/requests" ? { requests: [pagingRow()], hasMore: false } : undefined) });
  const plan = () => section("plan", 30, core.version, { title: "Paging plan", body: planBody(core.version) });
  const page = await openHome(() => homeData([pagingStatus, plan(), sizeAsk("yn-1/size", "plan", { card: pagingTask })]), null, core.answer, "p1", openAgents);
  t.after(page.close);
  const decision = () => page.card("yn-1/size");
  await until(decision, "the decision in R-1's block");
  assert.ok(decision().closest('[data-request-block="1"]'), "in its request's block");
  assert.equal(decision().closest('[data-section-key="plan"]'), null, "apart from its report, which is not its task's card");
  assert.ok(page.button(decision(), "Open version 3"), "the version it was asked on opens from its head");
  assert.equal(decision().querySelector(".home-ask-apart"), null, "nothing moved yet");
  // Begun on version 3: a pick and the user's words. Core refuses it: the report was edited to 4 as the reply went.
  radio(decision(), "fifty").click();
  await tick();
  setComposerText(wordsOf(decision()), "Phones first.");
  await tick();
  decideOf(decision()).click();
  await until(() => decision()?.querySelector(".home-ask-apart"), "version 4 said on the card, Home read again");
  assert.equal(core.replies.length, 1);
  assert.deepEqual(sent(core.replies[0]), { shownVersion: 1, aboutVersion: 3, choice: "fifty", text: "Phones first." });
  assert.match(decision().textContent, /The report changed before your reply was sent, so nothing was sent\. Your reply is kept: open the new version, then send\./);
  const said = decision().querySelector(".home-ask-apart").textContent;
  assert.match(said, /Asked on version 3 of the report, which is now version 4\. Nothing goes until you send for version 4\./);
  assert.match(said, /Since you began, the part it rests on changed\./);
  // The reply stays as it was begun, and nothing more goes by itself.
  assert.ok(radio(decision(), "fifty").checked, "the pick stays");
  assert.equal(composerText(wordsOf(decision())), "Phones first.");
  assert.equal(decideOf(decision()).textContent.trim(), "Send for report version 4");
  await tick(200);
  assert.equal(core.replies.length, 1, "nothing sent by itself");
  // Version 4 opens from the card, the one it was asked on still from its head; Go answer comes back to the decision.
  assert.ok(page.button(decision(), "Open version 3"), "the old version's link stays");
  await page.press(decision().querySelector(".home-ask-apart"), "Open version 4");
  const report = await until(page.report, "the report");
  await until(() => /25 ms sooner/.test(report.textContent), "version 4 on the page");
  await page.press(report, "Go answer");
  await until(() => closed(page), "the report closed");
  assert.equal(core.replies.length, 1, "reading sends nothing");
  // Sent for version 4, as the user confirms it there: once, a new message, the first never having been sent.
  decideOf(decision()).click();
  await until(() => core.replies.length === 2, "the reply for version 4");
  assert.deepEqual(sent(core.replies[1]), { shownVersion: 1, aboutVersion: 4, choice: "fifty", text: "Phones first." });
  assert.notEqual(core.replies[1].clientMessageId, core.replies[0].clientMessageId);
  await tick(200);
  assert.equal(core.replies.length, 2, "once");
  assert.deepEqual(page.errors, []);
});

/** Home with decision notes/size on Rin's report notes, which Home keeps among the team's cards, and listed in Needs you. */
const teamHome = (core) => () => {
  const home = homeData([sizeAsk("notes/size", "notes", { id: 41, owner: rin })]);
  home.projects[0].brief.teamSections = [section("notes", 40, core.version, { title: "Paging notes", owner: rin, body: planBody(core.version) })];
  home.needsYou = [{ kind: "ask", projectId: "p1", agentId: "r", agentName: "Rin", sectionKey: "notes/size", title: "Fifty rows per page?",
    since: "2026-11-02T10:10:00Z", mode: "decide", version: 1, about: { key: "notes", version: 3 }, request: null }];
  return home;
};

test("R-107: in Needs you, a decision on its team's report, drawn nowhere on Home, stands apart; refused on version 3 it keeps the pick, says version 4 and what changed, never draws the report, and goes to version 4 once as confirmed", async (t) => {
  const core = decidedCore();
  const page = await openHome(teamHome(core), null, core.answer, null, openAgents);
  t.after(page.close);
  const needs = () => page.document.querySelector('.home-needs-you [data-section-key="notes/size"]');
  await until(needs, "the decision in Needs you");
  assert.equal(page.document.querySelector('.home-needs-you [data-section-key="notes"]'), null, "its report is not drawn");
  assert.doesNotMatch(page.document.body.textContent, /rows draw/, "nothing of the team's report on Home");
  radio(needs(), "twenty").click();
  await tick();
  decideOf(needs()).click();
  await until(() => needs()?.querySelector(".home-ask-apart"), "version 4 said in Needs you");
  assert.equal(core.replies.length, 1);
  assert.deepEqual(sent(core.replies[0]), { shownVersion: 1, aboutVersion: 3, choice: "twenty", text: "" });
  assert.match(needs().querySelector(".home-ask-apart").textContent, /which is now version 4\..*Since you began, the part it rests on changed\./);
  assert.ok(radio(needs(), "twenty").checked, "the pick stays");
  assert.equal(decideOf(needs()).textContent.trim(), "Send for report version 4");
  await tick(200);
  assert.equal(core.replies.length, 1, "nothing sent by itself");
  assert.doesNotMatch(page.document.body.textContent, /rows draw/, "still nothing of it drawn");
  decideOf(needs()).click();
  await until(() => core.replies.length === 2, "the reply for version 4");
  assert.deepEqual(sent(core.replies[1]), { shownVersion: 1, aboutVersion: 4, choice: "twenty", text: "" });
  await tick(200);
  assert.equal(core.replies.length, 2, "once");
  assert.deepEqual(page.errors, []);
});

test("R-107: a decision apart from its report, which is already at version 4, says so before anything is begun, opens it, and sends for that version as confirmed, once", async (t) => {
  const core = decidedCore({ version: 4, edit: false, answer: (path) => (path === "/api/projects/p1/requests" ? { requests: [pagingRow()], hasMore: false } : undefined) });
  const plan = section("plan", 30, 4, { title: "Paging plan", body: planBody(4) });
  const page = await openHome(() => homeData([pagingStatus, plan, sizeAsk("yn-1/size", "plan", { card: pagingTask })]), null, core.answer, "p1", openAgents);
  t.after(page.close);
  const decision = () => page.card("yn-1/size");
  await until(decision, "the decision in R-1's block");
  assert.equal(decision().closest('[data-section-key="plan"]'), null, "apart from its report");
  const said = () => decision().querySelector(".home-ask-apart")?.textContent ?? "";
  assert.match(said(), /Asked on version 3 of the report, which is now version 4\. Nothing goes until you send for version 4\. Open it to see what changed\./);
  assert.ok(page.button(decision(), "Open version 3"), "the version it was asked on");
  radio(decision(), "fifty").click();
  await tick();
  // Begun on version 4: nothing it rests on changed since, and the notice still says to look at version 4.
  assert.match(said(), /Open it to see what changed\./);
  assert.equal(decideOf(decision()).textContent.trim(), "Send for report version 4");
  await page.press(decision().querySelector(".home-ask-apart"), "Open version 4");
  const report = await until(page.report, "the report");
  await until(() => /25 ms sooner/.test(report.textContent), "version 4 on the page");
  report.querySelector(".report-back").click();
  await until(() => closed(page), "the report closed");
  assert.equal(core.replies.length, 0, "reading sends nothing");
  decideOf(decision()).click();
  await until(() => core.replies.length === 1, "the reply");
  assert.deepEqual(sent(core.replies[0]), { shownVersion: 1, aboutVersion: 4, choice: "fifty", text: "" });
  await tick(200);
  assert.equal(core.replies.length, 1, "once");
  assert.deepEqual(page.errors, []);
});

test("R-107: on its Project's page, which draws its team's cards, a decision on the team's report is drawn in that report's card as before, and its reply carries the report's version", async (t) => {
  const core = decidedCore({ version: 4, edit: false, answer: (path) => (path === "/api/projects/p1/requests" ? { requests: [], hasMore: false } : undefined) });
  const page = await openHome(teamHome(core), null, core.answer, "p1", openAgents);
  t.after(page.close);
  const decision = await until(() => page.card("notes/size"), "the decision");
  assert.ok(decision.closest('[data-section-key="notes"]'), "in its report's card, after what it rests on");
  assert.equal(decision.querySelector(".home-ask-apart"), null, "not apart");
  radio(decision, "twenty").click();
  await tick();
  decideOf(page.card("notes/size")).click();
  await until(() => core.replies.length === 1, "the reply");
  assert.deepEqual(sent(core.replies[0]), { shownVersion: 1, aboutVersion: 4, choice: "twenty", text: "" });
  await tick(200);
  assert.equal(core.replies.length, 1, "once");
  assert.deepEqual(page.errors, []);
});

// R-126 M-04: a report page's entrance is timed from the open itself, and its charts draw their plots as it ends
// (report-entrance.tsx). jsdom plays no Web Animations, so they are stood in for here: the page's own entrance, which
// ends when the test says (`finish`) or never, and every other animation over at once.
function playEntrances(window, { reduced = false } = {}) {
  window.matchMedia = (query) => ({ matches: reduced && /reduce/.test(query), media: query, addEventListener() {}, removeEventListener() {} });
  window.Element.prototype.animate = function () {
    const played = { startTime: null, currentTime: 0, playState: "finished", effect: { getComputedTiming: () => ({ endTime: 0 }) },
      addEventListener() {}, removeEventListener() {}, cancel() {}, finish() {}, pause() {}, play() {}, commitStyles() {}, persist() {} };
    played.finished = Promise.resolve(played);
    return played;
  };
  const entrances = [];
  const of = new WeakMap();
  window.Element.prototype.getAnimations = function () {
    if (reduced || !this.matches(".home-report:not([data-leaving])")) return [];
    if (!of.has(this)) {
      let finish;
      const entrance = { animationName: "report-open", startTime: null, effect: { getComputedTiming: () => ({ endTime: 240 }) },
        finished: new Promise((resolve) => { finish = resolve; }) };
      entrance.finish = () => finish(entrance);
      entrances.push(entrance);
      of.set(this, entrance);
    }
    return [of.get(this)];
  };
  return entrances;
}
// A report of two charts: one whose points are in its body, one whose points Core reads from its CSV attachment.
const chartedBody = () => ({ root: "body", elements: {
  body: { type: "BriefBody", props: {}, children: ["answer", "inline", "curve"] },
  answer: { type: "Markdown", props: { text: "Loss falls in both runs; the curve says how fast." } },
  inline: { type: "LineChart", props: { id: "inline", title: "Accuracy", x: { label: "Epoch" }, y: { label: "Accuracy", unit: "%" },
    series: [{ name: "A", points: [[1, 50], [2, 60], [3, 70]] }, { name: "B", points: [[1, 52], [2, 63], [3, 74]] }] } },
  curve: { type: "LineChart", props: { id: "curve", title: "Loss", x: { label: "Step" }, y: { label: "Loss", unit: "nats" },
    data: { attachment: "curve.csv", x: "step", series: [{ name: "train", column: "train" }, { name: "val", column: "val" }] } } },
} });
const charted = () => section("eval", 7, 3, { body: chartedBody(),
  attachments: [{ name: "curve.csv", kind: "data", mime: "text/csv", size: 120, snapshot: true, mayChange: false, takenAt: "2026-11-02T10:00:00Z" }] });
const curvePoints = { series: [{ name: "train", points: [[0, 2.4], [1, 1.8], [2, 1.3]] }, { name: "val", points: [[0, 2.6], [1, 2.0], [2, 1.6]] }], downsampled: false, sourcePoints: 6 };
const isCurve = (url) => url.includes("/brief/chart/eval/curve");
const plots = (page) => [...page.report().querySelectorAll(".brief-chart")].map((chart) => ({
  title: chart.querySelector("h4")?.textContent ?? null,
  busy: chart.querySelector(".brief-chart-plot").getAttribute("aria-busy"),
  state: chart.querySelector(".brief-chart-state")?.textContent ?? null,
  drawn: !!chart.querySelector(".recharts-responsive-container"),
}));
const loading = (title) => ({ title, busy: "true", state: "Loading chart data…", drawn: false });
const drawn = (title) => ({ title, busy: null, state: null, drawn: true });

test("R-126 M-04 a report's entrance is timed from the open, and its charts draw as it ends: until then each holds its plot's place, saying it is loading, while its data is read", async (t) => {
  let send;
  const data = new Promise((resolve) => { send = resolve; });
  const page = await openHome(() => homeData([charted()]), null, (url) => (isCurve(url) ? data : undefined));
  t.after(page.close);
  const entrances = playEntrances(page.window);
  const reads = () => page.requests.filter((r) => isCurve(r.url)).length;
  const readBefore = reads();
  const before = page.window.performance.now();
  page.card("eval").querySelector(".home-report-open").click();
  const after = page.window.performance.now();
  const report = await until(page.report, "the report");
  await tick();
  // From the open itself, never from before it: the click's own work is part of the entrance, not added to it.
  assert.equal(entrances.length, 1);
  assert.ok(entrances[0].startTime >= before && entrances[0].startTime <= after, `${before} ≤ ${entrances[0].startTime} ≤ ${after}`);
  // The page whole from its first frame, each chart's title, legend, axes and source with it; only the plots held.
  assert.match(report.querySelector(".report-main").textContent, /Loss falls in both runs/);
  assert.deepEqual(plots(page), [loading("Accuracy"), loading("Loss")]);
  assert.deepEqual([...report.querySelectorAll(".brief-chart .brief-legend li")].map((li) => li.textContent), ["A", "B", "train", "val"]);
  assert.deepEqual([...report.querySelectorAll(".brief-chart-axis.is-y")].map((el) => el.textContent), ["Accuracy (%)", "Loss (nats)"]);
  assert.match(report.querySelectorAll(".brief-chart-foot")[1].textContent, /curve\.csv/);
  // Its data read at once, as ever; arrived, it still waits for the entrance's end.
  assert.ok(reads() > readBefore, "the attachment's points are read while the plot is held");
  send(curvePoints);
  await tick(40);
  assert.deepEqual(plots(page), [loading("Accuracy"), loading("Loss")]);
  assert.match(report.querySelectorAll(".brief-chart-foot")[1].textContent, /6 points/);
  entrances[0].finish();
  await until(() => plots(page).every((p) => p.drawn), "the plots drawn as the entrance ends");
  assert.deepEqual(plots(page), [drawn("Accuracy"), drawn("Loss")]);
  assert.deepEqual(page.errors, []);
});

test("R-126 M-04 a report's charts draw a little after its entrance's end should it never say it ended, an error is said at once, and under reduced motion they draw at once", async (t) => {
  const page = await openHome(() => homeData([charted()]), null, (url) => (isCurve(url) ? new Error("This attachment is no longer kept.") : undefined));
  t.after(page.close);
  const entrances = playEntrances(page.window);
  const opened = page.window.performance.now();
  page.card("eval").querySelector(".home-report-open").click();
  await until(page.report, "the report");
  await tick(40);
  assert.equal(entrances.length, 1);
  // The attachment refused: said at once, never held as loading.
  const [inline, curve] = plots(page);
  assert.deepEqual(inline, loading("Accuracy"));
  assert.match(curve.state ?? "", /no longer kept/);
  assert.equal(curve.busy, null);
  // Its entrance never says it ended: drawn by its end on the clock it runs on (240 ms), a little after.
  await until(() => plots(page)[0].drawn, "the inline plot drawn without the entrance's end", 2000);
  assert.ok(page.window.performance.now() - opened >= 240, "not before the entrance's end");
  assert.deepEqual(plots(page)[0], drawn("Accuracy"));
  assert.deepEqual(page.errors, []);

  const still = await openHome(() => homeData([charted()]), null, (url) => (isCurve(url) ? curvePoints : undefined));
  t.after(still.close);
  const none = playEntrances(still.window, { reduced: true });
  still.card("eval").querySelector(".home-report-open").click();
  await until(still.report, "the report");
  // Nothing plays: nothing to wait for, the inline plot drawn with the page, the other once its points are there.
  assert.equal(plots(still)[0].drawn, true);
  await until(() => plots(still)[1].drawn, "the attachment's plot");
  assert.deepEqual(plots(still), [drawn("Accuracy"), drawn("Loss")]);
  assert.equal(none.length, 0);
  assert.deepEqual(still.errors, []);
});
