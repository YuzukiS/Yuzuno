import "./jsdom-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { JSDOM, VirtualConsole } from "jsdom";
import { uiTestBundle } from "./ui-test-bundle.mjs";

// R-115, design D: each project's card on the whole of Home with its requests, against an in-memory Core. Core's raw
// answers (no kept, an empty kept, 50 kept, no more pages) go through the app's own readRequests; which reads happen
// when (the first showing, Core's changes by project, a hidden page, Refresh, Retry, leaving Home) is counted at the
// fetch. Synthetic data only.
const distUrl = process.env.YUZUNO_UI_DIST
  ? pathToFileURL(resolve(process.env.YUZUNO_UI_DIST) + "/")
  : new URL("../dist/", import.meta.url);
const index = await readFile(new URL("index.html", distUrl), "utf8");
const entry = index.match(/src="\/(assets\/[^" ]+\.js)"/)?.[1];
assert.ok(entry, "index.html must name the current JavaScript bundle");
const bundle = await uiTestBundle(new URL(entry, distUrl));
const pause = (ms = 40) => new Promise((r) => setTimeout(r, ms));
async function waitFor(predicate, message, seconds = 6) {
  const deadline = Date.now() + seconds * 1000;
  while (!predicate() && Date.now() < deadline) await pause(25);
  assert.ok(predicate(), message);
}

const NOW = Date.now();
const at = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const lead = { agentId: "l", name: "Dev Lead", state: "active" };
const desk = { agentId: "l", name: "Dev Lead" };
const runner = { agentId: "l", name: "Dev Lead", kind: "lead", state: "active" };
let ids = 700;
const body = () => ({ root: "body", elements: { body: { type: "BriefBody", props: {}, children: ["text"] }, text: { type: "Markdown", props: { text: "Card" } } } });
const openAsk = (key, task) => ({
  id: ids++, key, kind: "ask", title: `Ask ${key}`, version: 1, owner: lead, updatedAt: at(20), updatedTurnId: "t", body: body(),
  attachments: [], refs: {}, seen: null, history: false, card: { task: { id: task, title: task, status: "doing", archived: false }, responsible: runner },
  ask: { question: `Decide ${key}?`, reply: { freeText: true }, state: "open" },
});
const card = (task, status = "doing", blocker = null) => ({
  sectionId: null, key: task.toLowerCase(), title: task, live: true, responsible: runner, result: null, deliverables: null,
  task: { id: task, status, archived: false, progress: null, blocker },
});
const request = (n, state, cards = [], extra = {}) => ({
  id: `req-${n}`, n, text: `R-${n} words`, textBlocks: null, images: [], files: [], title: `R-${n}`, createdAt: at(2000 - n),
  frontAgentId: "l", messageId: `m${n}`, delivery: "accepted", replies: [], notes: [{ note: "Routed.", by: desk, at: at(1999 - n) }],
  routes: [], cards, state, progress: { cards: cards.length, ended: 0 }, lines: [], ...extra,
});
const going = (n) => request(n, "doing", [card(`T-${n}`)]);
const done = (n) => request(n, "done", [card(`T-${n}`, "done")], { confirmedAt: at(1) });
/** n down to n - count + 1, `doneEvery`-th of them done. */
const run = (top, count, isDone) => Array.from({ length: count }, (_, i) => (isDone(i) ? done(top - i) : going(top - i)));

// The projects in Project Priority, each one of design D's cases, as Core would answer its first page.
const NAMES = { "p-mix": "Atlas", "p-nokept": "Beacon", "p-emptykept": "Cedar", "p-full": "Delta", "p-alldone": "Ember", "p-none": "Fjord", "p-fail": "Grove" };
const ORDER = Object.keys(NAMES);
function pages() {
  return {
    // Every request read: R-3 needs you (its task's open Ask), R-2 waits on a condition, R-1 goes on.
    "p-mix": { requests: [request(3, "doing", [card("T-3")]), request(2, "doing", [card("T-2", "doing", "Waits for core.45")]), going(1)], hasMore: false, kept: [] },
    // More pages and no kept at all (a Core from before YN-237): 15 of the 20 read are open, the least there is.
    "p-nokept": { requests: run(120, 20, (i) => i % 4 === 3), hasMore: true },
    // More pages, and Core says none of the older ones goes on: 4 open, every one of them.
    "p-emptykept": { requests: run(90, 20, (i) => i >= 4), hasMore: true, kept: [] },
    // 20 on the page and 50 kept beside it, as many as Core lists: 61 of the 70 read are open.
    "p-full": { requests: run(300, 20, (i) => i % 8 === 3), hasMore: true, kept: run(280, 50, (i) => (i + 20) % 8 === 3) },
    // More pages, no kept, every one read done: none open among those read, which is not none at all.
    "p-alldone": { requests: run(60, 20, () => true), hasMore: true },
    "p-none": { requests: [], hasMore: false, kept: [] },
    "p-fail": { status: 500, body: { error: "Core is restarting" } },
  };
}
const panel = (id, sections = []) => ({
  project: { id, name: NAMES[id] }, agents: { working: 0, idle: 1, waiting: 0, error: 0, offline: 0, total: 1 },
  errors: [], pending: [], jobs: [], unseen: 0, missing: [], brief: { version: 3, sections, history: [] },
});
const home = () => ({
  generatedAt: at(0), order: ORDER, needsYou: [],
  projects: ORDER.map((id) => panel(id, id === "p-mix" ? [openAsk("t-3/ask", "T-3")] : [])),
});
const agents = [{ id: "l", name: "Dev Lead", model: "m", color: "sage", status: "idle", cwd: "/w/a", projectId: "p-mix", createdAt: "", updatedAt: "",
  goal: "", pendingCount: 0, unreadCount: 0, lastSeq: 1, reviewedSeq: 1, kind: "lead" }];
const projects = ORDER.map((id) => ({ id, name: NAMES[id], defaultDirs: {}, createdAt: "", updatedAt: "" }));

/** `change(pages, home)`: what this test's Core answers instead, before the first read. */
async function mount({ language = "en", hold = false, change = () => {} } = {}) {
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => errors.push(e.message));
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: "http://127.0.0.1:4317/", runScripts: "outside-only", pretendToBeVisual: true, virtualConsole: vc,
  });
  const w = dom.window;
  w.localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
  w.matchMedia = (media) => ({ media, matches: false, addEventListener() {}, removeEventListener() {} });
  const streams = [];
  w.EventSource = class { constructor() { streams.push(this); } addEventListener() {} close() {} };
  w.HTMLElement.prototype.scrollIntoView = function () {};
  w.HTMLElement.prototype.scrollTo = function () {};
  let visibility = "visible";
  Object.defineProperty(w.document, "visibilityState", { configurable: true, get: () => visibility });
  const state = { pages: pages(), home: home(), hold, held: [], reads: [], flying: 0, most: 0, bytes: 0 };
  change(state.pages, state.home);
  const respond = (value, status = 200) => {
    const text = JSON.stringify(value);
    return { ok: status === 200, status, json: async () => JSON.parse(text), text: async () => text, length: text.length };
  };
  w.fetch = async (url, init = {}) => {
    const method = init.method || "GET";
    if (url.endsWith("/api/workspace")) return respond({ workspace: { id: "ws-sum" }, projects, agents, runtime: { connected: true }, defaultCwd: "/w" });
    if (url.endsWith("/api/home")) return respond(state.home);
    if (url.endsWith("/api/machine-load")) return respond({ at: at(0), cpu: { cores: 8, totalPct: 5 }, memory: { totalMiB: 1, usedMiB: 1, availableMiB: 0 }, gpus: null, jobs: [] });
    if (url.endsWith("/api/machine-live")) return respond({ machines: [] });
    if (url.endsWith("/api/machines")) return respond({ machines: [] });
    if (/\/front-desk$/.test(url)) return respond({ version: 1, agentId: "l", effectiveAgentId: "l" });
    const requests = url.match(/\/api\/projects\/([^/]+)\/requests$/);
    if (requests && method === "GET") {
      const id = decodeURIComponent(requests[1]);
      const read = { id, aborted: false, answered: false };
      state.reads.push(read);
      state.flying += 1;
      state.most = Math.max(state.most, state.flying);
      try {
        if (state.hold) {
          await new Promise((release, refuse) => {
            state.held.push({ id, release });
            init.signal?.addEventListener("abort", () => refuse(new w.DOMException("Aborted", "AbortError")));
          });
        }
        if (init.signal?.aborted) throw new w.DOMException("Aborted", "AbortError");
        const page = state.pages[id];
        const answer = page.status ? respond(page.body, page.status) : respond(page);
        state.bytes += answer.length;
        read.answered = true;
        return answer;
      } catch (error) {
        read.aborted = true;
        throw error;
      } finally {
        state.flying -= 1;
      }
    }
    if (/\/api\/projects\/[^/]+\/requests\?/.test(url)) return respond({ requests: [], hasMore: false });
    if (url.endsWith("/api/collaboration/github_repositories")) return respond({ repositories: [], links: [] });
    return respond({});
  };
  const doc = w.document;
  const button = (text) => [...doc.querySelectorAll("button")].find((b) => b.textContent.trim().startsWith(text));
  w.eval(bundle);
  await waitFor(() => button("Home"), "the toolbar is drawn");
  button("Home").click();
  // Its projects, or the error screen Home falls to when it cannot draw them (each test says which it expects).
  await waitFor(() => doc.querySelector("[data-project-row]") || doc.querySelector("#app-recovery-title"), "Home read its projects");
  const cardOf = (id) => doc.querySelector(`[data-project-row="${id}"] .project-list-card`);
  const p = {
    w, doc, state, errors, button, cardOf,
    text: (id) => cardOf(id)?.textContent.replace(/\s+/g, " ").trim() ?? "",
    summary: (id) => cardOf(id)?.dataset.summary,
    label: (id) => cardOf(id)?.querySelector(".project-list-open").getAttribute("aria-label"),
    readsOf: (id) => state.reads.filter((r) => r.id === id).length,
    /** How many reads each project had since `from` (an index into reads). */
    since: (from) => Object.fromEntries(ORDER.map((id) => [id, state.reads.slice(from).filter((r) => r.id === id).length])),
    event: (value) => streams.at(-1)?.onmessage?.({ data: JSON.stringify(value), lastEventId: "" }),
    openStream() {
      const stream = streams.at(-1);
      stream.readyState = 1;
      stream.onopen?.({});
      stream.onmessage?.({ data: JSON.stringify({ type: "resumed", from: "e-0" }), lastEventId: "" });
    },
    setVisibility(value) {
      visibility = value;
      doc.dispatchEvent(new w.Event("visibilitychange"));
    },
    async release(id) {
      const i = state.held.findIndex((h) => id === undefined || h.id === id);
      assert.ok(i >= 0, `a held read of ${id ?? "any project"}`);
      const [h] = state.held.splice(i, 1);
      h.release();
      await pause(30);
    },
    settled: () => ORDER.every((id) => ["open", "empty", "failed"].includes(cardOf(id)?.dataset.summary)),
    // Once what the page started has ended: nothing of it runs on a closed window.
    async close() {
      state.hold = false;
      for (const h of state.held.splice(0)) h.release();
      await waitFor(() => state.flying === 0, "no read on its way", 3);
      await pause(300);
      w.close();
    },
  };
  return p;
}
const settle = (p) => waitFor(() => p.settled() && p.state.flying === 0, "every card read its project");
const none = Object.fromEntries(ORDER.map((id) => [id, 0]));

test("each card counts its requests from Core's raw answer: every case of design D §4, in English", async () => {
  const p = await mount();
  try {
    await settle(p);
    assert.equal(p.text("p-mix"), "Atlas3 open1 request needs you2 in progressof which 1 waiting");
    assert.equal(p.label("p-mix"), "Open Atlas's project page. 3 open, 1 request needs you, 2 in progress, of which 1 waiting.");
    // The bar's parts in proportion: need you, waiting on a condition, the rest in progress.
    const parts = [...p.cardOf("p-mix").querySelectorAll(".project-summary-part")].map((el) => [el.className.replace("project-summary-part is-", ""), el.style.flexGrow]);
    assert.deepEqual(parts, [["needs", "1"], ["waiting", "1"], ["doing", "1"]]);
    // No kept from Core and more pages: what was read is the least there is, the read count beside it.
    assert.equal(p.text("p-nokept"), "Beacon15+ open15 in progressCounted from the 20 requests read");
    // An explicit, empty kept: none older goes on, so the count is whole.
    assert.equal(p.text("p-emptykept"), "Cedar4 open4 in progress");
    // 50 kept, as many as Core lists: 61 open of the 70 read, not 70.
    assert.equal(p.text("p-full"), "Delta61+ open61 in progressCounted from the 70 requests read");
    assert.equal(p.label("p-full"), "Open Delta's project page. 61+ open, 61 in progress, Counted from the 70 requests read.");
    // None open among those read, and more pages: never "No open requests".
    assert.equal(p.text("p-alldone"), "EmberNone open in the 20 requests read");
    assert.ok(p.cardOf("p-alldone").querySelector(".project-summary-bar.is-empty"), "the dashed bar");
    assert.equal(p.text("p-none"), "FjordNo requests yet");
    // Never read: said so, with its own Retry outside the button that opens the page.
    assert.equal(p.summary("p-fail"), "failed");
    assert.equal(p.text("p-fail"), "GroveCouldn't read requestsRetry");
    const retry = p.cardOf("p-fail").querySelector(".project-list-retry");
    assert.equal(retry.closest(".project-list-open"), null);
    assert.equal(retry.getAttribute("aria-label"), "Read Grove's requests again");
    // The whole card still opens the page; its name in full for the app's tip (Tip, shown while the name is cut, which
    // project-summary-check opens in Chromium), never a native title (YN-44, native-titles.test.mjs).
    const name = p.cardOf("p-full").querySelector(".project-list-name");
    assert.equal(name.textContent, "Delta");
    assert.equal(name.hasAttribute("title"), false);
    assert.deepEqual(p.errors, []);
  } finally {
    await p.close();
  }
});

test("in Chinese: the same cases in design D §6's words", async () => {
  const p = await mount({ language: "zh-Hans" });
  try {
    await settle(p);
    assert.equal(p.text("p-mix"), "Atlas3 项未完成1 个请求等你2 进行中其中 1 等条件");
    assert.equal(p.label("p-mix"), "打开 Atlas 的项目页。3 项未完成，1 个请求等你，2 进行中，其中 1 等条件。");
    assert.equal(p.text("p-full"), "Delta61+ 项未完成61 进行中只数了读到的 70 条请求");
    assert.equal(p.text("p-alldone"), "Ember读到的 20 条请求里没有未完成的");
    assert.equal(p.text("p-none"), "Fjord还没有请求");
    assert.equal(p.text("p-fail"), "Grove请求读取失败重试");
  } finally {
    await p.close();
  }
});

test("the first showing reads each project once, two at a time, in Project Priority, each saying it reads meanwhile", async () => {
  const p = await mount({ hold: true });
  try {
    await waitFor(() => p.state.held.length === 2, "two reads on their way");
    await pause(150);
    assert.deepEqual(p.state.held.map((h) => h.id), ["p-mix", "p-nokept"], "the first two in Project Priority, no third");
    assert.equal(p.summary("p-full"), "reading");
    assert.equal(p.text("p-full"), "DeltaReading requests…");
    assert.equal(p.label("p-full"), "Open Delta's project page. Reading requests…");
    for (let i = 0; i < ORDER.length; i++) {
      await waitFor(() => p.state.held.length > 0, "a read held");
      assert.ok(p.state.flying <= 2);
      await p.release();
    }
    p.state.hold = false;
    await settle(p);
    assert.deepEqual(p.since(0), Object.fromEntries(ORDER.map((id) => [id, 1])), "once each");
    assert.equal(p.state.most, 2, "never more than two at once");
  } finally {
    await p.close();
  }
});

test("Core's change of one project reads only that one; Agent, Job, task and executor changes read none", async () => {
  const p = await mount();
  try {
    await settle(p);
    p.openStream();
    let from = p.state.reads.length;
    p.state.pages["p-mix"].requests[2] = done(1);
    p.event({ type: "workspace.changed", scope: "requests", projectId: "p-mix" });
    await waitFor(() => p.readsOf("p-mix") === 2 && p.state.flying === 0, "p-mix read again");
    assert.deepEqual(p.since(from), { ...none, "p-mix": 1 });
    await waitFor(() => p.text("p-mix") === "Atlas2 open1 request needs you1 in progressof which 1 waiting", "R-1 done, no longer counted");
    from = p.state.reads.length;
    p.event({ type: "workspace.changed", scope: "brief", projectId: "p-full" });
    await waitFor(() => p.readsOf("p-full") === 2, "p-full read again for its Brief");
    await pause(100);
    assert.deepEqual(p.since(from), { ...none, "p-full": 1 });
    // What reads nothing: an Agent, Jobs, a task's row, an executor, a Brief change of no project, the stream's polls.
    from = p.state.reads.length;
    p.event({ type: "agent.changed", agentId: "l", lastSeq: 2 });
    p.event({ type: "workspace.changed", scope: "jobs" });
    p.event({ type: "workspace.changed", scope: "collaboration", tasks: true });
    p.event({ type: "workspace.changed", scope: "executors" });
    p.event({ type: "workspace.changed", scope: "brief" });
    p.event({ type: "workspace.changed", scope: "projects" });
    await pause(1600);
    assert.deepEqual(p.since(from), none, "nothing read");
    // A reset of the stream may have dropped a change: each project once more.
    from = p.state.reads.length;
    p.event({ type: "reset", reason: "lagged" });
    await waitFor(() => p.state.reads.length - from === ORDER.length && p.state.flying === 0, "every project read once more");
    assert.deepEqual(p.since(from), Object.fromEntries(ORDER.map((id) => [id, 1])));
  } finally {
    await p.close();
  }
});

test("a project changed again while it is read is read once more after, never twice at once", async () => {
  const p = await mount();
  try {
    await settle(p);
    p.openStream();
    p.state.hold = true;
    const from = p.state.reads.length;
    p.event({ type: "workspace.changed", scope: "requests", projectId: "p-mix" });
    await waitFor(() => p.state.held.length === 1, "its read on its way");
    p.event({ type: "workspace.changed", scope: "requests", projectId: "p-mix" });
    p.event({ type: "workspace.changed", scope: "brief", projectId: "p-mix" });
    p.event({ type: "workspace.changed", scope: "requests", projectId: "p-mix" });
    await pause(100);
    assert.equal(p.state.held.length, 1, "not a second read beside it");
    // Kept as read while it reads again: no flash back to Reading.
    assert.equal(p.summary("p-mix"), "open");
    await p.release("p-mix");
    await waitFor(() => p.state.held.length === 1, "one more read after it");
    await p.release("p-mix");
    await pause(150);
    assert.deepEqual(p.since(from), { ...none, "p-mix": 2 });
  } finally {
    await p.close();
  }
});

test("while the page is hidden nothing is read; shown again, only the projects that changed meanwhile", async () => {
  const p = await mount();
  try {
    await settle(p);
    p.openStream();
    const from = p.state.reads.length;
    p.setVisibility("hidden");
    p.event({ type: "workspace.changed", scope: "requests", projectId: "p-none" });
    p.event({ type: "workspace.changed", scope: "brief", projectId: "p-emptykept" });
    p.event({ type: "workspace.changed", scope: "requests", projectId: "p-none" });
    await pause(300);
    assert.deepEqual(p.since(from), none, "nothing while hidden");
    p.setVisibility("visible");
    await waitFor(() => p.state.reads.length - from === 2 && p.state.flying === 0, "the two read");
    assert.deepEqual(p.since(from), { ...none, "p-none": 1, "p-emptykept": 1 });
  } finally {
    await p.close();
  }
});

test("Retry reads its project alone; Refresh on Home reads every project once", async () => {
  const p = await mount();
  try {
    await settle(p);
    p.openStream();
    let from = p.state.reads.length;
    p.state.pages["p-fail"] = { requests: [going(2), done(1)], hasMore: false, kept: [] };
    p.state.hold = true;
    p.cardOf("p-fail").querySelector(".project-list-retry").click();
    await waitFor(() => p.state.held.length === 1, "its read");
    assert.equal(p.summary("p-fail"), "reading", "reading again, not failed");
    p.state.hold = false;
    await p.release("p-fail");
    await waitFor(() => p.summary("p-fail") === "open", "read");
    assert.equal(p.text("p-fail"), "Grove1 open1 in progress");
    assert.equal(p.cardOf("p-fail").querySelector(".project-list-retry"), null);
    assert.deepEqual(p.since(from), { ...none, "p-fail": 1 });
    // A later failure keeps the numbers read, until the next reason to read.
    p.state.pages["p-fail"] = { status: 503, body: { error: "busy" } };
    p.event({ type: "workspace.changed", scope: "requests", projectId: "p-fail" });
    await waitFor(() => p.readsOf("p-fail") === 3 && p.state.flying === 0, "read and failed");
    await pause(50);
    assert.equal(p.text("p-fail"), "Grove1 open1 in progress");
    from = p.state.reads.length;
    p.button("Refresh Home")?.click() ?? p.doc.querySelector('[aria-label="Refresh Home"]').click();
    await waitFor(() => p.state.reads.length - from === ORDER.length && p.state.flying === 0, "every project once");
    assert.deepEqual(p.since(from), Object.fromEntries(ORDER.map((id) => [id, 1])));
    assert.ok(p.state.most <= 2);
  } finally {
    await p.close();
  }
});

test("leaving Home stops the reads on their way; an answer after that never lands, and the project is read on the way back", async () => {
  const p = await mount();
  try {
    await settle(p);
    p.openStream();
    p.state.hold = true;
    p.event({ type: "workspace.changed", scope: "requests", projectId: "p-emptykept" });
    await waitFor(() => p.state.held.length === 1, "its read on its way");
    const stopped = p.state.reads.at(-1);
    // Into another project's page: the list leaves the screen.
    p.state.hold = false;
    p.cardOf("p-none").querySelector(".project-list-open").click();
    await waitFor(() => p.doc.querySelector('[data-project-home="p-none"]'), "p-none's page");
    await waitFor(() => stopped.aborted, "the read was stopped");
    p.state.pages["p-emptykept"] = { requests: [going(9), going(8)], hasMore: false, kept: [] };
    // Late, after it was stopped: its answer goes nowhere.
    await p.release("p-emptykept");
    const from = p.state.reads.length;
    p.state.hold = true;
    p.button("Home").click();
    await waitFor(() => p.cardOf("p-emptykept") && p.state.held.length === 1, "the whole of Home, reading that project again");
    // The card shows what it had while it reads that project again, and only it among the list's.
    assert.equal(p.text("p-emptykept"), "Cedar4 open4 in progress");
    p.state.hold = false;
    await p.release("p-emptykept");
    await waitFor(() => p.text("p-emptykept") === "Cedar2 open2 in progress", "read again on the way back");
    await pause(100);
    assert.deepEqual(p.since(from), { ...none, "p-emptykept": 1 });
  } finally {
    await p.close();
  }
});

test("a card's numbers are its page's: the Requests tab and the Needs you group", async () => {
  const p = await mount();
  try {
    await settle(p);
    for (const [id, open, needs, doing] of [["p-mix", 3, 1, 2], ["p-full", 61, 0, 61]]) {
      assert.match(p.text(id), new RegExp(`^${NAMES[id]}${open}\\+? open`));
      p.cardOf(id).querySelector(".project-list-open").click();
      const page = () => p.doc.querySelector(`[data-project-home="${id}"]`);
      await waitFor(() => page()?.querySelector(".project-view-count") && page().querySelector("[data-block-key]"), `${id}'s requests`);
      assert.equal(page().querySelector(".project-view-count").textContent.trim(), String(open), `${id}: the Requests tab`);
      const needsGroup = page().querySelector('.request-group[data-group="needs"]');
      assert.equal(needsGroup ? needsGroup.querySelectorAll("[data-block-key]").length : 0, needs, `${id}: the Needs you group`);
      assert.equal(page().querySelector('.request-group[data-group="doing"] .request-group-title span')?.textContent.trim(), String(doing),
        `${id}: the In progress group`);
      p.button("Home").click();
      await waitFor(() => p.cardOf(id), "the whole of Home");
    }
  } finally {
    await p.close();
  }
});

// R-115 #16117: one project's first page with a request that is not whole (no notes, which Core always gives; a list of
// another type) is that project's failed read, as design D §4 says of one Core refused: never the whole of Home.
const without = (r, field) => { const copy = { ...r }; delete copy[field]; return copy; };
test("a project whose first page has a request not whole fails its own card alone; Retry reads it, a later one keeps the numbers", async () => {
  const p = await mount({
    change(pages, home) {
      // Cedar: a request on its page without notes; Ember: one kept beside its page whose notes are not a list.
      pages["p-emptykept"] = { requests: [going(90), without(going(89), "notes"), going(88)], hasMore: true, kept: [] };
      pages["p-alldone"] = { requests: [going(60), done(59)], hasMore: true, kept: [{ ...going(12), notes: null }] };
      home.needsYou = [{ kind: "ask", projectId: "p-mix", agentId: "l", agentName: "Dev Lead", sectionKey: "t-3/ask", title: "Decide t-3/ask?", since: at(20) }];
    },
  });
  try {
    await waitFor(() => p.doc.querySelector("#app-recovery-title") || (p.settled() && p.state.flying === 0), "every card read its project");
    assert.equal(p.doc.querySelector("#app-recovery-title"), null, "Home, not its error screen");
    assert.deepEqual([p.summary("p-emptykept"), p.summary("p-alldone"), p.summary("p-mix")], ["failed", "failed", "open"],
      "only the two projects with a request not whole say they could not read");
    assert.equal(p.text("p-emptykept"), "CedarCouldn't read requestsRetry");
    assert.equal(p.text("p-alldone"), "EmberCouldn't read requestsRetry");
    assert.equal(p.label("p-emptykept"), "Open Cedar's project page. Couldn't read requests.");
    // Never counted as none, nor as what was read of it.
    assert.equal(p.cardOf("p-emptykept").querySelector(".project-summary-bar"), null);
    // Every other card as it is with nothing wrong, and Needs you above them.
    assert.equal(p.text("p-mix"), "Atlas3 open1 request needs you2 in progressof which 1 waiting");
    assert.equal(p.text("p-full"), "Delta61+ open61 in progressCounted from the 70 requests read");
    assert.equal(p.text("p-none"), "FjordNo requests yet");
    assert.equal(p.text("p-fail"), "GroveCouldn't read requestsRetry");
    assert.ok(p.doc.querySelector('.home-needs-you [data-needs-you]'), "Needs you lists its Ask");
    assert.deepEqual(p.since(0), Object.fromEntries(ORDER.map((id) => [id, 1])), "each project read once");
    // Another card still opens its page, and the way back is Home with each card as it was.
    p.cardOf("p-mix").querySelector(".project-list-open").click();
    await waitFor(() => p.doc.querySelector('[data-project-home="p-mix"]'), "Atlas's page");
    p.button("Home").click();
    await waitFor(() => p.cardOf("p-emptykept") && p.summary("p-emptykept") === "failed", "the whole of Home again");
    p.openStream();
    // Retry reads Cedar alone; whole again (no notes yet is an empty list), it counts.
    let from = p.state.reads.length;
    p.state.pages["p-emptykept"] = { requests: [going(90), { ...going(89), notes: [] }, going(88)], hasMore: true, kept: [] };
    p.cardOf("p-emptykept").querySelector(".project-list-retry").click();
    await waitFor(() => p.summary("p-emptykept") === "open", "Cedar read again");
    assert.equal(p.text("p-emptykept"), "Cedar3 open3 in progress");
    assert.equal(p.cardOf("p-emptykept").querySelector(".project-list-retry"), null);
    await pause(100);
    assert.deepEqual(p.since(from), { ...none, "p-emptykept": 1 });
    // Read before, then a page not whole: the numbers read stay, until the next read that is.
    from = p.state.reads.length;
    p.state.pages["p-mix"] = { ...p.state.pages["p-mix"], kept: [without(going(40), "notes")] };
    p.event({ type: "workspace.changed", scope: "requests", projectId: "p-mix" });
    await waitFor(() => p.since(from)["p-mix"] === 1 && p.state.flying === 0, "Atlas read again");
    await pause(80);
    assert.equal(p.summary("p-mix"), "open");
    assert.equal(p.text("p-mix"), "Atlas3 open1 request needs you2 in progressof which 1 waiting");
    assert.deepEqual(p.since(from), { ...none, "p-mix": 1 });
    p.state.pages["p-mix"] = { ...p.state.pages["p-mix"], kept: [going(40)] };
    p.event({ type: "workspace.changed", scope: "requests", projectId: "p-mix" });
    await waitFor(() => p.text("p-mix") === "Atlas4 open1 request needs you3 in progressof which 1 waiting", "Atlas counts R-40 once it is whole");
    assert.equal(p.doc.querySelector("#app-recovery-title"), null);
    assert.deepEqual(p.errors, []);
  } finally {
    await p.close();
  }
});
