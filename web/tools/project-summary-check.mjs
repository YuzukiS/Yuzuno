// R-115 (design D): each project's request summary on the whole of Home, in Chromium with the real built page and every
// API answered here (no Core, no daily data). Synthetic projects only. Two parts:
//  - load: 7 projects of 120 requests each, whose first page is what Core gives (the newest 20 and the older ones it
//    keeps, at most 50); for each trigger of design D §5, the /requests reads, their bytes, and how many were on their
//    way at once (each answer takes LATENCY_MS here);
//  - looks: design D's cases at 1440 and 390 px, Chinese and English, light and dark: the cards' words and bar, a long
//    name and a short one beside "61+", Reading, a failure and its Retry, the focus while reordering, no sideways
//    scroll;
//  - incomplete (R-115 #16117): a project whose first page has a request that is not whole (no notes, which Core
//    always gives, or a list of another type) fails its own card alone, at 1440 and 390 px in Chinese and English:
//    Home, Needs you and the other cards stay; Retry reads that project; one read before keeps its numbers.
//  Screenshots and a JSON report go to YUZUNO_BROWSER_OUTPUT.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/project-summary-check.mjs
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { launchBrowser } from "./browser-engine.mjs";
import { idleJobsBudget, noCiRuns, noJobs, noLiveJobs, noReviews, unmanagedUpdates } from "./browser-fixtures.mjs";

assert.ok(process.env.YUZUNO_UI_DIST, "Use an isolated build");
const dist = resolve(process.env.YUZUNO_UI_DIST);
assert.notEqual(dist, resolve("dist"));
assert.ok(process.env.YUZUNO_BROWSER_OUTPUT, "Give an output directory");
const output = resolve(process.env.YUZUNO_BROWSER_OUTPUT);
await mkdir(output, { recursive: true });
const HOST = "localhost:47397";
const LATENCY_MS = 120;
const report = { task: "YN-297", fixture: "synthetic", latencyMs: LATENCY_MS, load: null, runs: [], unexpected: [], errors: [] };
const now = Date.now();
const at = (minutes) => new Date(now - minutes * 60_000).toISOString();
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" };

// ---- Synthetic records, shaped as Core's views (project_requests.rs `view`, brief sections) ----
const lead = { agentId: "l", name: "Dev Lead", state: "active" };
const desk = { agentId: "l", name: "Dev Lead" };
const runner = (task) => ({ agentId: `x-${task}`, name: `${task} · 实现`, kind: "executor", state: "running" });
let ids = 1000;
const body = (text) => ({ root: "body", elements: { body: { type: "BriefBody", props: { summary: { lead: "lead" } }, children: ["lead"] },
  lead: { type: "Markdown", props: { text } } } });
const section = (key, kind, title, extra = {}) => ({
  id: ids++, key, kind, title, version: 2, owner: lead, author: { agentId: "l", name: "Dev Lead" }, authorKnown: true, updatedAt: at(30),
  updatedTurnId: "t", body: body(`${title}: synthetic progress for the check.`), attachments: [], refs: {}, seen: null, history: false, ...extra,
});
const words = (n) => `R-${n}: 把这个合成项目的第 ${n} 项请求做完，并在 Home 上说明结果；synthetic wording for the summary check, about as long as a user's request.`;
function card(task, status, blocker = null) {
  return {
    sectionId: null, key: task.toLowerCase(), title: `${task} 卡片`, live: status !== "done", responsible: runner(task),
    task: { id: task, title: `${task} 任务`, shortName: task, status, archived: false, progress: "正在核对第二个切片的测试和文案。",
      progressAt: at(15), progressBy: { agentId: "l", name: "Dev Lead", kind: "lead" }, blocker },
    result: status === "done" ? { id: `res-${task}`, status: "done", reportedAt: at(40), reportedBy: desk } : null,
    deliverables: null, prs: { items: [] },
  };
}
function request(n, state, task, extra = {}) {
  const c = task ? [card(task, state === "done" || state === "ended" ? "done" : "doing", extra.blocker ?? null)] : [];
  const { blocker: _b, ...rest } = extra;
  return {
    id: `req-${n}`, n, text: words(n), textBlocks: null, images: [], files: [], title: `合成请求 ${n}`, createdAt: at(5000 - n),
    frontAgentId: "l", messageId: `m-${n}`, delivery: "accepted", replies: [],
    notes: [{ n: 1, note: "已交给执行者，先做设计再实现。", by: desk, at: at(4999 - n), replyTo: null }],
    routes: task ? [{ kind: "card", index: 0, request: n, at: at(4998 - n), state: "done", why: "一个可单独验收的成果。", by: desk,
      to: { agentId: `x-${task}`, name: `${task} · 实现` }, task, cardKey: task.toLowerCase(), sectionId: null, title: `${task} 卡片` }] : [],
    cards: c, state, ...(state === "done" ? { confirmedAt: at(20) } : {}),
    progress: { cards: c.length, ended: state === "done" ? 1 : 0 },
    lines: [], ...rest,
  };
}
/** A project of `total` requests, numbered 1..total, `going(n)` saying which go on; its first page as Core gives it. */
function firstPage(total, going, { keptField = true, blocked = () => false } = {}) {
  const all = [];
  for (let n = total; n >= 1; n--)
    all.push(going(n) ? request(n, "doing", `T-${n}`, blocked(n) ? { blocker: "等 core.45 发布" } : {}) : request(n, "done", `T-${n}`));
  const requests = all.slice(0, 20);
  const kept = all.slice(20).filter((r) => r.state !== "done").slice(0, 50);
  return { requests, hasMore: total > 20, ...(keptField ? { kept } : {}), installedRelease: null, mergedAfterInstalled: null, followUpAbout: true };
}
const panel = (id, name, sections = []) => ({
  project: { id, name }, agents: { working: 1, idle: 0, waiting: 0, error: 0, offline: 0, total: 1 },
  contentEditors: { version: 1, editorAgentIds: ["l"] }, errors: [], pending: [], jobs: [], unseen: 0, missing: [],
  brief: { version: 4, history: [], sections },
});

/** The load part: 7 projects of 120 requests each. */
function loadData() {
  ids = 1000;
  const names = ["yuzuno-next", "Atlas", "Beacon", "Cedar", "Delta", "Ember", "Fjord"];
  const projects = names.map((name, i) => ({ id: `p${i + 1}`, name }));
  // About half of each project's 120 requests go on; one in ten of those waits on a condition.
  const pages = Object.fromEntries(projects.map((p, i) => [p.id, firstPage(120, (n) => (n + i) % 2 === 0, { blocked: (n) => n % 10 === 0 })]));
  const sections = Object.fromEntries(projects.map((p) => [p.id, [section(`t-${120 - (Number(p.id.slice(1)) % 2)}/ask`, "ask", "这样发布可以吗？", {
    ask: { question: "按这个方案发布？", reply: { freeText: true }, state: "open" },
    card: { task: { id: `T-${120 - (Number(p.id.slice(1)) % 2)}`, title: "T", status: "doing", archived: false }, responsible: runner("T") } })]]));
  return { projects, pages, sections, fail: new Set(), hold: new Set() };
}

/** The looks part: one project for each of design D's cases. */
function looksData() {
  ids = 1000;
  const projects = [
    { id: "q-next", name: "yuzuno-next" },
    { id: "q-long", name: "Synthetic research workspace for long-running evaluation pipelines" },
    { id: "q-wait", name: "Atlas" },
    { id: "q-fail", name: "Beacon" },
    { id: "q-none", name: "Cedar" },
    { id: "q-clear", name: "Delta" },
    { id: "q-readnone", name: "Ember" },
    { id: "q-reading", name: "Fjord" },
  ];
  // 70 read (20 + 50 kept) of 120, 61 of them open: "61+", counted from 70. R-120..112 done; R-111 and R-110 to accept
  // and R-109 an open Ask (3 need you); R-104, 91, 78, 65 and 52 wait on a condition.
  const next = firstPage(120, (n) => n > 20 || n % 2 === 0, { blocked: (n) => n % 13 === 0 });
  next.requests = next.requests.map((r, i) => (i < 9 ? request(r.n, "done", `T-${r.n}`) : i < 11 ? request(r.n, "ended", `T-${r.n}`) : r));
  const pages = {
    "q-next": next,
    // 12 open: 2 need you (an Ask, one to accept), 10 in progress, 1 of them waiting.
    "q-long": { requests: [
      request(30, "doing", "T-30"), request(29, "ended", "T-29"), request(28, "doing", "T-28", { blocker: "等评审" }),
      ...Array.from({ length: 9 }, (_, i) => request(27 - i, "doing", `T-${27 - i}`)), request(18, "done", "T-18"),
    ], hasMore: false, kept: [] },
    // Every one in progress waits on a condition: its key has no swatch.
    "q-wait": { requests: [3, 2, 1].map((n) => request(n, "doing", `W-${n}`, { blocker: "等用户安装 core.45" })), hasMore: false, kept: [] },
    "q-fail": firstPage(12, (n) => n % 3 === 0),
    "q-none": { requests: [], hasMore: false, kept: [] },
    "q-clear": { requests: [4, 3, 2, 1].map((n) => request(n, "done", `C-${n}`)), hasMore: false, kept: [] },
    "q-readnone": { requests: Array.from({ length: 20 }, (_, i) => request(60 - i, "done", `E-${60 - i}`)), hasMore: true },
    "q-reading": firstPage(8, (n) => n > 4),
  };
  const sections = {
    "q-next": [section("t-109/ask", "ask", "要发布吗？", { ask: { question: "发布 core.45？", reply: { freeText: true }, state: "open" },
      card: { task: { id: "T-109", title: "T-109", status: "doing", archived: false }, responsible: runner("T-109") } })],
    "q-long": [section("t-30/ask", "ask", "选哪一版？", { ask: { question: "选哪一版？", reply: { freeText: true }, state: "open" },
      card: { task: { id: "T-30", title: "T-30", status: "doing", archived: false }, responsible: runner("T-30") } })],
  };
  return { projects, pages, sections, fail: new Set(["q-fail"]), hold: new Set(["q-reading"]) };
}

function home(d) {
  const needsYou = d.projects.flatMap((p) => (d.sections[p.id] ?? []).filter((s) => s.kind === "ask")
    .map((s) => ({ kind: "ask", projectId: p.id, agentId: "l", agentName: "Dev Lead", sectionKey: s.key, title: s.ask.question, since: at(30) })));
  return { generatedAt: at(0), order: d.order ?? d.projects.map((p) => p.id), needsYou,
    projects: (d.order ?? d.projects.map((p) => p.id)).map((id) => panel(id, d.projects.find((p) => p.id === id).name, d.sections[id] ?? [])) };
}

const browser = await launchBrowser();
let passed = 0;
const pass = (run, what, facts) => {
  passed += 1;
  console.log(`PASS [${run}] ${what}${facts ? ` ${JSON.stringify(facts)}` : ""}`);
};

/** A page on `d`, its event stream ours to drive (`window.__emit`), every /requests read counted in `net`. */
async function open({ name, viewport, language, theme, phone, d }) {
  const zh = language === "zh-Hans";
  const context = await browser.newContext({
    viewport, locale: zh ? "zh-CN" : "en-US", timezoneId: "UTC", deviceScaleFactor: phone ? 2 : 1, colorScheme: theme, reducedMotion: "reduce",
    ...(phone ? { isMobile: true, hasTouch: true } : {}),
  });
  await context.addInitScript((language) => {
    if (window !== window.top) return;
    localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
    localStorage.setItem("yuzuno.appearance", JSON.stringify({ theme: "system" }));
    // Core's stream: a fresh connection starts with a reset (core/src/events.rs), then what the check sends.
    const streams = [];
    window.EventSource = class {
      constructor() {
        this.readyState = 0;
        streams.push(this);
        setTimeout(() => {
          this.readyState = 1;
          this.onopen?.({});
          this.onmessage?.({ data: JSON.stringify({ type: "reset", refresh: true, reason: "new" }), lastEventId: "e-1" });
        }, 30);
      }
      addEventListener() {}
      close() { this.readyState = 2; }
    };
    window.__emit = (value) => streams.at(-1)?.onmessage?.({ data: JSON.stringify(value), lastEventId: "" });
  }, language);
  const net = { reads: [], flying: 0, most: 0, home: [] };
  const held = [];
  await context.route("**/*", async (route) => {
    const request = route.request(), url = new URL(request.url()), method = request.method(), path = url.pathname;
    if (url.host !== HOST) {
      report.unexpected.push(request.url());
      return route.abort();
    }
    if (path === "/api/workspace") return route.fulfill({ json: { workspace: { id: "ws-297" }, runtime: { connected: true }, defaultCwd: "/w",
      agents: [{ harness: "claude", model: "opus", color: "sage", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0, lastSeq: 4, reviewedSeq: 4,
        goal: "", connectionState: "connected", status: "idle", cwd: "/w/next", projectId: d.projects[0].id, id: "l", name: "Dev Lead", kind: "lead" }],
      projects: d.projects.map((p) => ({ ...p, defaultDirs: {}, createdAt: "", updatedAt: "" })) } });
    if (path === "/api/home") {
      const text = JSON.stringify(home(d));
      net.home.push(text.length);
      return route.fulfill({ body: text, contentType: "application/json" });
    }
    if (path === "/api/home/order" && method !== "GET") {
      d.order = JSON.parse(request.postData() || "{}").projectIds;
      return route.fulfill({ json: { order: d.order } });
    }
    const reads = path.match(/^\/api\/projects\/([^/]+)\/requests$/);
    if (reads && method === "GET") {
      const id = decodeURIComponent(reads[1]);
      const read = { id, at: Date.now(), bytes: 0, flying: 0 };
      net.reads.push(read);
      net.flying += 1;
      net.most = Math.max(net.most, net.flying);
      read.flying = net.flying;
      try {
        await new Promise((r) => setTimeout(r, LATENCY_MS));
        if (d.hold.has(id)) await new Promise((r) => held.push({ id, release: r }));
        if (d.fail.has(id)) return await route.fulfill({ status: 503, json: { error: "Core is busy (synthetic)" } });
        const text = JSON.stringify(d.pages[id]);
        read.bytes = text.length;
        return await route.fulfill({ body: text, contentType: "application/json" });
      } catch {
        // The page went away while it waited.
      } finally {
        net.flying -= 1;
      }
      return;
    }
    if (method !== "GET") {
      if (/\/brief\/(seen|opened)$/.test(path)) return route.fulfill({ json: { ok: true, recorded: true } });
      // The project page reads its linked repositories by a POST that changes nothing (home-api.ts).
      if (path === "/api/collaboration/github_repositories") return route.fulfill({ json: { repositories: [], links: [] } });
      report.unexpected.push(`${method} ${path}`);
      return route.fulfill({ status: 500, json: { error: "not answered by this fixture" } });
    }
    const json = {
      "/api/machines": { machines: [] }, "/api/updates": unmanagedUpdates, "/api/jobs/budget": idleJobsBudget,
      "/api/jobs": noJobs, "/api/jobs/live": noLiveJobs, "/api/ci": noCiRuns, "/api/ci/live": noCiRuns, "/api/reviews": noReviews,
      "/api/machine-load": { at: at(0), cpu: { cores: 16, totalPct: 10, jobsPct: 4, agentsPct: null, otherPct: null },
        memory: { totalMiB: 65536, usedMiB: 16000, availableMiB: 49536, jobsMiB: 2048, agentsMiB: null }, gpus: null, jobs: [] },
      "/api/machine-live": { machines: [] }, "/api/collaboration/github_repositories": { repositories: [], links: [] },
      "/api/catchup": { items: [], generatedAt: at(0), source: "records", coverage: { fromSeq: 0, toSeq: 0 } },
      "/api/executor-templates": { available: [] },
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
  page.on("pageerror", (error) => report.errors.push(`${name}: ${error.message}`));
  await page.goto(`http://${HOST}/#/home?w=ws-297`);
  await page.locator(`[data-project-row="${d.projects[0].id}"]`).waitFor({ timeout: 15_000 });
  return { context, page, net, held };
}

const cardOf = (page, id) => page.locator(`[data-project-row="${id}"] .project-list-card`);
const textOf = (locator) => locator.evaluate((el) => el.textContent.replace(/\s+/g, " ").trim());
/** Waits until no read is on its way and none started for `quiet` ms. */
async function quiet(net, ms = 700) {
  let last = -1;
  for (let i = 0; i < 100; i++) {
    const count = net.reads.length;
    if (count === last && net.flying === 0) return;
    last = count;
    await new Promise((r) => setTimeout(r, ms));
  }
  throw new Error("the reads never settled");
}
function tally(net, from) {
  const reads = net.reads.slice(from);
  const byProject = {};
  for (const r of reads) byProject[r.id] = (byProject[r.id] ?? 0) + 1;
  return { reads: reads.length, bytes: reads.reduce((n, r) => n + r.bytes, 0), mostAtOnce: Math.max(0, ...reads.map((r) => r.flying)), byProject };
}

// ---- Part 1: the load, at 1440, English, light ----
async function load() {
  const d = loadData();
  const { context, page, net } = await open({ name: "load", viewport: { width: 1440, height: 900 }, language: "en", theme: "light", phone: false, d });
  const all = d.projects.map((p) => p.id);
  const once = Object.fromEntries(all.map((id) => [id, 1]));
  const triggers = [];
  try {
    await page.waitForFunction((n) => document.querySelectorAll('.project-list-card[data-summary="open"]').length === n, all.length, { timeout: 20_000 });
    await quiet(net);
    const first = tally(net, 0);
    assert.deepEqual(first.byProject, once, "the first showing reads each project once");
    assert.ok(first.mostAtOnce <= 2, "at most two at once");
    triggers.push({ trigger: "first showing", ...first, home: { reads: net.home.length, bytes: net.home.reduce((a, b) => a + b, 0) } });
    pass("load", "first showing: each project once, at most two at once", first);
    const step = async (trigger, act, expect) => {
      const from = net.reads.length;
      await act();
      await page.waitForTimeout(1800);
      await quiet(net);
      const t = tally(net, from);
      assert.deepEqual(t.byProject, expect, trigger);
      assert.ok(t.mostAtOnce <= 2, `${trigger}: at most two at once`);
      triggers.push({ trigger, ...t });
      pass("load", trigger, t);
    };
    await step("requests event of p3", () => page.evaluate(() => window.__emit({ type: "workspace.changed", scope: "requests", projectId: "p3" })), { p3: 1 });
    await step("brief event of p5", () => page.evaluate(() => window.__emit({ type: "workspace.changed", scope: "brief", projectId: "p5" })), { p5: 1 });
    await step("a burst of 5 events of p2", () => page.evaluate(() => {
      for (let i = 0; i < 5; i++) window.__emit({ type: "workspace.changed", scope: i % 2 ? "brief" : "requests", projectId: "p2" });
    }), { p2: 2 });
    await step("Agent, Job, task, executor and project-less Brief events", () => page.evaluate(() => {
      window.__emit({ type: "agent.changed", agentId: "l", lastSeq: 5 });
      window.__emit({ type: "agent.progress", agentId: "l", lastSeq: 6 });
      window.__emit({ type: "workspace.changed", scope: "jobs" });
      window.__emit({ type: "workspace.changed", scope: "collaboration", tasks: true });
      window.__emit({ type: "workspace.changed", scope: "executors" });
      window.__emit({ type: "workspace.changed", scope: "brief" });
    }), {});
    await step("hidden: events of p1 and p7, then shown", async () => {
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
        window.__emit({ type: "workspace.changed", scope: "requests", projectId: "p1" });
        window.__emit({ type: "workspace.changed", scope: "brief", projectId: "p7" });
        window.__emit({ type: "workspace.changed", scope: "requests", projectId: "p1" });
      });
      await page.waitForTimeout(1200);
      assert.equal(net.reads.filter((r) => Date.now() - r.at < 1100).length, 0, "nothing read while hidden");
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
        document.dispatchEvent(new Event("visibilitychange"));
      });
    }, { p1: 1, p7: 1 });
    await step("Refresh on Home", () => page.locator(".home-refresh").click(), once);
    await step("a reset of the stream (overflow)", () => page.evaluate(() => window.__emit({ type: "reset", refresh: true, reason: "overflow" })), once);
    // Into a project's page and back: what was on its way is stopped; nothing else is read on the way back.
    await step("a project's page and back", async () => {
      await page.locator('[data-project-row="p4"] .project-list-open').click();
      await page.locator('[data-project-home="p4"]').waitFor({ timeout: 10_000 });
      await page.waitForTimeout(600);
      await page.locator(".catchup-nav").first().click();
      await page.locator('[data-project-row="p1"]').waitFor({ timeout: 10_000 });
    }, { p4: 1 });
    report.load = { projects: all.length, requestsEach: 120, triggers };
  } finally {
    await context.close();
  }
}

// ---- Part 2: the looks ----
const lookRuns = [1440, 390].flatMap((width) => ["zh-Hans", "en"].flatMap((language) => ["light", "dark"].map((theme) => ({
  name: `${language === "en" ? "en" : "zh"}-${width}-${theme}`, language, theme, phone: width < 400, viewport: { width, height: width < 400 ? 844 : 900 },
}))));

async function looks(run) {
  const d = looksData();
  const zh = run.language === "zh-Hans";
  const w = (en, cn) => (zh ? cn : en);
  const result = { run: run.name, viewport: run.viewport, facts: {}, shots: [] };
  report.runs.push(result);
  const { context, page, held } = await open({ ...run, d });
  const shot = async (file, target) => {
    await (target ?? page).screenshot({ path: join(output, `${run.name}-${file}.png`) });
    result.shots.push(`${run.name}-${file}.png`);
  };
  try {
    await page.waitForFunction(() => document.querySelectorAll(".project-list-card[data-summary]").length === 8 &&
      document.querySelector('[data-project-row="q-fail"] .project-list-card[data-summary="failed"]') &&
      document.querySelector('[data-project-row="q-next"] .project-list-card[data-summary="open"]'), null, { timeout: 20_000 });
    await page.waitForTimeout(400);
    const expected = {
      "q-next": w("yuzuno-next61+ open3 requests need you58 in progressof which 5 waitingCounted from the 70 requests read",
        "yuzuno-next61+ 项未完成3 个请求等你58 进行中其中 5 等条件只数了读到的 70 条请求"),
      "q-long": w("Synthetic research workspace for long-running evaluation pipelines12 open2 requests need you10 in progressof which 1 waiting",
        "Synthetic research workspace for long-running evaluation pipelines12 项未完成2 个请求等你10 进行中其中 1 等条件"),
      "q-wait": w("Atlas3 open3 in progressof which 3 waiting", "Atlas3 项未完成3 进行中其中 3 等条件"),
      "q-fail": w("BeaconCouldn't read requestsRetry", "Beacon请求读取失败重试"),
      "q-none": w("CedarNo requests yet", "Cedar还没有请求"),
      "q-clear": w("DeltaNo open requests", "Delta没有未完成的请求"),
      "q-readnone": w("EmberNone open in the 20 requests read", "Ember读到的 20 条请求里没有未完成的"),
      "q-reading": w("FjordReading requests…", "Fjord正在读取请求…"),
    };
    const got = {};
    for (const id of Object.keys(expected)) got[id] = await textOf(cardOf(page, id));
    assert.deepEqual(got, expected, "each card's words");
    pass(run.name, "each case's words", null);
    // yuzuno-next's bar: three parts in proportion, none under 6 px; Atlas's in progress has no light part.
    const bar = await cardOf(page, "q-next").locator(".project-summary-part").evaluateAll((all) => all.map((el) => [el.className.split("is-")[1], Math.round(el.getBoundingClientRect().width)]));
    assert.deepEqual(bar.map(([k]) => k), ["needs", "waiting", "doing"]);
    assert.ok(bar.every(([, width]) => width >= 6), "each part at least 6 px");
    const waitKeys = await cardOf(page, "q-wait").locator(".project-summary-key").evaluateAll((all) => all.map((el) => !!el.querySelector(".project-summary-swatch")));
    assert.deepEqual(waitKeys, [false, true], "in progress has no swatch when every one waits");
    result.facts.bar = bar;
    pass(run.name, "the bar in proportion, at least 6 px a part", { bar });
    // Names: the short one whole beside "61+", the long one cut with its full name in the tip, the arrow kept.
    const names = await page.locator(".project-list-card").evaluateAll((all) => all.map((c) => {
      const name = c.querySelector(".project-list-name");
      const go = c.querySelector(".project-list-go").getBoundingClientRect();
      const box = c.getBoundingClientRect();
      return { name: name.textContent, cut: name.scrollWidth > name.clientWidth + 1, native: name.hasAttribute("title"), arrowInside: go.right <= box.right + 0.5 && go.width > 0 };
    }));
    assert.equal(names.find((n) => n.name === "yuzuno-next").cut, false, "yuzuno-next is never cut");
    const long = names.find((n) => n.name.startsWith("Synthetic"));
    assert.ok(long.cut && names.every((n) => !n.native), "the long name cut; no name has a native title");
    // Its whole name in the app's tip (Tip, cut), as every tip is (YN-44): on a pointer's hover while the name is cut.
    // Nothing opens on touch, where a native title showed nothing either.
    if (!run.phone) {
      await page.locator(".project-list-name", { hasText: /^Synthetic/ }).hover();
      const tip = page.locator(".tip").filter({ hasText: long.name });
      await tip.first().waitFor({ state: "visible", timeout: 5000 });
      await page.mouse.move(0, 0);
      await tip.first().waitFor({ state: "hidden", timeout: 5000 });
    }
    assert.ok(names.every((n) => n.arrowInside), "every arrow inside its card");
    result.facts.names = names.map(({ name, cut }) => ({ name: name.slice(0, 24), cut }));
    pass(run.name, "names: short whole, long cut with a tip, arrows kept", null);
    // Layout: cards per row, no sideways scroll, words start at the top of a card taller than its words.
    const layout = await page.evaluate(() => {
      const cards = [...document.querySelectorAll(".project-list-card")].map((c) => c.getBoundingClientRect());
      const top = cards[0].top;
      const view = document.querySelector(".home-view");
      const heads = [...document.querySelectorAll(".project-list-card")].map((c) => Math.round(c.querySelector(".project-list-head").getBoundingClientRect().top - c.getBoundingClientRect().top));
      return { perRow: cards.filter((r) => Math.abs(r.top - top) < 2).length, sideways: view.scrollWidth > view.clientWidth + 1 || document.documentElement.scrollWidth > innerWidth + 1,
        headOffsets: [...new Set(heads)] };
    });
    assert.equal(layout.sideways, false, "no sideways scroll");
    assert.deepEqual(layout.headOffsets, [9], "every card's name at its top (1 px border, 8 px padding)");
    if (run.phone) assert.equal(layout.perRow, 1, "one card a row on a phone");
    result.facts.layout = layout;
    pass(run.name, "layout", layout);
    await page.locator(".project-list").evaluate((el) => el.scrollIntoView({ block: "start" }));
    await page.waitForTimeout(150);
    await shot("projects", page.locator(".project-list"));
    // Contrast of the words on the card (the surface it is drawn on).
    const contrast = await cardOf(page, "q-next").evaluate((el) => {
      // rgb(…) as 0-255, or color(srgb …) as 0-1, which color-mix() computes to.
      const rgb = (c) => { const v = c.match(/[\d.]+/g).slice(0, 3).map(Number); return c.startsWith("color(") ? v.map((x) => x * 255) : v; };
      const lum = ([r, g, b]) => [r, g, b].map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; })
        .reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
      const ratio = (a, b) => { const [x, y] = [lum(rgb(a)), lum(rgb(b))].sort((m, n) => n - m); return Math.round(((x + 0.05) / (y + 0.05)) * 100) / 100; };
      const bg = getComputedStyle(el).backgroundColor;
      const of = (sel) => ratio(getComputedStyle(el.querySelector(sel)).color, bg);
      return { legend: of(".project-summary-key:not(.is-needs)"), note: of(".project-summary-note"), total: of(".project-summary-total") };
    });
    assert.ok(Object.values(contrast).every((r) => r >= 4.5), `words at 4.5:1 at least: ${JSON.stringify(contrast)}`);
    result.facts.contrast = contrast;
    pass(run.name, "contrast", contrast);
    // Retry: its own button; it reads Beacon alone, Reading meanwhile, then its numbers.
    d.fail.delete("q-fail");
    d.hold.add("q-fail");
    await cardOf(page, "q-fail").locator(".project-list-retry").click();
    await page.waitForFunction(() => document.querySelector('[data-project-row="q-fail"] .project-list-card')?.dataset.summary === "reading", null, { timeout: 5000 });
    assert.equal(await textOf(cardOf(page, "q-fail")), w("BeaconReading requests…", "Beacon正在读取请求…"));
    await shot("retrying", cardOf(page, "q-fail"));
    d.hold.delete("q-fail");
    for (const h of held.splice(0)) if (h.id === "q-fail") h.release();
    await page.waitForFunction(() => document.querySelector('[data-project-row="q-fail"] .project-list-card')?.dataset.summary === "open", null, { timeout: 5000 });
    assert.equal(await textOf(cardOf(page, "q-fail")), w("Beacon4 open4 in progress", "Beacon4 项未完成4 进行中"));
    pass(run.name, "Retry reads that project, Reading meanwhile", null);
    // Reordering: the arrows beside each card; pressing one keeps the focus on it, the cards in their new order.
    const toggle = page.locator(".home-header-tools .quiet-button[aria-pressed]");
    await toggle.click();
    const down = page.locator('[data-project-row="q-next"] [data-move="down"]');
    await down.waitFor({ timeout: 5000 });
    await shot("reordering", page.locator(".project-list"));
    if (run.phone) await down.tap();
    else {
      await down.focus();
      await page.keyboard.press("Enter");
    }
    await page.waitForFunction(() => document.querySelectorAll("[data-project-row]")[1]?.dataset.projectRow === "q-next", null, { timeout: 5000 });
    await page.waitForTimeout(300);
    const focus = await page.evaluate(() => ({ row: document.activeElement?.closest("[data-project-row]")?.dataset.projectRow, move: document.activeElement?.dataset.move }));
    assert.deepEqual(focus, { row: "q-next", move: "down" }, "the focus stays on the arrow pressed");
    assert.equal(await textOf(cardOf(page, "q-next")), expected["q-next"], "the summary moved with its card");
    pass(run.name, "reorder keeps the focus and the summary", focus);
    await toggle.click();
    // Needs you above is as it was: one entry per open Ask, no card repeats it.
    const needs = await page.locator(".home-needs-area").evaluate((el) => el.textContent.length > 0);
    assert.ok(needs, "Needs you is there");
    // The whole card opens its page.
    await cardOf(page, "q-long").locator(".project-list-open").click();
    await page.locator('[data-project-home="q-long"]').waitFor({ timeout: 10_000 });
    pass(run.name, "the card opens its page", null);
    await page.goto(`http://${HOST}/#/home?w=ws-297`);
    await page.locator('[data-project-row="q-next"]').waitFor({ timeout: 10_000 });
    await page.waitForTimeout(500);
    await shot("page", page);
  } finally {
    for (const h of held.splice(0)) h.release();
    await context.close();
  }
}

// ---- Part 3: a project's requests not whole ----
const incompleteRuns = [1440, 390].flatMap((width) => ["zh-Hans", "en"].map((language) => ({
  name: `incomplete-${language === "en" ? "en" : "zh"}-${width}`, language, theme: "light", phone: width < 400, viewport: { width, height: width < 400 ? 844 : 900 },
})));
const without = (r, field) => { const copy = { ...r }; delete copy[field]; return copy; };

function incompleteData() {
  ids = 1000;
  const projects = [
    { id: "s-ok", name: "yuzuno-next" },
    { id: "s-nonotes", name: "Atlas" },
    { id: "s-keptbad", name: "Beacon" },
    { id: "s-later", name: "Cedar" },
    { id: "s-legal", name: "Delta" },
  ];
  const pages = {
    "s-ok": { requests: [request(5, "doing", "S-5"), request(4, "doing", "S-4"), request(3, "done", "S-3")], hasMore: false, kept: [] },
    // A request on the first page without notes.
    "s-nonotes": { requests: [request(3, "doing", "A-3"), without(request(2, "doing", "A-2"), "notes"), request(1, "done", "A-1")], hasMore: false, kept: [] },
    // One kept beside the page whose notes are not a list, and one whose cards are not.
    "s-keptbad": { requests: [request(30, "doing", "B-30")], hasMore: true,
      kept: [{ ...request(12, "doing", "B-12"), notes: "已交给执行者。" }, { ...request(11, "doing", "B-11"), cards: {} }] },
    "s-later": { requests: [request(3, "doing", "C-3"), request(2, "doing", "C-2"), request(1, "done", "C-1")], hasMore: false, kept: [] },
    // Whole as an older Core gives it: no note yet on any request, no kept at all, more pages.
    "s-legal": { requests: Array.from({ length: 20 }, (_, i) => ({ ...request(80 - i, "doing", `D-${80 - i}`), notes: [] })), hasMore: true },
  };
  const sections = {
    "s-ok": [section("s-5/ask", "ask", "要发布吗？", { ask: { question: "发布 core.45？", reply: { freeText: true }, state: "open" },
      card: { task: { id: "S-5", title: "S-5", status: "doing", archived: false }, responsible: runner("S-5") } })],
  };
  return { projects, pages, sections, fail: new Set(), hold: new Set() };
}

async function incomplete(run) {
  const d = incompleteData();
  const zh = run.language === "zh-Hans";
  const w = (en, cn) => (zh ? cn : en);
  const result = { run: run.name, viewport: run.viewport, facts: {}, shots: [] };
  report.runs.push(result);
  const errorsBefore = report.errors.length;
  const { context, page, net } = await open({ ...run, d });
  const shot = async (file, target) => {
    await (target ?? page).screenshot({ path: join(output, `${run.name}-${file}.png`) });
    result.shots.push(`${run.name}-${file}.png`);
  };
  const projectIds = d.projects.map((p) => p.id);
  const settled = () => page.waitForFunction((ids) => document.querySelector("#app-recovery-title") ||
    ids.every((id) => ["open", "empty", "failed"].includes(document.querySelector(`[data-project-row="${id}"] .project-list-card`)?.dataset.summary)),
  projectIds, { timeout: 20_000 });
  try {
    await settled();
    await quiet(net);
    if (await page.locator("#app-recovery-title").count()) await shot("error-screen", page);
    assert.equal(await page.locator("#app-recovery-title").count(), 0, "Home, not its error screen");
    const expected = {
      "s-ok": w("yuzuno-next2 open1 request needs you1 in progress", "yuzuno-next2 项未完成1 个请求等你1 进行中"),
      "s-nonotes": w("AtlasCouldn't read requestsRetry", "Atlas请求读取失败重试"),
      "s-keptbad": w("BeaconCouldn't read requestsRetry", "Beacon请求读取失败重试"),
      "s-later": w("Cedar2 open2 in progress", "Cedar2 项未完成2 进行中"),
      "s-legal": w("Delta20+ open20 in progressCounted from the 20 requests read", "Delta20+ 项未完成20 进行中只数了读到的 20 条请求"),
    };
    const got = {};
    for (const id of projectIds) got[id] = await textOf(cardOf(page, id));
    assert.deepEqual(got, expected, "each card's words");
    assert.deepEqual(tally(net, 0).byProject, Object.fromEntries(projectIds.map((id) => [id, 1])), "each project read once");
    pass(run.name, "a request not whole fails its own card; the others count", null);
    // Each failed card: its words and its own Retry inside it, outside the button that opens the page; no bar.
    for (const id of ["s-nonotes", "s-keptbad"]) {
      const facts = await cardOf(page, id).evaluate((card) => {
        const retry = card.querySelector(".project-list-retry");
        const box = card.getBoundingClientRect(), r = retry?.getBoundingClientRect();
        return { summary: card.dataset.summary, retry: !!retry, inOpen: !!retry?.closest(".project-list-open"), bar: !!card.querySelector(".project-summary-bar"),
          inside: !!r && r.width > 0 && r.left >= box.left - 0.5 && r.right <= box.right + 0.5 && r.bottom <= box.bottom + 0.5 };
      });
      assert.deepEqual(facts, { summary: "failed", retry: true, inOpen: false, bar: false, inside: true }, `${id}: failed, its Retry`);
    }
    const needs = await page.locator(".home-needs-area [data-needs-you]").count();
    assert.ok(needs >= 1, "Needs you lists its Ask");
    const layout = await page.evaluate(() => {
      const view = document.querySelector(".home-view");
      return { sideways: view.scrollWidth > view.clientWidth + 1 || document.documentElement.scrollWidth > innerWidth + 1 };
    });
    assert.equal(layout.sideways, false, "no sideways scroll");
    result.facts = { needs, layout };
    pass(run.name, "failed cards with Retry, Needs you there, no sideways scroll", { needs });
    await page.locator(".project-list").evaluate((el) => el.scrollIntoView({ block: "start" }));
    await page.waitForTimeout(150);
    await shot("projects", page.locator(".project-list"));
    // Retry reads Atlas alone; whole again, it counts.
    d.pages["s-nonotes"].requests[1] = { ...request(2, "doing", "A-2"), notes: [] };
    let from = net.reads.length;
    await cardOf(page, "s-nonotes").locator(".project-list-retry").click();
    await page.waitForFunction(() => document.querySelector('[data-project-row="s-nonotes"] .project-list-card')?.dataset.summary === "open", null, { timeout: 5000 });
    await quiet(net);
    assert.equal(await textOf(cardOf(page, "s-nonotes")), w("Atlas2 open2 in progress", "Atlas2 项未完成2 进行中"));
    assert.deepEqual(tally(net, from).byProject, { "s-nonotes": 1 }, "Retry reads that project alone");
    assert.equal(await textOf(cardOf(page, "s-keptbad")), expected["s-keptbad"], "the other failed card as it was");
    pass(run.name, "Retry reads that project alone and it counts once whole", null);
    // Cedar, read before: a later page not whole keeps the numbers read.
    d.pages["s-later"].requests[0] = without(request(4, "doing", "C-4"), "notes");
    from = net.reads.length;
    await page.evaluate(() => window.__emit({ type: "workspace.changed", scope: "requests", projectId: "s-later" }));
    await page.waitForTimeout(600);
    await quiet(net);
    assert.deepEqual(tally(net, from).byProject, { "s-later": 1 }, "the change reads Cedar alone");
    const later = await cardOf(page, "s-later").evaluate((card) => ({ summary: card.dataset.summary, retry: !!card.querySelector(".project-list-retry") }));
    assert.deepEqual(later, { summary: "open", retry: false });
    assert.equal(await textOf(cardOf(page, "s-later")), expected["s-later"], "the numbers read before");
    pass(run.name, "read before, a page not whole keeps its numbers", null);
    // Another card still opens its page, and Home comes back as it was.
    await cardOf(page, "s-ok").locator(".project-list-open").click();
    await page.locator('[data-project-home="s-ok"]').waitFor({ timeout: 10_000 });
    await page.locator(".catchup-nav").first().click();
    await page.locator('[data-project-row="s-ok"]').waitFor({ timeout: 10_000 });
    await settled();
    assert.equal(await page.locator("#app-recovery-title").count(), 0);
    assert.equal(await textOf(cardOf(page, "s-keptbad")), expected["s-keptbad"]);
    assert.equal(await textOf(cardOf(page, "s-later")), expected["s-later"]);
    pass(run.name, "a card opens its page and Home comes back", null);
    await page.waitForTimeout(300);
    await shot("page", page);
    assert.equal(report.errors.length, errorsBefore, "no page error");
  } finally {
    await context.close();
  }
}

try {
  try {
    await load();
  } catch (error) {
    report.errors.push(`load: ${error.stack}`);
    console.error("load", error);
  }
  for (const run of lookRuns) {
    try {
      await looks(run);
    } catch (error) {
      report.errors.push(`${run.name}: ${error.stack}`);
      console.error(run.name, error);
    }
  }
  for (const run of incompleteRuns) {
    try {
      await incomplete(run);
    } catch (error) {
      report.errors.push(`${run.name}: ${error.stack}`);
      console.error(run.name, error);
    }
  }
} finally {
  await browser.close();
  await writeFile(join(output, "project-summary-check.json"), `${JSON.stringify({ ...report, passed }, null, 2)}\n`);
}
assert.deepEqual(report.unexpected, [], "nothing went to another host or wrote what this fixture does not answer");
assert.deepEqual(report.errors, [], "no page errors");
console.log(`project-summary-check: load ${report.load ? "measured" : "failed"}, ${report.runs.length} runs, ${passed} checks`);
