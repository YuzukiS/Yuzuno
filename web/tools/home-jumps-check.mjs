// YN-86: Home's own jumps and a report's opened receipt, in Chromium, on a
// production build with every API answered here by a stand-in Core that
// keeps the receipts it is sent (no Core, no GitHub, nobody's data), as the
// jumps are since R-70 (YN-254): the whole of Home shows its bar only while
// an Ask waits, with Asks and My widgets; a project's page has Asks and
// Latest report, the project's report updated last, beside its Requests |
// Conversation switch (R-36). A long whole Home and a long project's page,
// on a wide window and a phone: the bar stays at the top of Home's own
// scroller wherever it is scrolled, each jump lands its target clear of the
// bar (the report under Other, folded by hand, opened at once), nothing
// scrolls sideways, and a report over the page hides it. On a new device's
// default layout, which shows no widget (R-70), an Ask waiting gives the
// whole of Home a bar of Asks alone, no My widgets jump and no widget, and
// Asks still lands on the Ask. With no Ask waiting, the whole of Home has no
// bar though Machines is on show, and a project's page's jumps, with no Ask
// and no report, say why and do nothing. A report opened, closed and read
// again, by this client and a second one, is no longer New and stays on its
// page. Screenshots for review.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/home-jumps-check.mjs
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { chromium } from "playwright-core";
import { idleJobsBudget, noCiRuns, noJobs, noLiveJobs, noReviews, unmanagedUpdates } from "./browser-fixtures.mjs";

assert.ok(process.env.YUZUNO_UI_DIST, "Use an isolated build");
const dist = resolve(process.env.YUZUNO_UI_DIST);
assert.notEqual(dist, resolve("dist"));
const output = resolve(process.env.YUZUNO_BROWSER_OUTPUT || "../target/yn86/browser");
await mkdir(output, { recursive: true });
const report = { checks: [], errors: [], writes: [], unexpected: [], screenshots: [] };
const check = (name, extra = {}) => {
  report.checks.push({ name, ...extra });
  console.log(`PASS ${name}`);
};
const shot = async (target, name) => {
  await target.screenshot({ path: resolve(output, name) });
  report.screenshots.push(name);
};

const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const agent = { id: "a", name: "Mori", status: "idle", harness: "codex", cwd: "/fixture", model: "gpt-6", projectId: "p1", color: "sage",
  createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0, lastSeq: 1, reviewedSeq: 1, goal: "", connectionState: "connected" };
const names = { p1: "atlas-notes", p2: "orbit-lab", p3: "tidepool", p4: "basalt", p5: "cirrus", p6: "delta-maps", p7: "ember", p8: "fjord",
  p9: "garnet", p10: "heron" };
const projects = Object.entries(names).map(([id, name]) => ({ id, name, defaultDirs: { local: "/fixture" }, createdAt: "", updatedAt: "" }));
const owner = { agentId: "a", name: "Mori", state: "active" };
const node = (type, props, children) => (children ? { type, props, children } : { type, props });
const body = (text) => ({ root: "body", elements: {
  body: node("BriefBody", { summary: { lead: "lead" } }, ["lead", "notes"]),
  lead: node("Markdown", { text }),
  notes: node("Markdown", { text: Array.from({ length: 6 }, (_, i) => `Synthetic note ${i + 1}: a sample of 40 runs.`).join("\n\n") }),
} });
let nextId = 1;
const reportSection = (key, title, minutes, extra = {}) => ({ id: nextId++, key, kind: "report", title, version: 1, owner, updatedAt: ago(minutes),
  updatedTurnId: "t1", body: body(`${title}: the synthetic result holds on the sample.`), attachments: [], refs: {}, seen: null, history: false, ...extra });
const ask_ = (key, title) => ({ ...reportSection(key, title, 30), kind: "ask", body: { root: "b", elements: { b: node("BriefBody", {}, []) } },
  ask: { question: `${title}?`, reply: { options: [{ id: "a", label: "Option A" }, { id: "b", label: "Option B" }], freeText: true }, state: "open" } });
/** A request of the project's in progress, no card of it yet: the page is its requests (R-70). */
const request = (n) => ({ id: `q-${n}`, n, text: `Synthetic request ${n}, please`, textBlocks: null, images: [], files: [], title: `Synthetic request ${n}`,
  createdAt: ago(600 - n), messageId: `m${n}`, delivery: "accepted", frontAgentId: "a", state: "doing", replies: [], routes: [], cards: [],
  progress: { cards: 0, ended: 0 }, lines: [], notes: [{ note: `R-${n} is in progress on a synthetic sample.`, by: { agentId: "a", name: "Mori" }, at: ago(60) }] });

/**
 * A long whole Home and a long project's page: two Asks of atlas-notes waiting, ten projects; on atlas-notes' page eight
 * requests in progress, then Other with its reports, the newest last updated among them.
 */
function longHome() {
  nextId = 1;
  const sections = {
    p1: [ask_("decide-layout", "Which layout"), ask_("decide-rows", "How many rows"),
      ...Array.from({ length: 8 }, (_, i) => reportSection(`eval-${i}`, `Evaluation ${i + 1}`, 120 + i)), reportSection("fresh", "Fresh comparison", 2)],
    p2: Array.from({ length: 8 }, (_, i) => reportSection(`sweep-${i}`, `Sweep ${i + 1}`, 200 + i)),
    p3: Array.from({ length: 4 }, (_, i) => reportSection(`older-${i}`, `Older note ${i + 1}`, 400 + i)),
    ...Object.fromEntries(Object.keys(names).slice(3).map((id) => [id, []])),
  };
  const needsYou = sections.p1.filter((s) => s.kind === "ask").map((s) => ({ kind: "ask", projectId: "p1", agentId: "a", agentName: "Mori",
    sectionKey: s.key, title: s.title, since: ago(30) }));
  return { sections, needsYou, opened: {}, requests: { p1: Array.from({ length: 8 }, (_, i) => request(8 - i)) } };
}
/** Nothing to jump to on a project's page: one status, no Ask, no report. (My widgets as `open` arranges it.) */
function emptyHome() {
  nextId = 1;
  return { sections: { p1: [{ ...reportSection("load", "Load", 5), kind: "status", status: { asOf: ago(5), validFor: 86400, stale: false } }] },
    needsYou: [], opened: {}, requests: {} };
}
/** Core's Home read of `state`, with each live section's receipt as Core keeps it. */
function homeRead(state) {
  const ids = Object.keys(state.sections);
  return {
    generatedAt: ago(0), order: ids, needsYou: state.needsYou,
    projects: ids.map((id) => {
      const sections = state.sections[id].map((s) => ({ ...s, opened: state.opened[s.id] ?? null }));
      return { project: { id, name: names[id] }, agents: { working: 0, idle: 1, waiting: 0, error: 0, offline: 0, total: 1 },
        errors: [], pending: [], jobs: [], missing: [], brief: { version: 4, history: [], sections },
        unseen: sections.filter((s) => Math.max(s.seen?.version ?? 0, s.opened?.version ?? 0) < s.version).length };
    }),
  };
}
const machineLoad = { at: ago(0), cpu: { cores: 8, totalPct: 20, jobsPct: 5, agentsPct: null, otherPct: null },
  memory: { totalMiB: 32768, usedMiB: 9000, availableMiB: 23768, jobsMiB: 0, agentsMiB: null }, gpus: null, jobs: [] };

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });
/** `layout`: "machines", the user put Machines on show in My widgets earlier on this device; "default", a new device's
 * layout, none saved, which shows no widget (R-70). */
async function open(state, viewport, { label, layout = "machines" } = {}) {
  const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height }, hasTouch: viewport.touch,
    isMobile: viewport.touch, reducedMotion: "reduce" });
  const page = await context.newPage();
  await page.addInitScript((machines) => {
    window.EventSource = class { close() {} };
    localStorage.setItem("yuzuno.appearance", JSON.stringify({ theme: "light", fontSize: 16, palette: "garden" }));
    // Machines put on show earlier: kept as it is, so that a reload reads the same layout.
    if (machines && !localStorage.getItem("yuzuno.homeWidgets.ws-jumps"))
      localStorage.setItem("yuzuno.homeWidgets.ws-jumps", JSON.stringify({ order: ["machines"], hidden: [], pins: [] }));
  }, layout === "machines");
  page.on("pageerror", (error) => report.errors.push(`${label}: ${error.message}`));
  await page.route("**/*", async (route) => {
    const request = route.request(), url = new URL(request.url()), method = request.method(), path = url.pathname;
    assert.equal(url.hostname, "yuzuno-home-jumps.test");
    if (method === "POST" && path === "/api/collaboration/github_repositories") return route.fulfill({ json: { repositories: [], links: [] } });
    const receipt = path.match(/^\/api\/projects\/(p\d)\/brief\/opened$/);
    if (method === "POST" && receipt) {
      const sent = request.postDataJSON();
      report.writes.push({ label, method, path, body: sent });
      const live = state.sections[receipt[1]]?.find((s) => s.id === sent.sectionId && s.key === sent.key && s.version === sent.version);
      if (sent.workspaceId !== "ws-jumps" || !live) return route.fulfill({ status: 400, json: { error: "version_changed: not live. Nothing was recorded." } });
      const recorded = (state.opened[live.id]?.version ?? 0) < live.version;
      if (recorded) state.opened[live.id] = { version: live.version, at: ago(0) };
      return route.fulfill({ json: { projectId: receipt[1], sectionId: live.id, key: live.key, version: live.version, at: state.opened[live.id].at, recorded } });
    }
    if (method !== "GET") {
      report.writes.push({ label, method, path });
      return route.fulfill({ json: {} });
    }
    if (path === "/api/agents/a/codex/mcp") return route.fulfill({ status: 404, json: { error: "not in the fixture" } });
    const requests = path.match(/^\/api\/projects\/(p\d+)\/requests$/);
    if (requests) return route.fulfill({ json: { requests: state.requests[requests[1]] ?? [], hasMore: false } });
    const desk = path.match(/^\/api\/projects\/(p\d+)\/front-desk$/);
    if (desk) return route.fulfill({ json: { version: 1, agentId: "a", effectiveAgentId: "a" } });
    const json = {
      "/api/workspace": { workspace: { id: "ws-jumps" }, agents: [agent], projects, runtime: { connected: true }, defaultCwd: "/fixture" },
      "/api/agents/a": { agent, pending: [], messageReceipts: [], artifacts: [], turns: [] }, "/api/agents/a/reading": { handoff: null },
      "/api/home": path === "/api/home" ? homeRead(state) : null, "/api/machine-load": machineLoad,
      "/api/machines": { machines: [] }, "/api/updates": unmanagedUpdates, "/api/jobs/budget": idleJobsBudget, "/api/jobs": noJobs,
      "/api/jobs/live": noLiveJobs, "/api/ci": noCiRuns, "/api/ci/live": noCiRuns, "/api/reviews": noReviews,
      // The Agent list's waits (YN-51): none here.
      "/api/waits/live": { agents: {} },
      // The whole of Home since R-70 (YN-254): Needs you read on its own; the widgets Core reads in the background
      // (YN-296), none here.
      "/api/home/needs": path === "/api/home/needs" ? { generatedAt: ago(0), needsYou: state.needsYou } : null,
      "/api/widgets": { widgets: [] }, "/api/widget-keys": { keys: [] }, "/api/machine-live": { machines: [] },
      "/api/brief-refreshes": { total: { cards: 0, active: 0, weeklyRuns: 0 }, items: [] },
      // The accounts' allowances: none here.
      "/api/routing/allowances": path === "/api/routing/allowances" ? { at: ago(0), codex: [] } : null,
    }[path];
    if (json) return route.fulfill({ json });
    if (path.startsWith("/api/")) {
      report.unexpected.push(path);
      return route.fulfill({ json: {} });
    }
    const file = resolve(dist, `.${path === "/" ? "/index.html" : path}`);
    assert.ok(file.startsWith(dist + "/"));
    await route.fulfill({ body: await readFile(file), contentType: { ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
      ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png" }[extname(file)] });
  });
  // The whole of Home, from the address and the toolbar's Home, as a user opens it (the app may reopen the last
  // conversation): each project by name.
  const toHome = async () => {
    await page.goto("http://yuzuno-home-jumps.test/");
    await page.locator(".toolbar-nav .catchup-nav").first().click();
    await page.locator('.home-view .project-list-row[data-project-row="p1"]').waitFor();
  };
  await toHome();
  return { context, page, toHome };
}
/** atlas-notes' page, from its name on the whole of Home. */
async function toProject(page) {
  await page.locator('.home-view .project-list-row[data-project-row="p1"] .project-list-open').click();
  await page.locator('.home-view [data-project-home="p1"] .home-jumps').waitFor();
}
const other = (page) => page.locator('.home-view [data-project-home="p1"] .project-others');
/** Other on the project's page, opened by hand as a user does, when it is not. */
async function openOther(page) {
  await other(page).waitFor();
  if (!(await other(page).evaluate((el) => el.open))) await other(page).locator(":scope > summary").click();
  await other(page).locator("[data-section-key]").first().waitFor();
}
const card = (page, key) => page.locator(`.home-view [data-project-home="p1"] [data-section-key="${key}"]`);
const jump = (page, kind) => page.locator(`.home-view .home-jumps [data-jump="${kind}"]`);
const focusedKey = (page) => page.evaluate(() => document.activeElement?.dataset?.sectionKey ?? document.activeElement?.id ?? null);
/** Where the bar is, and whether it is at the top of Home's scroller and inside the window. */
const barPlace = (page) => page.evaluate(() => {
  const view = document.querySelector(".home-view"), bar = view.querySelector(".home-jumps");
  const v = view.getBoundingClientRect(), b = bar.getBoundingClientRect();
  return { atTop: Math.abs(b.top - v.top) <= 1, inWindow: b.top >= 0 && b.bottom <= innerHeight, bottom: b.bottom, scrollTop: view.scrollTop,
    scrolled: view.scrollTop > 0, max: view.scrollHeight - view.clientHeight };
});
/** Whether `selector`'s box is wholly below the bar and inside Home's scroller. */
const clearOfBar = (page, selector) => page.evaluate((selector) => {
  const view = document.querySelector(".home-view"), bar = view.querySelector(".home-jumps"), target = document.querySelector(selector);
  const v = view.getBoundingClientRect(), b = bar.getBoundingClientRect(), t = target.getBoundingClientRect();
  return { below: t.top >= b.bottom - 1, inView: t.top < v.bottom, top: t.top, barBottom: b.bottom };
}, selector);
const sideways = (page) => page.evaluate(() => {
  const view = document.querySelector(".home-view");
  return Math.max(document.documentElement.scrollWidth - innerWidth, view.scrollWidth - view.clientWidth);
});
const toBottom = (page) => page.evaluate(() => {
  const view = document.querySelector(".home-view");
  view.scrollTop = view.scrollHeight;
});

try {
  for (const viewport of [{ name: "wide", width: 1440, height: 900, touch: false }, { name: "phone", width: 390, height: 844, touch: true }]) {
    const state = longHome();
    const { context, page } = await open(state, viewport, { label: viewport.name });
    const v = viewport.name;
    // The whole of Home: Asks and My widgets while an Ask waits; Latest report is on a project's page (R-70).
    assert.deepEqual(await page.locator(".home-view .home-jumps button").allTextContents(), ["Asks2", "My widgets1"]);
    assert.equal(await page.locator(".toolbar .home-jumps, header.toolbar .home-jumps").count(), 0, "not in the app's toolbar");
    await shot(page, `${v}-top.png`);
    await toBottom(page);
    const bottom = await barPlace(page);
    assert.ok(bottom.scrolled && bottom.atTop && bottom.inWindow, `${v}: the bar at the bottom of a long Home ${JSON.stringify(bottom)}`);
    assert.equal(await jump(page, "asks").isVisible() && await jump(page, "widgets").isVisible(), true);
    await shot(page, `${v}-bottom-bar.png`);
    check(`${v}: the jumps stay at the top of the whole of Home's scroller at the bottom of a long page (scrolled ${bottom.scrollTop} of ${bottom.max} px)`);
    assert.ok(await sideways(page) <= 0, `${v}: no sideways scroll`);
    check(`${v}: nothing scrolls sideways on the whole of Home (${viewport.width} px)`);
    // The Asks, from the bottom each time: each press the next one in Needs you, each clear of the bar.
    for (const key of ["decide-layout", "decide-rows"]) {
      await toBottom(page);
      await jump(page, "asks").click();
      await page.waitForFunction((key) => document.activeElement?.closest(`.home-needs-you [data-section-key="${key}"]`), key);
      const place = await clearOfBar(page, `.home-needs-you [data-section-key="${key}"]`);
      assert.ok(place.below && place.inView, `${v}: ${key} clear of the bar ${JSON.stringify(place)}`);
    }
    check(`${v}: on the whole of Home, Asks goes to each open Ask in Needs you in turn, below the bar, focused`);
    await toBottom(page);
    await jump(page, "widgets").click();
    await page.waitForFunction(() => document.activeElement?.id === "home-widgets");
    const widgets = await clearOfBar(page, "#home-widgets");
    assert.ok(widgets.below && widgets.inView, `${v}: My widgets clear of the bar ${JSON.stringify(widgets)}`);
    check(`${v}: My widgets is reached and focused below the bar`);

    // The project's page: its jumps, then its Requests | Conversation switch, in one bar (R-36).
    await toProject(page);
    assert.deepEqual(await page.locator(".home-view .home-jumps .home-jumps-group button").allTextContents(), ["Asks2", "Latest report"]);
    assert.equal(await page.locator(".home-view .home-jumps").count(), 1, "one bar on the page");
    // Other opened and folded again by hand; then from the very bottom of the page.
    await openOther(page);
    await toBottom(page);
    const pageBottom = await barPlace(page);
    assert.ok(pageBottom.scrolled && pageBottom.atTop && pageBottom.inWindow, `${v}: the bar at the bottom of a long project's page ${JSON.stringify(pageBottom)}`);
    assert.equal(await jump(page, "asks").isVisible() && await jump(page, "report").isVisible(), true);
    await shot(page, `${v}-project-bottom-bar.png`);
    check(`${v}: the jumps stay at the top of Home's scroller at the bottom of a long project's page (scrolled ${pageBottom.scrollTop} of ${pageBottom.max} px)`);
    assert.ok(await sideways(page) <= 0, `${v}: no sideways scroll on the project's page`);
    check(`${v}: nothing scrolls sideways on the project's page (${viewport.width} px)`);
    await other(page).locator(":scope > summary").click();
    await page.waitForFunction(() => !document.querySelector('[data-project-home="p1"] .project-others').open);
    await toBottom(page);
    // The newest report, under Other folded: opened, scrolled to clear of the bar, focused, in one press.
    await jump(page, "report").click();
    await page.waitForFunction(() => document.activeElement?.dataset?.sectionKey === "fresh");
    assert.equal(await other(page).evaluate((el) => el.open), true, `${v}: Other opened`);
    const fresh = await clearOfBar(page, '[data-project-home="p1"] [data-section-key="fresh"]');
    assert.ok(fresh.below && fresh.inView, `${v}: the report clear of the bar ${JSON.stringify(fresh)}`);
    await shot(page, `${v}-latest-report.png`);
    check(`${v}: Latest report reaches the project's newest report under Other, folded, in one press, below the bar, focused`);
    // The Asks, from the bottom again: each press the next, each clear of the bar.
    for (const key of ["decide-layout", "decide-rows"]) {
      await toBottom(page);
      await jump(page, "asks").click();
      await page.waitForFunction((key) => document.activeElement?.closest(`[data-project-home="p1"] [data-section-key="${key}"]`), key);
      const place = await clearOfBar(page, `[data-project-home="p1"] [data-section-key="${key}"]`);
      assert.ok(place.below && place.inView, `${v}: ${key} clear of the bar ${JSON.stringify(place)}`);
    }
    check(`${v}: on the project's page, Asks goes to each open Ask in turn, below the bar, focused`);
    // Under a report, the page and its bar are hidden and out of reach.
    await card(page, "fresh").locator(".home-report-open").click();
    await page.locator(".home-report .report-head h1").waitFor();
    assert.equal(await page.locator(".home-view .home-jumps").isVisible(), false, `${v}: the bar is hidden under the report`);
    const covered = await page.evaluate(() => {
      const bar = document.querySelector(".home-jumps").getBoundingClientRect();
      const hit = document.elementFromPoint(bar.left + 10, bar.top + bar.height / 2);
      return { inReport: !!hit?.closest(".home-report"), inert: document.querySelector(".home-view").inert };
    });
    assert.ok(covered.inReport && covered.inert, `${v}: ${JSON.stringify(covered)}`);
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => !!document.activeElement?.closest(".home-jumps")), false, `${v}: Tab never reaches the bar`);
    await shot(page, `${v}-report-over-home.png`);
    check(`${v}: a report over the project's page hides the bar; nothing of it is reached`);
    await page.locator(".home-report .report-back").click();
    await page.locator(".home-report").waitFor({ state: "hidden" });
    await context.close();
  }

  // An Ask waiting and no widget on show, on a new device's default layout (R-70): the whole of Home's bar has Asks
  // alone, no My widgets jump and no widget; Asks still lands on the Ask, clear of the bar, focused.
  for (const viewport of [{ name: "wide", width: 1440, height: 900, touch: false }, { name: "phone", width: 390, height: 844, touch: true }]) {
    const v = viewport.name;
    const { context, page } = await open(longHome(), viewport, { label: `${v}-no-widgets`, layout: "default" });
    // Read through: the Asks in Needs you, the bar, and the layout (the header's My widgets, to organize them, is drawn
    // once the layout is read and shows none).
    await page.locator('.home-needs-you [data-section-key="decide-layout"]').waitFor();
    await jump(page, "asks").waitFor();
    await page.locator(".home-view .home-header .home-widgets-open").waitFor();
    const shape = await page.evaluate(() => ({
      jumps: [...document.querySelectorAll(".home-view .home-jumps [data-jump]")].map((el) => el.dataset.jump),
      widgets: document.querySelectorAll(".home-widget-column, #home-widgets, .home-widget-slot, .home-machines").length,
      saved: localStorage.getItem("yuzuno.homeWidgets.ws-jumps"),
    }));
    assert.deepEqual(shape, { jumps: ["asks"], widgets: 0, saved: null }, `${v}: Asks alone, no widget, no layout saved`);
    assert.deepEqual(await page.locator(".home-view .home-jumps button").allTextContents(), ["Asks2"]);
    await toBottom(page);
    await jump(page, "asks").click();
    await page.waitForFunction(() => document.activeElement?.closest('.home-needs-you [data-section-key="decide-layout"]'));
    const place = await clearOfBar(page, '.home-needs-you [data-section-key="decide-layout"]');
    assert.ok(place.below && place.inView, `${v}: decide-layout clear of the bar ${JSON.stringify(place)}`);
    assert.ok(await sideways(page) <= 0, `${v}: no sideways scroll`);
    await shot(page, `${v}-no-widgets-asks.png`);
    check(`${v}: an Ask waiting and no widget on show (a new device's layout): Asks alone in the bar, no My widgets jump or widget; Asks lands on the Ask, focused`, shape);
    await context.close();
  }

  // Nothing to go to: with no Ask waiting the whole of Home has no bar, Machines on show or not (R-70); on the
  // project's page, with no Ask and no report, each jump says why and goes nowhere.
  {
    const state = emptyHome();
    const { context, page } = await open(state, { width: 390, height: 844, touch: true }, { label: "empty" });
    await page.locator(".home-view .home-widget-column .home-machines").waitFor();
    assert.equal(await page.locator(".home-view .home-jumps").count(), 0, "no Ask waiting: no bar on the whole of Home, though Machines is on show");
    await shot(page, "phone-empty-home.png");
    await toProject(page);
    for (const [kind, why] of [["asks", "No Ask is waiting for you"], ["report", "No report on Home yet."]]) {
      assert.equal(await jump(page, kind).getAttribute("aria-disabled"), "true", kind);
      assert.ok((await jump(page, kind).getAttribute("aria-description")).startsWith(why), kind);
      // Where the page is, what has focus, and whether Other is open (it starts open on a page of no request).
      const place = () => page.evaluate(() => [document.querySelector(".home-view").scrollTop, document.activeElement?.dataset?.sectionKey ?? null,
        document.querySelector('[data-project-home="p1"] .project-others')?.open ?? null]);
      const before = await place();
      // Playwright waits for an aria-disabled control to be enabled: the press is forced, as a user's would land.
      await jump(page, kind).click({ force: true });
      assert.deepEqual(await place(), before, `${kind} goes nowhere and opens nothing`);
    }
    await shot(page, "phone-empty-bar.png");
    assert.ok(await sideways(page) <= 0);
    check("phone: with no open Ask the whole of Home has no bar, Machines on show; on the project's page, with no Ask and no report, each jump says why and does nothing");
    await context.close();
  }

  // Opened, closed and read again, here and by a second client: no longer New, still on Home, never marked seen.
  {
    const state = longHome();
    const wide = { width: 1440, height: 900, touch: false };
    const first = await open(state, wide, { label: "first" });
    const second = await open(state, wide, { label: "second" });
    for (const { page } of [first, second]) {
      await toProject(page);
      await openOther(page);
    }
    const isNew = async (page, key) => (await card(page, key).locator(".home-changed").count()) > 0;
    assert.equal(await isNew(first.page, "eval-0"), true);
    assert.equal(await isNew(second.page, "eval-0"), true);
    await card(first.page, "eval-0").locator(".home-report-open").click();
    await first.page.locator(".home-report .report-head h1").waitFor();
    await first.page.waitForFunction(() => !document.querySelector(".home-report .report-head .home-changed"));
    const receipts = report.writes.filter((w) => w.label === "first" && w.path === "/api/projects/p1/brief/opened");
    assert.equal(receipts.length, 1);
    assert.deepEqual(receipts[0].body, { workspaceId: "ws-jumps", sectionId: state.sections.p1[2].id, key: "eval-0", version: 1 });
    await first.page.locator(".home-report .report-back").click();
    await first.page.locator(".home-report").waitFor({ state: "hidden" });
    assert.equal(await isNew(first.page, "eval-0"), false, "back on Home, no longer New");
    assert.equal(await card(first.page, "eval-0").locator(".home-seen").count(), 1, "Seen still offered: the card stays");
    await shot(card(first.page, "eval-0"), "wide-opened-card.png");
    await first.toHome();
    await toProject(first.page);
    await openOther(first.page);
    assert.equal(await isNew(first.page, "eval-0"), false, "after a reload too");
    assert.equal(await card(first.page, "eval-0").count(), 1);
    // The second client, open all along: its next read has it, the card still where it was.
    await second.page.locator(".home-view .home-refresh").click();
    await second.page.waitForFunction(() => !document.querySelector('[data-project-home="p1"] [data-section-key="eval-0"] .home-changed'));
    assert.equal(await card(second.page, "eval-0").count(), 1);
    assert.equal(await isNew(second.page, "eval-1"), true, "another report stays New");
    assert.deepEqual(report.writes.filter((w) => w.label === "first" || w.label === "second").map((w) => w.path), ["/api/projects/p1/brief/opened"],
      "one receipt; nothing marked seen");
    check("open → back → reload and a second client: the report is no longer New, stays on its project's page, with one receipt and no Seen");
    await first.context.close();
    await second.context.close();
  }
} finally {
  await browser.close();
  await writeFile(resolve(output, "report.json"), JSON.stringify(report, null, 2));
}
assert.deepEqual(report.errors, []);
assert.deepEqual(report.unexpected, []);
console.log(`${report.checks.length} checks passed`);
