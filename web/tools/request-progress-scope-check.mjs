// YN-249 (R-64 follow-up #1) in Chromium, every API answered here (no Core, no daily configuration), through the
// production build: a task several requests share has its whole progress once, under the request it is shown under.
// Three requests, each unfolded at its Details:
//  - R-80 is shown with YN-248, a Plan of eight: one bar of eight, "Done 1/8", its next step;
//  - R-81 only joined YN-248: no bar, no count, no next step; its first look says where that progress is, and its
//    "Show R-80" step (by keyboard at 1180, a tap on a 390 px phone) brings R-80 into view; its own reply stays;
//  - R-82 has YN-249 of its own (a Plan of three) and joined YN-248: its own three only, "Done 1/3", its own result,
//    YN-248 still under its Details, and no source line.
// Across the page the eight steps are drawn once. Nothing is wider than the window and nothing is sent. Also in
// Chinese at 1180. What each block draws is written to the report and shot before it is checked, so a build from
// before the fix shows the copy it drew.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/request-progress-scope-check.mjs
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
const report = { task: "YN-249", runs: [], posts: [], unexpected: [], errors: [] };
const HOST = "localhost:47396";
const now = Date.now();
const at = (minutes) => new Date(now - minutes * 60_000).toISOString();

const base = {
  harness: "claude", model: "opus", color: "sage", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0,
  lastSeq: 40, reviewedSeq: 40, goal: "", connectionState: "connected", status: "idle", cwd: "/w/atlas", projectId: "p-dev",
};
const executor = (id, task, label) => ({ agentId: id, name: `${task} · ${label}`, kind: "executor", state: "running" });
const x248 = executor("x248", "YN-248", "按批准的设计实现");
const x249 = executor("x249", "YN-249", "红测先行修复");
const agents = [
  { ...base, id: "l", name: "Dev Lead", kind: "lead" },
  ...[[x248, "YN-248", "八步实施"], [x249, "YN-249", "进度归属"]].map(([x, task, title]) => ({ ...base, id: x.agentId, name: x.name,
    kind: "executor", status: "working", executor: { state: "running", task: { id: task, title, shortName: title } } })),
];
const projects = [{ id: "p-dev", name: "Atlas dev", defaultDirs: {}, createdAt: "", updatedAt: "" }];
const lead = { agentId: "l", name: "Dev Lead", state: "active" };
const desk = { agentId: "l", name: "Dev Lead" };
const node = (type, props, children) => (children ? { type, props, children } : { type, props });
let id = 800;
/** A status card bound to `task` whose summary names its Plan of `names` as the task's progress: the first done, the second in progress. */
const planned = (key, task, who, names, minutes) => ({
  id: id++, key, kind: "status", title: `${task} · 实施中`, version: 2, owner: lead, author: { agentId: who.agentId, name: who.name },
  updatedAt: at(minutes), updatedTurnId: "t1", status: { asOf: at(minutes), validFor: 86_400, stale: false },
  body: { root: "body", elements: {
    body: node("BriefBody", { summary: { lead: "lead", progress: "plan", size: "wide" } }, ["lead", "plan"]),
    lead: node("Markdown", { text: "In progress." }),
    plan: node("Plan", { title: "Steps", steps: names.map((text, i) => ({ id: `s${i + 1}`, text, state: i === 0 ? "done" : i === 1 ? "doing" : "todo" })) }),
  } },
  attachments: [], refs: {}, seen: null, history: false,
  card: { task: { id: task, title: task, shortName: null, status: "doing", archived: false }, responsible: who },
});
const SHARED = Array.from({ length: 8 }, (_, i) => `共享步骤 ${i + 1}`);
const OWN = ["写红测", "修复归属", "浏览器核对"];
const shared = planned("yn-248", "YN-248", x248, SHARED, 30);
const own = planned("yn-249", "YN-249", x249, OWN, 20);
const sections = [shared, own];
const card = (section, task, who, extra = {}) => ({
  sectionId: section.id, key: section.key, title: section.title, live: true, responsible: who,
  task: { id: task, status: "doing", archived: false, progress: null, blocker: null }, result: null, deliverables: null, prs: { items: [] }, ...extra,
});
const REPLY = "并入 YN-248；五步换行已交付。";
const ANSWER = "R-82 的结论：进度只算自己的三步。";
const answer = { kind: "answer", title: "R-82 的结论", note: null, text: ANSWER };
const request = (n, minutes, title, cards, notes) => ({
  id: `req-${n}`, n, text: `R-${n} 的原话`, textBlocks: null, images: [], files: [], title, createdAt: at(minutes), frontAgentId: "l",
  messageId: `m${n}`, delivery: "accepted", replies: [], notes, routes: [], cards, state: "doing", confirmedAt: null,
  progress: { cards: cards.length, ended: 0 }, lines: [],
});
// Newest first, as Core lists them: the request a task is shown under is still the lowest-numbered one routed to it.
const requests = [
  request(82, 50, "自有任务并关联共享任务", [card(shared, "YN-248", x248),
    card(own, "YN-249", x249, { result: { id: "res-249", status: "review", reportedAt: at(5) },
      deliverables: { resultId: "res-249", reportedAt: at(5), items: [answer] } })], [{ note: "好，交给执行者。", by: desk, at: at(49) }]),
  request(81, 60, "只关联共享任务", [card(shared, "YN-248", x248)], [{ note: REPLY, by: desk, at: at(10) }]),
  request(80, 120, "八步实施", [card(shared, "YN-248", x248)], [{ note: "好，交给执行者。", by: desk, at: at(119) }]),
];
const home = () => ({
  generatedAt: at(0), order: ["p-dev"], needsYou: [],
  projects: [{
    project: { id: "p-dev", name: "Atlas dev" }, agents: { working: 2, idle: 1, waiting: 0, error: 0, offline: 0, total: 3 },
    contentEditors: { version: 1, editorAgentIds: ["l"] }, errors: [], pending: [], jobs: [], unseen: 0, missing: [],
    brief: { version: 9, history: [], sections },
  }],
});
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" };
const words = {
  en: { label: (done, total) => `Done ${done}/${total}`, source: "Joined YN-248 “YN-248 · 实施中” · its whole progress is under R-80", show: "Show R-80" },
  "zh-Hans": { label: (done, total) => `完成 ${done}/${total}`, source: "并入 YN-248「YN-248 · 实施中」· 整份进度在 R-80 下", show: "查看 R-80" },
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
  await writeFile(join(output, "request-progress-scope-check.json"), `${JSON.stringify(report, null, 2)}\n`);
}
assert.deepEqual(report.unexpected, [], "nothing was asked of another host");
assert.deepEqual(report.errors, [], "no page errors");
assert.deepEqual(report.posts, [], "nothing but reads");
console.log(`request-progress-scope-check: ${report.runs.length} runs, ${report.runs.reduce((n, run) => n + run.checks.length, 0)} checks`);

async function check(run) {
  const result = { run: run.name, seen: {}, checks: [], shots: [] };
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
    if (path === "/api/workspace") return route.fulfill({ json: { workspace: { id: "ws-yn249" }, agents, projects, runtime: { connected: true }, defaultCwd: "/w" } });
    if (path === "/api/home") return route.fulfill({ json: home() });
    if (method === "POST" && path === "/api/collaboration/github_repositories") return route.fulfill({ json: { repositories: [], links: [] } });
    if (method === "POST" && /^\/api\/projects\/[^/]+\/brief\/opened$/.test(path)) {
      const body = JSON.parse(request.postData() || "{}");
      return route.fulfill({ json: { projectId: "p-dev", sectionId: body.sectionId, key: body.key, version: body.version, at: at(0), recorded: true } });
    }
    if (method !== "GET") {
      if (/^\/api\/agents\/\w+\/review$/.test(path)) return route.fulfill({ json: { ok: true } });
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
  /** What a block draws: its bar's outcomes by name, its count, its next step, its source and reply lines, its result. */
  const seen = (n) => block(n).evaluate((el) => {
    const say = (node) => node?.textContent.replace(/\s+/g, " ").trim() ?? null;
    const line = (kind) => say(el.querySelector(`.request-look-line[data-look="${kind}"] .request-look-said`));
    return {
      bar: [...el.querySelectorAll(".request-bar-name")].map(say),
      label: say(el.querySelector(".request-bar-label")),
      next: say(el.querySelector(".request-next")),
      source: [...el.querySelectorAll('.request-look-line[data-look="source"] .request-look-said')].map(say),
      reply: line("reply"),
      result: line("result"),
      joined: [...el.querySelectorAll(".request-block-details .request-block-joined")].map(say),
    };
  });
  try {
    await page.goto(`http://${HOST}/#/home?w=ws-yn249`);
    // Into the project from its row on Home (YN-254 lists projects by name; its glance card, which this check opened
    // before, is gone, and the check failed waiting for it on main as on this branch).
    const open = page.locator('[data-project-row="p-dev"] .project-list-open');
    await open.waitFor({ timeout: 15_000 });
    await press(open);
    await block(80).waitFor({ timeout: 15_000 });
    await page.waitForTimeout(300);
    // Each request unfolded at its details, where a bar would be.
    for (const n of [80, 81, 82]) {
      const title = block(n).locator(".request-block-title");
      if ((await title.getAttribute("aria-expanded")) !== "true") await press(title);
      await block(n).locator(".request-block-details").waitFor({ timeout: 10_000 });
    }
    await page.waitForTimeout(200);
    for (const n of [80, 81, 82]) {
      result.seen[`R-${n}`] = await seen(n);
      await shot(`r${n}`, block(n));
    }
    const drawn = await page.locator(".request-bar-name").evaluateAll((els) => els.map((el) => el.textContent.trim()));
    result.seen.page = { bars: await page.locator(".request-bar").count(), sharedSteps: drawn.filter((name) => name.startsWith("共享步骤")).length };
    await shot("page", page);

    const r80 = result.seen["R-80"], r81 = result.seen["R-81"], r82 = result.seen["R-82"];
    assert.deepEqual(r80.bar, SHARED, "R-80: the whole Plan, in order");
    assert.equal(r80.label, w.label(1, 8));
    assert.ok(r80.next?.endsWith(SHARED[1]), `R-80: its next step: ${r80.next}`);
    assert.deepEqual(r80.source, [], "R-80 shows the progress itself");
    pass("R-80: the shared task's whole Plan, its count and next step", r80);
    assert.deepEqual([r81.bar, r81.label, r81.next], [[], null, null], "R-81: no bar, no count, no next step of the task it joined");
    assert.deepEqual(r81.source, [w.source]);
    assert.equal(r81.reply, REPLY, "R-81: its own reply stays");
    assert.equal(r81.joined.length, 1, "R-81: the task still under its Details");
    pass("R-81: no copy of the shared Plan; says where it is; its own reply", r81);
    assert.deepEqual(r82.bar, OWN, "R-82: its own three outcomes only");
    assert.equal(r82.label, w.label(1, 3));
    assert.deepEqual(r82.source, [], "R-82 has progress of its own: no source line");
    assert.equal(r82.result, ANSWER, "R-82: its own result");
    assert.equal(r82.joined.length, 1, "R-82: the shared task still under its Details");
    pass("R-82: its own three steps and its own result; the shared task under Details", r82);
    assert.deepEqual(result.seen.page, { bars: 2, sharedSteps: 8 }, "the eight steps drawn once on the page");
    assert.equal(r80.result, null, "R-80 shows no result of R-82's task");
    pass("across the page the shared Plan is drawn once, and each result stays with its request", result.seen.page);

    // R-81's one step to R-80: by keyboard (Tab from its title, Enter) or a tap, R-80 comes into view.
    const step = block(81).locator('.request-look-line[data-look="source"] [data-step="source"]');
    assert.equal(await text(step), w.show);
    await page.evaluate(() => window.scrollTo(0, document.scrollingElement.scrollHeight));
    if (run.phone) await step.tap();
    else {
      await block(81).locator(".request-block-title").focus();
      let reached = false;
      for (let i = 0; i < 20 && !reached; i++) {
        await page.keyboard.press("Tab");
        reached = await step.evaluate((el) => el === document.activeElement);
      }
      assert.ok(reached, "Tab reaches the source step from R-81's title");
      await page.keyboard.press("Enter");
    }
    await page.waitForTimeout(800);
    const shown = await block(80).evaluate((el) => {
      const box = el.getBoundingClientRect();
      return { top: Math.round(box.top), bottom: Math.round(box.bottom), height: innerHeight, open: el.hasAttribute("data-open") };
    });
    assert.ok(shown.open && shown.top < shown.height && shown.bottom > 0, `R-80 shown: ${JSON.stringify(shown)}`);
    await shot("after-source-step", page);
    pass(`R-81: ${run.phone ? "a tap" : "Tab and Enter"} on ${w.show} brings R-80 into view, unfolded`, shown);

    const widths = await page.evaluate(() => {
      const edge = document.querySelector(".home-view").getBoundingClientRect().right;
      const over = [...document.querySelectorAll(".request-block, .request-look-line")]
        .filter((el) => el.getBoundingClientRect().right > edge + 1).map((el) => el.className);
      return { page: document.scrollingElement.scrollWidth, window: innerWidth, over };
    });
    assert.ok(widths.page <= widths.window + 1, JSON.stringify(widths));
    assert.deepEqual(widths.over, []);
    pass("nothing wider than the window", widths);
  } catch (error) {
    await shot("failure").catch(() => {});
    throw error;
  } finally {
    await context.close();
  }
}
