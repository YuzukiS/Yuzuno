// YN-245 (R-60 #3) in Chromium, every API answered here (no Core, no daily configuration), through the production build:
// a request's bar no longer has the line above it that said the summary may be out of date ("Summary written …: what
// follows may be out of date", "Summary past its validity"; 摘要写于…下面可能已不准, 摘要已过有效期), and nothing takes its
// place. Synthetic data:
//  - R-41: its card written before #1130 merged and the user's follow-up, which the project answered;
//  - R-42: its status past its validity, nothing Core knows after it.
// What stays, checked here: folded, the now line's time, what came after it and the status's validity, the follow-up;
// unfolded, the bar first in its part, dimmed as before, its segments and next step, and the follow-up with the
// project's reply, read by their words (not one version's markup).
// At 1180 px and on a 390 px phone, in English and in Chinese; nothing wider than the window; nothing is sent.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/request-summary-line-check.mjs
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
const report = { task: "YN-245", runs: [], posts: [], unexpected: [], errors: [] };
const HOST = "localhost:47395";
const now = Date.now();
const at = (minutes) => new Date(now - minutes * 60_000).toISOString();

const base = {
  harness: "claude", model: "opus", color: "sage", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0,
  lastSeq: 40, reviewedSeq: 40, goal: "", connectionState: "connected", status: "idle", cwd: "/w/atlas", projectId: "p-dev",
};
const agents = [
  { ...base, id: "l", name: "Dev Lead", kind: "lead" },
  { ...base, id: "x", name: "YN-231 · 按批准的设计实现", kind: "executor", status: "working",
    executor: { state: "running", task: { id: "YN-231", title: "导出设置", shortName: "导出设置" } } },
];
const projects = [{ id: "p-dev", name: "Atlas dev", defaultDirs: {}, createdAt: "", updatedAt: "" }];
const lead = { agentId: "l", name: "Dev Lead", state: "active" };
const executor = { agentId: "x", name: "YN-231 · 按批准的设计实现", kind: "executor", state: "running" };
const node = (type, props, children) => (children ? { type, props, children } : { type, props });
const md = (text) => node("Markdown", { text });
let id = 500;
/** A status card bound to `task` whose summary names its Plan of `steps` as the task's progress. */
const planned = (key, title, task, steps, minutes, status) => ({
  id: id++, key, kind: "status", title, version: 3, owner: lead, author: { agentId: "x", name: executor.name }, updatedAt: at(minutes),
  updatedTurnId: "t1", status,
  body: { root: "body", elements: {
    body: node("BriefBody", { summary: { lead: "lead", progress: "plan", size: "wide" } }, ["lead", "plan"]),
    lead: md("进行中。"), plan: node("Plan", { title: "进度", steps }),
  } },
  attachments: [], refs: {}, seen: null, history: false,
  card: { task: { id: task, title: task, shortName: null, status: "doing", archived: false }, responsible: executor },
});
const r41Card = planned("yn-231", "导出", "YN-231",
  [{ id: "a", text: "导出 CSV 文件", state: "doing" }, { id: "b", text: "导出 JSON 文件", state: "todo" }], 60,
  { asOf: at(60), validFor: 86_400, stale: false });
const r42Card = planned("yn-232", "导入", "YN-232",
  [{ id: "a", text: "导入 CSV 文件", state: "doing" }, { id: "b", text: "导入 JSON 文件", state: "todo" }], 300,
  { asOf: at(300), validFor: 3600, stale: true });
const sections = [r41Card, r42Card];
const card = (s, task, prs = []) => ({
  sectionId: s.id, key: s.key, title: s.title, live: true, responsible: executor,
  task: { id: task, status: "doing", archived: false, progress: null, blocker: null }, result: null, deliverables: null, prs: { items: prs },
});
const request = (n, title, minutes, cards, extra = {}) => ({
  id: `req-${n}`, n, text: `R-${n} 的原话`, textBlocks: null, images: [], files: [], title, createdAt: at(minutes), frontAgentId: "l",
  messageId: `m${n}`, delivery: "accepted", replies: [], notes: [{ note: "好，交给执行者。", by: { agentId: "l", name: "Dev Lead" }, at: at(minutes - 1) }],
  routes: [], cards, state: "doing", confirmedAt: null, progress: { cards: cards.length, ended: 0 }, lines: [], ...extra,
});
const merged = { number: 1130, title: "[YN-231] 导出 CSV", url: "https://github.com/o/atlas/pull/1130", repository: "o/atlas", state: "merged",
  mergedAt: at(10), installed: null };
const requests = [
  request(42, "导入设置", 400, [card(r42Card, "YN-232")]),
  request(41, "导出设置", 200, [card(r41Card, "YN-231", [merged])], {
    replies: [{ n: 1, text: "还要 JSON", textBlocks: null, images: [], files: [], at: at(5), messageId: "m41-1",
      deliveredTo: [{ agentId: "l", delivery: "accepted" }] }],
    notes: [{ note: "好，交给执行者。", by: { agentId: "l", name: "Dev Lead" }, at: at(199) },
      { note: "好，CSV 之后做 JSON。", by: { agentId: "l", name: "Dev Lead" }, at: at(3), replyTo: [1] }],
  }),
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
const BANNER = /Summary written|may be out of date|Summary past its validity|摘要写于|可能已不准|摘要已过有效期/;
const words = {
  en: { later: /since then #1130 merged/, expired: /past its validity/, follow: "Follow-up #1" },
  "zh-Hans": { later: /之后#1130 合入/, expired: /已过有效期/, follow: "追问 #1" },
};

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });
const runs = [
  { name: "en-1180", viewport: { width: 1180, height: 1100 }, phone: false, language: "en" },
  { name: "en-phone-390", viewport: { width: 390, height: 844 }, phone: true, language: "en" },
  { name: "zh-1180", viewport: { width: 1180, height: 1100 }, phone: false, language: "zh-Hans" },
  { name: "zh-phone-390", viewport: { width: 390, height: 844 }, phone: true, language: "zh-Hans" },
];
try {
  for (const run of runs) await check(run);
} finally {
  await browser.close();
  await writeFile(join(output, "request-summary-line-check.json"), `${JSON.stringify(report, null, 2)}\n`);
}
assert.deepEqual(report.unexpected, [], "nothing was asked of another host");
assert.deepEqual(report.errors, [], "no page errors");
assert.deepEqual(report.posts, [], "nothing but reads");
console.log(`request-summary-line-check: ${report.runs.length} runs, ${report.runs.reduce((n, run) => n + run.checks.length, 0)} checks`);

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
    if (path === "/api/workspace") return route.fulfill({ json: { workspace: { id: "ws-yn245" }, agents, projects, runtime: { connected: true }, defaultCwd: "/w" } });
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
    if (/^\/api\/projects\/[^/]+\/requests$/.test(path)) return route.fulfill({ json: { requests, hasMore: false } });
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
  try {
    await page.goto(`http://${HOST}/#/home?w=ws-yn245`);
    const open = page.locator('[data-glance-project="p-dev"] .project-glance-open');
    await open.waitFor({ timeout: 15_000 });
    await press(open);
    await block(41).waitFor({ timeout: 15_000 });
    await page.waitForTimeout(300);

    // Folded: the now line's time and what came after it, the status's validity, the follow-up; no line about the summary.
    const now41 = block(41).locator('.request-look-line[data-look="now"]');
    assert.match(await text(now41.locator(".request-look-meta")), w.later);
    assert.equal(await now41.getAttribute("data-dim"), "", "written before what came after: dimmed");
    assert.match(await text(block(42).locator('.request-look-line[data-look="now"] .request-look-meta')), w.expired);
    const follow41 = block(41).locator('.request-look-line[data-look="follow"]');
    assert.equal(await text(follow41.locator(".request-look-label")), w.follow);
    assert.ok((await text(follow41)).includes("好，CSV 之后做 JSON。"), "the project's reply, folded");
    assert.doesNotMatch(await text(page.locator(".home-view")), BANNER);
    pass("folded: the now line says when and what came after, R-42's status its validity, R-41 its follow-up; nothing says the summary may be out of date");
    await shot("folded", page);

    // Unfolded: the bar first in its part, nothing above it, dimmed as before; its segments and next step; the follow-up.
    const facts = {};
    for (const n of [41, 42]) {
      await press(block(n).locator('.request-block-foot > .request-block-more[data-view="cards"]'));
      await block(n).locator(".request-block-now .request-bar").waitFor({ timeout: 10_000 });
      facts[n] = await block(n).evaluate((el) => {
        const now = el.querySelector(".request-block-now");
        const bar = now.querySelector(".request-bar");
        const next = now.querySelector(".request-next");
        const shown = (node) => !!node && node.getBoundingClientRect().height > 0;
        // The follow-up and the project's reply, each readable on the page, whichever way the block draws them.
        const readable = (said) => [...el.querySelectorAll("*")].some((node) => shown(node) && [...node.childNodes]
          .some((child) => child.nodeType === Node.TEXT_NODE && child.textContent.includes(said)));
        return {
          stale: el.querySelectorAll(".request-stale").length, text: el.textContent.replace(/\s+/g, " "),
          first: now.firstElementChild?.className ?? null,
          gapAbove: Math.round(bar.getBoundingClientRect().top - now.getBoundingClientRect().top),
          paddingTop: parseFloat(getComputedStyle(now).paddingTop),
          dim: bar.hasAttribute("data-dim"), opacity: getComputedStyle(bar).opacity,
          segments: [...bar.querySelectorAll(".request-bar-seg")].filter(shown).length, next: shown(next),
          follow: { words: readable("还要 JSON"), reply: readable("好，CSV 之后做 JSON。") },
        };
      });
      const f = facts[n];
      assert.equal(f.stale, 0, `R-${n}`);
      assert.doesNotMatch(f.text, BANNER, `R-${n}`);
      assert.equal(f.first, "request-bar", `R-${n}: the bar first, nothing above it`);
      assert.ok(f.gapAbove <= f.paddingTop + 1, `R-${n}: no space above the bar beyond its part's padding: ${JSON.stringify(f)}`);
      assert.deepEqual([f.dim, f.opacity], [true, "0.75"], `R-${n}: dimmed as before`);
      assert.deepEqual([f.segments, f.next], [2, true], `R-${n}: its segments and next step`);
      if (n === 41) assert.deepEqual(f.follow, { words: true, reply: true }, "R-41's follow-up and the project's reply, readable");
      delete f.text;
      await shot(`r${n}-unfolded`, block(n));
    }
    result.facts = facts;
    pass("unfolded: the bar first, dimmed as before, its two segments and next step; R-41's follow-up and reply readable; nothing says the summary may be out of date", facts);

    const widths = await page.evaluate(() => {
      const view = document.querySelector(".home-view");
      const edge = view.getBoundingClientRect().right;
      const over = [...document.querySelectorAll(".request-block, .request-bar, .request-bar-cells, .request-block-foot, .request-next, .request-follow")]
        .filter((el) => el.getBoundingClientRect().right > edge + 1).map((el) => el.className);
      return { page: document.scrollingElement.scrollWidth, window: innerWidth, over };
    });
    assert.ok(widths.page <= widths.window + 1, JSON.stringify(widths));
    assert.deepEqual(widths.over, []);
    pass("nothing wider than the window", widths);
    await shot("unfolded", page);
  } catch (error) {
    await shot("failure").catch(() => {});
    throw error;
  } finally {
    await context.close();
  }
}
