// R-68 in Chromium, every API answered here (no Core, no daily configuration), through the production build: a
// request's bar and its next step show under its first look while it is folded, above its ways in (Follow up,
// Conversation, Details), and stay the one bar when its Details or its conversation is open. Two requests: R-14 as the
// user saw it (Core's bar from its task's three installed PRs, the task waiting on a condition) and R-70, a Plan of
// seven, its bar in two rows (5 + 2, R-64). At 1280 px, on a 390 px phone and in Chinese at 1280; nothing is wider than
// the window and nothing is sent.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/request-progress-visible-check.mjs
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
const report = { request: "R-68", runs: [], posts: [], unexpected: [], errors: [] };
const HOST = "localhost:47396";
const now = Date.now();
const at = (minutes) => new Date(now - minutes * 60_000).toISOString();

const base = {
  harness: "claude", model: "opus", color: "sage", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0,
  lastSeq: 40, reviewedSeq: 40, goal: "", connectionState: "connected", status: "idle", cwd: "/w/atlas", projectId: "p-dev",
};
const agents = [
  { ...base, id: "l", name: "Dev Lead", kind: "lead" },
  { ...base, id: "x", name: "YN-300 · 七步实施", kind: "executor", status: "working",
    executor: { state: "running", task: { id: "YN-300", title: "七步实施", shortName: "七步实施" } } },
];
const projects = [{ id: "p-dev", name: "Atlas dev", defaultDirs: {}, createdAt: "", updatedAt: "" }];
const lead = { agentId: "l", name: "Dev Lead", state: "active" };
const executor = { agentId: "x", name: "YN-300 · 七步实施", kind: "executor", state: "running" };
const node = (type, props, children) => (children ? { type, props, children } : { type, props });
const md = (text) => ({ root: "body", elements: { body: node("BriefBody", {}, ["t"]), t: node("Markdown", { text }) } });
const BLOCKER = "旧版高 CPU 峰值未复现；出现可比的样本时在本任务续查。";
const SEVEN = ["第一步：合成报告改版时保留表格", "第二步：写明任务卡计划的步骤名", "第三步：按原话另开关联的新请求", "第四步：让执行者查到所属的请求",
  "第五步：按提交汇总检查并通知换头", "第六步：对齐资源说明与目录报错", "第七步：拒绝超前时间并标明来源"];
const status14 = { id: 701, key: "yn-197", kind: "status", title: "CPU 调查", version: 3, owner: lead, author: { agentId: "l", name: "Dev Lead" },
  updatedAt: at(45), updatedTurnId: "t1", status: { asOf: at(45), validFor: 86_400, stale: false },
  body: md("十分钟采样完成；旧版高负载现场尚未复现。"), attachments: [], refs: {}, seen: null, history: false,
  card: { task: { id: "YN-197", title: "YN-197", shortName: "CPU调查", status: "blocked", archived: false }, responsible: { ...lead, kind: "lead" } } };
const plan70 = { id: 702, key: "yn-300", kind: "status", title: "YN-300 · 实施中", version: 2, owner: lead, author: { agentId: "x", name: executor.name },
  updatedAt: at(3), updatedTurnId: "t2", status: { asOf: at(3), validFor: 86_400, stale: false },
  body: { root: "body", elements: {
    body: node("BriefBody", { summary: { lead: "lead", progress: "plan", size: "wide" } }, ["lead", "plan"]),
    lead: node("Markdown", { text: "In progress." }),
    plan: node("Plan", { title: "Steps", steps: SEVEN.map((text, i) => ({ id: `s${i + 1}`, text, state: i === 0 ? "done" : i === 1 ? "doing" : "todo" })) }),
  } },
  attachments: [], refs: {}, seen: null, history: false,
  card: { task: { id: "YN-300", title: "YN-300", shortName: null, status: "doing", archived: false }, responsible: executor } };
const sections = [status14, plan70];
const pull = (number, title) => ({ number, title, url: `https://example.test/pull/${number}`, repository: "o/r", state: "merged",
  mergedAt: at(600), installed: true });
const request = (n, minutes, title, card) => ({
  id: `req-${n}`, n, text: `R-${n} 的原话`, textBlocks: null, images: [], files: [], title, createdAt: at(minutes), frontAgentId: "l",
  messageId: `m${n}`, delivery: "accepted", replies: [], notes: [{ note: "好，交给执行者。", by: { agentId: "l", name: "Dev Lead" }, at: at(minutes - 1) }],
  routes: [], cards: [card], state: "doing", confirmedAt: null, progress: { cards: 1, ended: 0 }, lines: [],
});
const requests = [
  request(70, 60, "七步的请求", { sectionId: plan70.id, key: plan70.key, title: plan70.title, live: true, responsible: executor,
    task: { id: "YN-300", status: "doing", archived: false, progress: null, blocker: null }, result: null, deliverables: null, prs: { items: [] } }),
  request(14, 900, "检查 Core CPU 与优化覆盖", { sectionId: status14.id, key: status14.key, title: status14.title, live: true,
    responsible: { ...lead, kind: "lead" }, task: { id: "YN-197", status: "blocked", archived: false, progress: null, blocker: BLOCKER },
    result: null, deliverables: null,
    prs: { items: [pull(1040, "perf(core): 收件查询只读自己的邮件"), pull(1042, "perf(core): 状态文件整块读，输出按需读"),
      pull(1047, "perf(core): 自动继续先看列表再读全文")] } }),
];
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
  en: { label14: "Done 3/3 · usable 3", next14: `Next${BLOCKER}`, label70: "Done 1/7", details: "Details 4" },
  "zh-Hans": { label14: "完成 3/3 · 可用 3", next14: `下一步${BLOCKER}`, label70: "完成 1/7", details: "详情 4" },
};

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });
const runs = [
  { name: "1280", viewport: { width: 1280, height: 1000 }, phone: false, language: "en" },
  { name: "phone-390", viewport: { width: 390, height: 844 }, phone: true, language: "en" },
  { name: "zh-1280", viewport: { width: 1280, height: 1000 }, phone: false, language: "zh-Hans" },
];
try {
  for (const run of runs) await check(run);
} finally {
  await browser.close();
  await writeFile(join(output, "request-progress-visible-check.json"), `${JSON.stringify(report, null, 2)}\n`);
}
assert.deepEqual(report.unexpected, [], "nothing was asked of another host");
assert.deepEqual(report.errors, [], "no page errors");
assert.deepEqual(report.posts, [], "nothing but reads");
console.log(`request-progress-visible-check: ${report.runs.length} runs, ${report.runs.reduce((n, run) => n + run.checks.length, 0)} checks`);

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
    if (path === "/api/workspace") return route.fulfill({ json: { workspace: { id: "ws-r68" }, agents, projects, runtime: { connected: true }, defaultCwd: "/w" } });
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
        installedRelease: { releaseId: "core-20261201-0000000", version: "0.41.0", gitSha: "0".repeat(40) }, mergedAfterInstalled: 0 } });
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
  /** Where a block's parts are, top to bottom, how many bars and next steps it draws, and whether each is seen. */
  const layout = (n) => block(n).evaluate((el) => {
    const box = (selector) => {
      const part = el.querySelector(selector);
      if (!part) return null;
      const r = part.getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right),
        seen: r.width > 0 && r.height > 0 && getComputedStyle(part).visibility !== "hidden" };
    };
    const rows = (cells) => [...new Set(cells.map((c) => Math.round(c.getBoundingClientRect().top)))].map((top) =>
      cells.filter((c) => Math.round(c.getBoundingClientRect().top) === top).length);
    return {
      look: box(":scope > .request-look"), now: box(":scope > .request-block-now"), foot: box(":scope > .request-block-foot"),
      body: box(":scope > .request-block-body"), bars: el.querySelectorAll(".request-bar").length, nexts: el.querySelectorAll(".request-next").length,
      inBody: el.querySelectorAll(".request-block-body .request-bar, .request-block-body .request-next").length,
      rows: rows([...el.querySelectorAll(".request-bar-cell")]),
    };
  });
  const between = (l, where) => {
    assert.ok(l.now?.seen, `${where}: the bar is seen ${JSON.stringify(l)}`);
    assert.ok(l.look.bottom <= l.now.top && l.now.bottom <= l.foot.top, `${where}: under the first look, above its ways in ${JSON.stringify(l)}`);
    assert.equal(l.bars, 1, where);
    assert.equal(l.inBody, 0, where);
  };
  try {
    await page.goto(`http://${HOST}/#/home?w=ws-r68`);
    const open = page.locator('[data-glance-project="p-dev"] .project-glance-open');
    await open.waitFor({ timeout: 15_000 });
    await press(open);
    await block(14).waitFor({ timeout: 15_000 });
    await page.waitForTimeout(300);

    // Folded: R-14's bar, its names and its next step, between its first look and its ways in.
    const r14 = block(14);
    assert.equal(await r14.locator(".request-block-title").getAttribute("aria-expanded"), "false", "R-14 folded");
    let l = await layout(14);
    assert.equal(l.body, null);
    between(l, "R-14 folded");
    assert.equal(l.nexts, 1);
    assert.equal(await text(r14.locator(".request-bar-label")), w.label14);
    assert.deepEqual(await r14.locator(".request-bar-name").evaluateAll((els) => els.map((el) => el.textContent.trim())),
      requests[1].cards[0].prs.items.map((pr) => `#${pr.number} ${pr.title}`));
    assert.equal(await text(r14.locator(".request-next")), w.next14);
    assert.equal(await text(r14.locator('.request-block-more[data-view="cards"]')), w.details);
    await shot("r14-folded", r14);
    pass("R-14 folded: its count, its three outcomes by name and the condition it waits on, under the first look", l);

    // R-70 folded: a Plan of seven, five a row.
    l = await layout(70);
    between(l, "R-70 folded");
    assert.deepEqual(l.rows, [5, 2]);
    assert.equal(await text(block(70).locator(".request-bar-label")), w.label70);
    await shot("r70-folded", block(70));
    pass("R-70 folded: its Plan's bar, five a row (5 + 2)", l);

    // Details open: the bar where it was, once; Details below its ways in, with the same count.
    await press(r14.locator('.request-block-more[data-view="cards"]'));
    await r14.locator(".request-block-body").waitFor();
    l = await layout(14);
    between(l, "R-14 at Details");
    assert.ok(l.foot.bottom <= l.body.top, "Details under its ways in");
    assert.equal(await text(r14.locator('.request-block-more[data-view="cards"]')), w.details);
    assert.equal(await r14.locator('.request-block-details .request-evidence section[data-evidence="installed"] li').count(), 3, "its PRs stay under Details");
    await shot("r14-details", r14);
    pass("R-14 at Details: still the one bar, its PRs under Details, the count as before", l);

    // Its conversation: still the one bar.
    await press(r14.locator('.request-block-more[data-view="thread"]'));
    await r14.locator('.request-block-body[data-view="thread"]').waitFor();
    l = await layout(14);
    between(l, "R-14 at its conversation");
    await shot("r14-conversation", r14);
    pass("R-14 at its conversation: still the one bar", l);

    const widths = await page.evaluate(() => {
      const edge = document.querySelector(".home-view").getBoundingClientRect().right;
      const over = [...document.querySelectorAll(".request-block, .request-block-now, .request-bar, .request-bar-cells, .request-next, .request-block-foot")]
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
