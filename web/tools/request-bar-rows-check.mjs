// R-64 in Chromium, every API answered here (no Core, no daily configuration), through the production build: a
// request's bar draws at most five outcomes a row, the rest going on in the rows below, each block with its own name.
// Four requests, each the team's, unfolded: five outcomes (one row), six (5 + 1), seven with long names (5 + 2) and
// eleven (5 + 5 + 1). Each row starts at the first column and every block is as wide; the bar's count and its next
// step stay as they were; a cut name reads whole under the bar by keyboard (Tab to it, Enter) at 1180 px and by a tap
// on a 390 px phone; nothing is wider than the window and nothing is sent. Also in Chinese at 1180.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/request-bar-rows-check.mjs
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
const report = { request: "R-64", runs: [], posts: [], unexpected: [], errors: [] };
const HOST = "localhost:47395";
const now = Date.now();
const at = (minutes) => new Date(now - minutes * 60_000).toISOString();

const base = {
  harness: "claude", model: "opus", color: "sage", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0,
  lastSeq: 40, reviewedSeq: 40, goal: "", connectionState: "connected", status: "idle", cwd: "/w/atlas", projectId: "p-dev",
};
const agents = [
  { ...base, id: "l", name: "Dev Lead", kind: "lead" },
  { ...base, id: "x", name: "YN-300 · 按批准的设计实现", kind: "executor", status: "working",
    executor: { state: "running", task: { id: "YN-300", title: "七步实施", shortName: "七步实施" } } },
];
const projects = [{ id: "p-dev", name: "Atlas dev", defaultDirs: {}, createdAt: "", updatedAt: "" }];
const lead = { agentId: "l", name: "Dev Lead", state: "active" };
const executor = { agentId: "x", name: "YN-300 · 按批准的设计实现", kind: "executor", state: "running" };
const node = (type, props, children) => (children ? { type, props, children } : { type, props });
let id = 700;
/** A status card bound to `task` whose summary names its Plan of `names` as the task's progress: the first done, the second in progress. */
const planned = (key, task, names, minutes) => ({
  id: id++, key, kind: "status", title: `${task} · 实施中`, version: 2, owner: lead, author: { agentId: "x", name: executor.name },
  updatedAt: at(minutes), updatedTurnId: "t1", status: { asOf: at(minutes), validFor: 86_400, stale: false },
  body: { root: "body", elements: {
    body: node("BriefBody", { summary: { lead: "lead", progress: "plan", size: "wide" } }, ["lead", "plan"]),
    lead: node("Markdown", { text: "In progress." }),
    plan: node("Plan", { title: "Steps", steps: names.map((text, i) => ({ id: `s${i + 1}`, text, state: i === 0 ? "done" : i === 1 ? "doing" : "todo" })) }),
  } },
  attachments: [], refs: {}, seen: null, history: false,
  card: { task: { id: task, title: task, shortName: null, status: "doing", archived: false }, responsible: executor },
});
const SEVEN = ["第一步：合成报告改版时保留表格", "第二步：写明任务卡计划的步骤名", "第三步：按原话另开关联的新请求", "第四步：让执行者查到所属的请求",
  "第五步：按提交汇总检查并通知换头", "第六步：对齐资源说明与目录报错", "第七步：拒绝超前时间并标明来源"];
const short = (n) => Array.from({ length: n }, (_, i) => `Step ${i + 1}`);
// n: the request's number, its outcomes, the rows its bar must draw.
const cases = [
  { n: 70, names: SEVEN, rows: [5, 2] },
  { n: 71, names: short(5), rows: [5] },
  { n: 72, names: short(6), rows: [5, 1] },
  { n: 73, names: short(11), rows: [5, 5, 1] },
];
const sections = cases.map((c, i) => planned(`yn-${300 + i}`, `YN-${300 + i}`, c.names, 2 + i));
const requests = cases.map((c, i) => ({
  id: `req-${c.n}`, n: c.n, text: `R-${c.n} 的原话`, textBlocks: null, images: [], files: [], title: `${c.names.length} 步的请求`,
  createdAt: at(60 + i), frontAgentId: "l", messageId: `m${c.n}`, delivery: "accepted", replies: [],
  notes: [{ note: "好，交给执行者。", by: { agentId: "l", name: "Dev Lead" }, at: at(59 + i) }], routes: [],
  cards: [{ sectionId: sections[i].id, key: sections[i].key, title: sections[i].title, live: true, responsible: executor,
    task: { id: `YN-${300 + i}`, status: "doing", archived: false, progress: null, blocker: null }, result: null, deliverables: null, prs: { items: [] } }],
  state: "doing", confirmedAt: null, progress: { cards: 1, ended: 0 }, lines: [],
}));
const home = () => ({
  generatedAt: at(0), order: ["p-dev"], needsYou: [],
  projects: [{
    project: { id: "p-dev", name: "Atlas dev" }, agents: { working: 1, idle: 1, waiting: 0, error: 0, offline: 0, total: 2 },
    contentEditors: { version: 1, editorAgentIds: ["l"] }, errors: [], pending: [], jobs: [], unseen: 0, missing: [],
    brief: { version: 9, history: [], sections },
  }],
});
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" };
const words = {
  en: { label: (done, total) => `Done ${done}/${total}`, next: `NextYN-300 · 按批准的设计实现: ${SEVEN[1]}`, whole: `${SEVEN[6]} — planned` },
  "zh-Hans": { label: (done, total) => `完成 ${done}/${total}`, next: `下一步YN-300 · 按批准的设计实现：${SEVEN[1]}`, whole: `${SEVEN[6]} — 计划` },
};

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });
const runs = [
  { name: "1180", viewport: { width: 1180, height: 1400 }, phone: false, language: "en" },
  { name: "phone-390", viewport: { width: 390, height: 844 }, phone: true, language: "en" },
  { name: "zh-1180", viewport: { width: 1180, height: 1400 }, phone: false, language: "zh-Hans" },
];
try {
  for (const run of runs) await check(run);
} finally {
  await browser.close();
  await writeFile(join(output, "request-bar-rows-check.json"), `${JSON.stringify(report, null, 2)}\n`);
}
assert.deepEqual(report.unexpected, [], "nothing was asked of another host");
assert.deepEqual(report.errors, [], "no page errors");
assert.deepEqual(report.posts, [], "nothing but reads");
console.log(`request-bar-rows-check: ${report.runs.length} runs, ${report.runs.reduce((n, run) => n + run.checks.length, 0)} checks`);

async function check(run) {
  const result = { run: run.name, checks: [], shots: [] };
  report.runs.push(result);
  const pass = (name, extra = {}) => {
    result.checks.push({ name, ...extra });
    console.log(`PASS [${run.name}] ${name}`);
  };
  const w = words[run.language];
  const context = await browser.newContext({
    viewport: run.viewport, locale: run.language === "en" ? "en-US" : "zh-CN", timezoneId: "UTC",
    ...(run.phone ? { isMobile: true, hasTouch: true } : {}),
  });
  await context.addInitScript((language) => {
    if (window !== window.top) return;
    window.EventSource = class { close() {} };
    localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
  }, run.language);
  await context.route("**/*", async (route) => {
    const request = route.request(), url = new URL(request.url()), method = request.method(), path = url.pathname;
    if (url.host !== HOST) {
      report.unexpected.push(request.url());
      return route.abort();
    }
    if (path === "/api/workspace") return route.fulfill({ json: { workspace: { id: "ws-r64" }, agents, projects, runtime: { connected: true }, defaultCwd: "/w" } });
    if (path === "/api/home") return route.fulfill({ json: home() });
    if (method === "POST" && path === "/api/collaboration/github_repositories") return route.fulfill({ json: { repositories: [], links: [] } });
    if (method === "POST" && /^\/api\/projects\/[^/]+\/brief\/opened$/.test(path)) {
      const body = JSON.parse(request.postData() || "{}");
      return route.fulfill({ json: { projectId: "p-dev", sectionId: body.sectionId, key: body.key, version: body.version, at: at(0), recorded: true } });
    }
    if (method !== "GET") {
      if (/^\/api\/agents\/\w\/review$/.test(path)) return route.fulfill({ json: { ok: true } });
      report.posts.push({ run: run.name, method, path });
      return route.fulfill({ status: 500, json: { error: "not answered by this fixture" } });
    }
    const detail = path.match(/^\/api\/agents\/(\w+)$/);
    if (detail) return route.fulfill({ json: { agent: agents.find((agent) => agent.id === detail[1]), pending: [], messageReceipts: [], artifacts: [], turns: [] } });
    if (/^\/api\/projects\/[^/]+\/requests$/.test(path))
      return route.fulfill({ json: { requests, hasMore: false,
        installedRelease: { releaseId: "core-20261201-0000000", version: "0.40.0", gitSha: "0".repeat(40) }, mergedAfterInstalled: 0 } });
    const json = {
      "/api/machines": { machines: [] }, "/api/updates": unmanagedUpdates, "/api/jobs/budget": idleJobsBudget,
      "/api/jobs": noJobs, "/api/jobs/live": noLiveJobs, "/api/ci": noCiRuns, "/api/ci/live": noCiRuns, "/api/reviews": noReviews,
      "/api/machine-load": { at: at(0), cpu: { cores: 16, totalPct: 10, jobsPct: 4, agentsPct: null, otherPct: null },
        memory: { totalMiB: 65536, usedMiB: 16000, availableMiB: 49536, jobsMiB: 2048, agentsMiB: null }, gpus: null, jobs: [] },
      "/api/machine-live": { machines: [] }, "/api/collaboration/github_repositories": { repositories: [], links: [] },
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
  const shot = async (name, target = page) => {
    const file = `${run.name}-${name}.png`;
    await target.screenshot({ path: join(output, file) });
    result.shots.push(file);
  };
  const press = (locator) => (run.phone ? locator.tap() : locator.click());
  const block = (n) => page.locator(`[data-request-block="${n}"]`);
  const text = (locator) => locator.evaluate((el) => el.textContent.replace(/\s+/g, " ").trim());
  /** A bar's blocks by row: how many in each, whether each row starts at the first column and every block is as wide. */
  const rowsOf = (locator) => locator.locator(".request-bar-cell").evaluateAll((els) => {
    const cells = els.map((el) => {
      const box = el.getBoundingClientRect(), name = el.querySelector(".request-bar-name");
      return { top: Math.round(box.top), left: Math.round(box.left), width: Math.round(box.width), name: name.textContent, cut: name.scrollWidth > name.clientWidth };
    });
    const tops = [...new Set(cells.map((c) => c.top))].sort((a, b) => a - b);
    const lefts = [...new Set(cells.map((c) => c.left))].sort((a, b) => a - b);
    return {
      counts: tops.map((top) => cells.filter((c) => c.top === top).length),
      names: cells.map((c) => c.name),
      aligned: cells.every((c, i) => c.left === lefts[i % lefts.length]) && cells.every((c) => Math.abs(c.width - cells[0].width) <= 1),
      // Each block's name sits under its own segment: a row's names above the next row's segments.
      width: cells[0].width, cut: cells.filter((c) => c.cut).length,
    };
  });
  try {
    await page.goto(`http://${HOST}/#/home?w=ws-r64`);
    const open = page.locator('[data-glance-project="p-dev"] .project-glance-open');
    await open.waitFor({ timeout: 15_000 });
    await press(open);
    await block(70).waitFor({ timeout: 15_000 });
    await page.waitForTimeout(300);
    // Each request unfolded; its bar shows under its first look either way (R-68).
    for (const { n } of cases) {
      const title = block(n).locator(".request-block-title");
      if ((await title.getAttribute("aria-expanded")) !== "true") await press(title);
      await block(n).locator(".request-bar").waitFor({ timeout: 10_000 });
    }

    for (const c of cases) {
      const b = block(c.n);
      const rows = await rowsOf(b);
      assert.deepEqual(rows.counts, c.rows, `R-${c.n}: ${JSON.stringify(rows)}`);
      assert.ok(rows.aligned, `R-${c.n}: ${JSON.stringify(rows)}`);
      assert.deepEqual(rows.names, c.names, `R-${c.n}: each block keeps its own name, in order`);
      assert.equal(await text(b.locator(".request-bar-label")), w.label(1, c.names.length), `R-${c.n}: the count as before`);
      await shot(`r${c.n}`, b);
      pass(`R-${c.n}: ${c.names.length} outcomes are ${c.rows.join(" + ")}, aligned, each with its name; ${w.label(1, c.names.length)}`, rows);
    }
    const seven = block(70);
    assert.equal(await text(seven.locator(".request-next")), w.next, "the step in progress as before");
    pass("R-70: its next step is the one in progress, as before");

    // A cut name, whole: by keyboard (Tab from the title to the seventh, Enter) or by a tap, under the bar; again, gone.
    const seventh = seven.locator(".request-bar-seg").nth(6);
    if (run.phone) await seventh.tap();
    else {
      await seven.locator(".request-block-title").focus();
      let reached = -1;
      for (let i = 0; i < 20 && reached !== 6; i++) {
        await page.keyboard.press("Tab");
        reached = await seven.locator(".request-bar-seg").evaluateAll((els) => els.indexOf(document.activeElement));
      }
      assert.equal(reached, 6, "Tab goes through the first row to the seventh, in the second");
      await page.keyboard.press("Enter");
    }
    assert.equal(await text(seven.locator(".request-bar-detail")), w.whole);
    await shot("r70-seventh-whole", seven);
    if (run.phone) await seventh.tap();
    else await page.keyboard.press("Enter");
    assert.equal(await text(seven.locator(".request-bar-detail")), "");
    pass(`R-70: ${run.phone ? "a tap" : "Tab and Enter"} shows the seventh's name whole, and again hides it`);

    const widths = await page.evaluate(() => {
      const edge = document.querySelector(".home-view").getBoundingClientRect().right;
      const over = [...document.querySelectorAll(".request-block, .request-bar, .request-bar-cells")]
        .filter((el) => el.getBoundingClientRect().right > edge + 1).map((el) => el.className);
      return { page: document.scrollingElement.scrollWidth, window: innerWidth, over };
    });
    assert.ok(widths.page <= widths.window + 1, JSON.stringify(widths));
    assert.deepEqual(widths.over, []);
    await shot("page", page);
    pass("nothing wider than the window", widths);
  } catch (error) {
    await shot("failure").catch(() => {});
    throw error;
  } finally {
    await context.close();
  }
}
