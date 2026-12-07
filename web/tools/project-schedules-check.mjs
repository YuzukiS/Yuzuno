// YN-264 (R-78) in Chromium: a Project's scheduled tasks in its page's right
// column, after its Jobs and GitHub, through the production build with every
// API answered here (no Core, no daily configuration, synthetic data):
//  - each schedule's title, its schedule in the words its card uses, and its
//    next run, or that it is paused and why; the ones on first; one Core paused
//    because its card was archived is left out, though its title is the same as
//    the weekly report's (as the real 996 and 997 were);
//  - a click opens the report: the one on Home, and the newest version Core
//    keeps of one the user marked seen;
//  - two Projects with the same name: each page lists only its own, and the
//    second never shows the first one's, not even for a moment; an empty one
//    says so in one line;
//  - a pause arrives through Core's event, never a timer: no read while
//    nothing changes;
//  - nothing past the column's border or the window, at 1920 (beside the
//    requests) and 390 (a phone, folded under them), in Chinese and English.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/project-schedules-check.mjs
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { idleJobsBudget, noCiRuns, noJobs, noLiveJobs, noReviews, unmanagedUpdates } from "./browser-fixtures.mjs";

assert.ok(process.env.YUZUNO_UI_DIST, "Use an isolated build");
const dist = resolve(process.env.YUZUNO_UI_DIST);
assert.notEqual(dist, resolve("dist"));
assert.ok(process.env.YUZUNO_BROWSER_OUTPUT, "Give an output directory");
const output = resolve(process.env.YUZUNO_BROWSER_OUTPUT);
await mkdir(output, { recursive: true });
const report = { task: "YN-264", runs: [], unexpected: [], errors: [],
  limits: ["Chromium only: not iOS Safari, not a real iPhone, not the native desktop window.", "Synthetic data; no Core."] };
const HOST = "localhost:47396";
const WS = "ws-schedules";
const now = Date.now();
const at = (minutes) => new Date(now + minutes * 60_000).toISOString();
// The Core host's clock is New York's here, as the real weekly report's is: its next run is the next Monday 09:00 there.
const NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const newYork = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", minute: "numeric", hourCycle: "h23" });
/** The next moment after now when New York's clock shows one of `hours` o'clock on one of `days` (1 is Monday). */
function nextAt(hours, days = [1, 2, 3, 4, 5, 6, 7]) {
  for (let t = Math.ceil(now / 3_600_000) * 3_600_000; t < now + 9 * 86_400_000; t += 3_600_000) {
    const part = Object.fromEntries(newYork.formatToParts(t).map((p) => [p.type, p.value]));
    if (Number(part.minute) === 0 && hours.includes(Number(part.hour)) && days.includes(NAMES.indexOf(part.weekday) + 1)) return new Date(t).toISOString();
  }
  throw new Error("no such time in the next nine days");
}

const base = {
  harness: "claude", model: "opus", color: "sage", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0,
  lastSeq: 4, reviewedSeq: 4, goal: "", connectionState: "connected", status: "idle", cwd: "/w/research", kind: "lead",
};
const agents = [{ ...base, id: "l", name: "Dev Lead", projectId: "p1" }, { ...base, id: "m", name: "Paper Lead", projectId: "p2" }];
// Two Projects with the same name, and one with no schedule.
const projects = [
  { id: "p1", name: "Research", defaultDirs: {}, createdAt: "", updatedAt: "" },
  { id: "p2", name: "Research", defaultDirs: {}, createdAt: "", updatedAt: "" },
  { id: "p3", name: "Docs", defaultDirs: {}, createdAt: "", updatedAt: "" },
];
const node = (type, props, children) => (children ? { type, props, children } : { type, props });
const spec = (text) => ({ root: "body", elements: { body: node("BriefBody", { summary: { lead: "lead" } }, ["lead"]), lead: node("Markdown", { text }) } });
const owner = (agentId, name) => ({ agentId, name, state: "active" });
const reason = (code, message, messageZh) => ({ code, message, messageZh });
const WEEKLY = "AI / Agent 技术周报 · Yuzuno";
const schedule = (extra) => ({
  version: 1, cadence: { every: "week", at: "09:00", days: [1] }, zone: "local", utcOffset: "-05:00",
  instruction: "Survey the past seven days.", enabled: true, pausedReason: null, weeklyRuns: 1, nextAt: nextAt([9], [1]),
  lastSlot: null, run: null, recent: [], failures: 0, waiting: null, versions: 1, createdAt: at(-60), createdBy: "l", updatedAt: at(-60), ...extra,
});
const weekly = schedule({});
const digest = schedule({ cadence: { every: "day", at: "08:00" }, weeklyRuns: 7, nextAt: nextAt([8]), versions: 3 });
// The two that are on, soonest first, as the page lists them.
const onFirst = [["997", weekly.nextAt], ["301", digest.nextAt]].sort((a, b) => Date.parse(a[1]) - Date.parse(b[1])).map(([id]) => id);
const nightly = schedule({ cadence: { every: "hours", at: "02:00", hours: 8 }, weeklyRuns: 21, enabled: false, nextAt: null,
  pausedReason: reason("failures", "Paused after 3 failures in a row", "连续失败 3 次，已自动暂停") });
const papers = schedule({ cadence: { every: "hours", at: "00:00", hours: 6 }, weeklyRuns: 28, nextAt: nextAt([0, 6, 12, 18]) });
const section = (key, id, title, by, extra = {}) => ({ id, key, kind: "report", title, version: 1, owner: by, updatedAt: at(-30),
  updatedTurnId: "t1", body: spec(`${title}: this issue's conclusion.`), attachments: [], refs: {}, seen: null, history: false, ...extra });
const lead = owner("l", "Dev Lead");
const state = { nightly: nightly, reads: 0, api: [] };
const home = () => ({
  generatedAt: at(0), order: ["p1", "p2", "p3"], needsYou: [],
  projects: [
    { project: { id: "p1", name: "Research" }, agents: { working: 0, idle: 1, waiting: 0, error: 0, offline: 0, total: 1 },
      contentEditors: { version: 1, editorAgentIds: ["l"] }, errors: [], pending: [], unseen: 0, missing: [],
      jobs: [{ id: "job-1", name: "weekly-survey", status: "running", agentId: "l", agentName: "Dev Lead" }],
      brief: { version: 7, sections: [
        section("ai-agent-weekly", 997, WEEKLY, lead, { refresh: weekly }),
        section("nightly", 300, "Nightly briefing", lead, { refresh: state.nightly }),
      ], history: [
        section("digest", 301, "Seen digest · Dec 7", lead, { version: 5, history: true, historyReason: "seen", seen: { version: 5, at: at(-10) }, refresh: digest }),
      ] } },
    { project: { id: "p2", name: "Research" }, agents: { working: 0, idle: 1, waiting: 0, error: 0, offline: 0, total: 1 },
      contentEditors: { version: 1, editorAgentIds: ["m"] }, errors: [], pending: [], unseen: 0, missing: [], jobs: [],
      brief: { version: 2, sections: [section("papers", 997, "Their papers", owner("m", "Paper Lead"), { refresh: papers })], history: [] } },
    { project: { id: "p3", name: "Docs" }, agents: { working: 0, idle: 0, waiting: 0, error: 0, offline: 0, total: 0 },
      errors: [], pending: [], unseen: 0, missing: [], jobs: [], brief: { version: 1, sections: [], history: [] } },
  ],
});
const item = (projectId, identity, key, title, live, refresh) => ({ projectId, projectName: projects.find((p) => p.id === projectId).name,
  identity, key, title, live, ...refresh });
const refreshes = () => {
  const items = [
    item("p1", 996, "yn-264", WEEKLY, false, schedule({ enabled: false, nextAt: null,
      pausedReason: reason("card_archived", "The card's task ended, so the card was archived", "卡片对应的任务已结束，卡片已归档") })),
    item("p1", 997, "ai-agent-weekly", WEEKLY, true, weekly),
    item("p1", 300, "nightly", "Nightly briefing", true, state.nightly),
    item("p1", 301, "digest", "Seen digest · Dec 7", false, digest),
    item("p2", 997, "papers", "Their papers", true, papers),
  ];
  return { limits: { version: 1, minHours: 1, maxActive: 10, pauseAfterFailures: 3, ranges: { minHours: [1, 24], maxActive: [1, 50], pauseAfterFailures: [1, 10] } },
    total: { cards: items.length, active: 3, weeklyRuns: 36 }, items };
};
const versions = (projectId, identity, key, title, list) => ({ projectId, identity, key,
  versions: list.map(([version, live, why]) => ({ version, at: at(-version * 60), title, lead: null, live, ...(why ? { historyReason: why } : {}) })) });
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" };

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });
const runs = [
  { name: "1920-zh", viewport: { width: 1920, height: 1100 }, phone: false, language: "zh-Hans" },
  { name: "1920-en", viewport: { width: 1920, height: 1100 }, phone: false, language: "en" },
  { name: "390-zh", viewport: { width: 390, height: 844 }, phone: true, language: "zh-Hans" },
];
try {
  for (const run of runs) await check(run);
} finally {
  await browser.close();
  report.unexpected = [...new Set(report.unexpected)];
  await writeFile(join(output, "project-schedules-check.json"), `${JSON.stringify(report, null, 2)}\n`);
}
assert.deepEqual(report.unexpected, [], "nothing was asked of another host");
assert.deepEqual(report.errors, [], "no page errors");
console.log(`project-schedules-check: ${report.runs.length} runs, ${report.runs.reduce((n, run) => n + run.checks.length, 0)} checks`);

async function check(run) {
  state.nightly = nightly;
  state.reads = 0;
  state.api = [];
  const zh = run.language === "zh-Hans";
  const words = zh
    ? { section: "定时任务", fold: "Jobs、GitHub 与定时任务", paused: "已暂停", none: "没有定时任务", weekly: "每周 一 09:00", next: "下次 ", nine: "09:00" }
    : { section: "Scheduled tasks", fold: "Jobs, GitHub & schedules", paused: "Paused", none: "No scheduled tasks", weekly: "Weekly Mon 09:00", next: "Next ", nine: "09:00 AM" };
  const result = { run: run.name, checks: [], shots: [] };
  report.runs.push(result);
  const pass = (name, extra = {}) => {
    result.checks.push({ name, ...extra });
    console.log(`PASS [${run.name}] ${name}`);
  };
  const context = await browser.newContext({
    viewport: run.viewport, locale: zh ? "zh-CN" : "en-US", timezoneId: "America/New_York", reducedMotion: "reduce",
    ...(run.phone ? { isMobile: true, hasTouch: true } : {}),
  });
  await context.addInitScript((language) => {
    if (window !== window.top) return;
    // Core's event stream, held so the check can say a refresh changed, as Core does. Its heartbeats keep it
    // open (Core sends one every 15 s): without them the page reconnects, and a reconnect reads again.
    window.EventSource = class {
      constructor() {
        window.coreSources = (window.coreSources ?? 0) + 1;
        window.coreEvents = this;
        setTimeout(() => {
          window.coreOpenedAt = performance.now();
          this.onopen?.();
        }, 50);
        this.beat = setInterval(() => this.onmessage?.({ data: JSON.stringify({ type: "heartbeat" }), lastEventId: "" }), 2000);
      }
      close() { clearInterval(this.beat); }
    };
    localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
    localStorage.setItem("yuzuno.appearance", JSON.stringify({ theme: "light", fontSize: 16, palette: "garden" }));
  }, run.language);
  await context.route("**/*", async (route) => {
    const request = route.request(), url = new URL(request.url()), method = request.method(), path = url.pathname;
    if (url.host !== HOST) {
      report.unexpected.push(request.url());
      return route.abort();
    }
    if (path.startsWith("/api/")) state.api.push({ at: Date.now(), method, path });
    if (path === "/api/workspace") return route.fulfill({ json: { workspace: { id: WS }, agents, projects, runtime: { connected: true }, defaultCwd: "/w" } });
    if (path === "/api/home") return route.fulfill({ json: home() });
    if (path === "/api/brief-refreshes") {
      state.reads++;
      return route.fulfill({ json: refreshes() });
    }
    if (method === "POST" && path === "/api/collaboration/github_repositories") {
      const body = JSON.parse(request.postData() || "{}");
      return route.fulfill({ json: { repositories: body.projectId === "p1" ? [{ id: 1, fullName: "example-org/research", url: "https://github.com/example-org/research", syncedAt: at(-3), error: null }] : [], links: [] } });
    }
    if (path === "/api/projects/p1/repo-activity") return route.fulfill({ json: { observedAt: at(-2), repositories: [{ id: 1, fullName: "example-org/research",
      url: "https://github.com/example-org/research", defaultBranch: "main", observedAt: at(-2), stale: false, commits: [], pulls: [], pullsTotal: 0, runs: [] }] } });
    if (/^\/api\/projects\/p\d\/requests$/.test(path)) return route.fulfill({ json: { requests: [], hasMore: false } });
    if (/^\/api\/projects\/p\d\/front-desk$/.test(path)) return route.fulfill({ json: { version: 0, agentId: null, effectiveAgentId: null } });
    if (path === "/api/projects/p1/brief/refreshes/997/versions") return route.fulfill({ json: versions("p1", 997, "ai-agent-weekly", WEEKLY, [[1, true]]) });
    if (path === "/api/projects/p1/brief/refreshes/301/versions")
      return route.fulfill({ json: versions("p1", 301, "digest", "Seen digest · Dec 7", [[5, false, "seen"], [4, false, "refreshed"]]) });
    if (/^\/api\/projects\/p\d\/brief\/opened$/.test(path)) {
      const receipt = JSON.parse(request.postData() || "{}");
      return route.fulfill({ json: { projectId: path.split("/")[3], ...receipt, at: new Date().toISOString(), recorded: true } });
    }
    if (method !== "GET") return route.fulfill({ status: 500, json: { error: "not answered by this fixture" } });
    const detail = path.match(/^\/api\/agents\/(\w+)$/);
    if (detail) return route.fulfill({ json: { agent: agents.find((agent) => agent.id === detail[1]), pending: [], messageReceipts: [], artifacts: [], turns: [] } });
    const json = {
      "/api/machines": { machines: [] }, "/api/updates": unmanagedUpdates, "/api/jobs/budget": idleJobsBudget,
      "/api/jobs": noJobs, "/api/jobs/live": noLiveJobs, "/api/ci": noCiRuns, "/api/ci/live": noCiRuns, "/api/reviews": noReviews,
      "/api/machine-load": { at: at(0), cpu: { cores: 8, totalPct: 10, jobsPct: 0, agentsPct: null, otherPct: null },
        memory: { totalMiB: 16384, usedMiB: 4000, availableMiB: 12384, jobsMiB: 0, agentsMiB: null }, gpus: null, jobs: [] },
      "/api/machine-live": { machines: [] },
    }[path];
    if (json) return route.fulfill({ json });
    if (path.startsWith("/api/")) return route.fulfill({ json: {} });
    const file = resolve(dist, `.${path === "/" ? "/index.html" : path}`);
    assert.ok(file.startsWith(dist + "/"));
    try {
      await route.fulfill({ body: await readFile(file), contentType: types[extname(file)] });
    } catch {
      await route.fulfill({ status: 404, body: "" });
    }
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => report.errors.push(`${run.name}: ${error.message}`));
  const shot = async (name, locator) => {
    const file = `${run.name}-${name}.png`;
    await (locator ? locator.screenshot({ path: join(output, file) }) : page.screenshot({ path: join(output, file) }));
    result.shots.push(file);
  };
  const press = (locator) => (run.phone ? locator.tap() : locator.click());
  const column = () => page.locator(".project-team");
  async function openProject(id) {
    if (!(await page.locator(`[data-project-row="${id}"]`).count())) await press(page.locator(".catchup-nav:not(.collab-nav)").first());
    await page.locator(`[data-project-row="${id}"]`).waitFor({ timeout: 15_000 });
    await press(page.locator(`[data-project-row="${id}"] .project-list-open`));
    await showColumn(id);
  }
  /** Project `id`'s page, its right column in view: beside the requests on a wide page; folded under them
   * otherwise, opened by the user. */
  async function showColumn(id) {
    await page.locator(`[data-project-home="${id}"]`).waitFor({ timeout: 15_000 });
    const fold = page.locator(`[data-project-home="${id}"] details.project-team > summary`);
    if (await fold.count()) {
      assert.equal((await fold.textContent()).trim(), words.fold, "the fold says the scheduled tasks are in it");
      if (!(await page.locator(`[data-project-home="${id}"] details.project-team`).evaluate((el) => el.open))) await press(fold);
      await page.waitForFunction(() => document.querySelector("details.project-team")?.open === true);
    }
    await column().scrollIntoViewIfNeeded();
    await page.locator(".project-team .home-schedules").waitFor({ timeout: 15_000 });
  }
  const rows = () => page.locator(".project-team .home-schedule").evaluateAll((all) => all.map((row) => ({
    id: row.dataset.schedule,
    title: row.querySelector("strong").textContent,
    paused: row.querySelector(".home-schedule-paused")?.textContent ?? null,
    meta: row.querySelector(".home-schedule-meta").textContent,
  })));
  const fits = () => page.evaluate(() => {
    const panel = document.querySelector(".project-team");
    const style = getComputedStyle(panel);
    const rect = panel.getBoundingClientRect();
    const left = rect.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
    const right = rect.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight);
    const offenders = [...panel.querySelectorAll(".home-schedules *")].filter((el) => {
      const box = el.getBoundingClientRect();
      return (box.width || box.height) && (box.right > right + 1 || box.left < left - 1);
    }).map((el) => String(el.className));
    return { offenders, page: document.scrollingElement.scrollWidth, window: innerWidth, column: Math.round(rect.width),
      beside: panel.tagName === "ASIDE" };
  });
  try {
    await page.goto(`http://${HOST}/${run.phone ? `#/home?w=${WS}` : ""}`);
    if (!run.phone) await page.locator(".catchup-nav:not(.collab-nav)").first().click();
    await openProject("p1");

    // 1. After Jobs and GitHub: the Project's own, the ones on first, the archived one left out.
    assert.deepEqual((await column().locator("h3").allTextContents()).map((name) => name.trim()), ["Jobs", "GitHub", words.section]);
    await page.waitForFunction(() => document.querySelectorAll(".project-team .home-schedule").length === 3);
    const shown = await rows();
    assert.deepEqual(shown.map((row) => row.id), [...onFirst, "300"], `the two on, soonest first, then the paused one: ${JSON.stringify(shown)}`);
    const byId = Object.fromEntries(shown.map((row) => [row.id, row]));
    assert.equal(byId["997"].title, WEEKLY);
    // Its schedule as its card says it, and its next run, Monday 09:00 in the reader's zone (New York here), on the
    // reader's clock: zh-CN's 24 hours, en-US's 12 (refreshDateTime, as the card's own).
    assert.ok(byId["997"].meta.startsWith(`${words.weekly} · ${words.next}`), byId["997"].meta);
    assert.ok(byId["997"].meta.endsWith(` ${words.nine}`), byId["997"].meta);
    assert.equal(byId["997"].paused, null);
    assert.equal(byId["301"].title, "Seen digest · Dec 7", "the report marked seen keeps its schedule");
    assert.equal(byId["300"].paused, words.paused);
    assert.ok(byId["300"].meta.endsWith(zh ? "连续失败 3 次，已自动暂停" : "Paused after 3 failures in a row"), byId["300"].meta);
    assert.equal(shown.filter((row) => row.title === WEEKLY).length, 1, "the archived one of the same title is not listed");
    const box = await fits();
    assert.deepEqual(box.offenders, [], `nothing past the column's border: ${JSON.stringify(box)}`);
    assert.ok(box.page <= box.window + 1, `the page does not scroll sideways: ${JSON.stringify(box)}`);
    assert.equal(box.beside, !run.phone);
    pass("after Jobs and GitHub: this Project's schedules, the ones on first, the archived one left out, inside the column", { shown, box });
    await shot("column", column());
    await shot("page");

    // 2. The schedule in the words of the weekly report's own card.
    if (!(await page.locator('[data-section-key="ai-agent-weekly"]').count())) await press(page.locator("details.project-others > summary"));
    const tag = (await page.locator('[data-section-key="ai-agent-weekly"] .home-refresh-tag').first().textContent()).trim();
    assert.equal(tag, words.weekly);
    pass("the row says the schedule as the weekly report's card does", { tag });
    await page.locator('[data-section-key="ai-agent-weekly"]').scrollIntoViewIfNeeded();
    await shot("weekly-card", page.locator('[data-section-key="ai-agent-weekly"]'));
    if (run.phone) await column().scrollIntoViewIfNeeded();

    // 3. No read while nothing changes; Core's event says the nightly one is on again, and the row follows.
    // The page reads everything once more when its stream has opened and Core did not say it resumed (800 ms after
    // it opens, useWorkspaceEvents): that read is the stream's, not a timer's, so the wait starts after it.
    await page.waitForFunction(() => window.coreOpenedAt !== undefined && performance.now() - window.coreOpenedAt > 2000);
    const settled = state.reads, from = Date.now(), streams = await page.evaluate(() => window.coreSources);
    const read = () => state.api.filter((entry) => entry.path === "/api/brief-refreshes").map((entry) => entry.at - state.api[0].at);
    // One when the section first drew (not two: the page moves its column as it measures itself), and one when the
    // stream started if the section was there by then.
    assert.ok(settled === 1 || settled === 2, `one read when the section drew, one when the stream started (ms): ${read()}`);
    // Longer than the page's 5 s poll, which reads nothing while the stream is open.
    await page.waitForTimeout(6500);
    if (state.reads !== settled) {
      const seen = state.api.filter((entry) => entry.at >= from - 1000).map((entry) => `${entry.at - from} ${entry.method} ${entry.path}`);
      console.log(`[${run.name}] streams opened ${streams} -> ${await page.evaluate(() => window.coreSources)}; requests from the wait (ms):\n${seen.join("\n")}`);
    }
    assert.equal(state.reads, settled, "no read on a timer");
    state.nightly = schedule({ cadence: { every: "hours", at: "02:00", hours: 8 }, weeklyRuns: 21,
      nextAt: new Date(Math.min(Date.parse(weekly.nextAt), Date.parse(digest.nextAt)) - 60 * 60_000).toISOString() });
    await page.evaluate(() => window.coreEvents.onmessage({ data: JSON.stringify({ type: "workspace.changed", scope: "brief" }), lastEventId: "" }));
    await page.waitForFunction(() => !document.querySelector('.project-team .home-schedule[data-schedule="300"] .home-schedule-paused'));
    const resumed = await rows();
    assert.deepEqual(resumed.map((row) => row.id), ["300", ...onFirst], `on again, it is the soonest: ${JSON.stringify(resumed)}`);
    pass("read again only on Core's event: the one turned on again leads", { reads: state.reads - settled, resumed });

    // 4. A click opens the report on Home; a seen one opens at the newest version Core keeps.
    await press(page.locator('.project-team .home-schedule[data-schedule="997"]'));
    await page.locator(".home-report h1").waitFor({ timeout: 10_000 });
    assert.equal((await page.locator(".home-report h1").textContent()).trim(), WEEKLY);
    await shot("weekly-report");
    await page.goBack();
    await showColumn("p1");
    await press(page.locator('.project-team .home-schedule[data-schedule="301"]'));
    await page.locator(".home-report h1").waitFor({ timeout: 10_000 });
    assert.equal((await page.locator(".home-report h1").textContent()).trim(), "Seen digest · Dec 7");
    pass("a click opens the weekly report, and the seen digest at its newest version");
    await page.goBack();
    await page.locator('[data-project-home="p1"]').waitFor();

    // 5. The other Project of the same name: its own only, never the first one's on the way.
    await press(page.locator(".catchup-nav:not(.collab-nav)").first());
    await page.locator('[data-project-row="p2"]').waitFor({ timeout: 15_000 });
    await page.evaluate(() => {
      window.scheduleTexts = [];
      new MutationObserver(() => {
        for (const list of document.querySelectorAll(".home-schedules")) window.scheduleTexts.push(list.textContent);
      }).observe(document.body, { childList: true, subtree: true, characterData: true });
    });
    await openProject("p2");
    await page.waitForFunction(() => document.querySelectorAll(".project-team .home-schedule").length === 1);
    const theirs = await rows();
    assert.deepEqual(theirs.map((row) => row.title), ["Their papers"]);
    const texts = await page.evaluate(() => window.scheduleTexts);
    assert.deepEqual(texts.filter((text) => /技术周报|Nightly|Seen digest/.test(text)), [], "the first Project's never shown on the second's page");
    pass("the other Project of the same name lists only its own, never the first one's", { theirs, observed: texts.length });
    await shot("same-name-column", column());

    // 6. An empty Project: one line.
    await press(page.locator(".catchup-nav:not(.collab-nav)").first());
    await openProject("p3");
    assert.equal((await page.locator(".project-team .home-schedules .home-note").textContent()).trim(), words.none);
    assert.equal(await page.locator(".project-team .home-schedules li").count(), 0);
    pass("an empty Project says so in one line");
    await shot("empty-column", column());
  } catch (error) {
    await shot("failure").catch(() => {});
    throw error;
  } finally {
    await context.close();
  }
}
