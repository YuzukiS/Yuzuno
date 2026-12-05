// YN-248 ② in Chromium, every API answered here (no Core, no daily configuration), through the production build:
// how a Task card's step names read on its request's bar, the measure behind brief_guide's advice (name each step by
// its action and object in about 10-20 Chinese characters; advice long_step_name above 40 wide).
// Five requests, each the team's, unfolded:
//   R-80: five short steps named as the guide says (7-9 Chinese characters);
//   R-81: five steps whose names carry their evidence (30-40 characters);
//   R-82: a card bound to its Task whose Plan no summary slot names (advice plan_not_progress): no bar;
//   R-83: a card at the Task's key with summary.progress but not bound to it (no task): no bar;
//   R-84: five steps across the guide's range, exactly 10, 12, 15, 18 and 20 Chinese characters (Lead 13370),
//         each read whole by keyboard or tap, cut or not.
// For each step it records the name, its width as the advice counts it, the cell's width, how much of the name shows
// and whether it is cut; every name stays on one line under its own cell. A cut name reads whole under the bar by
// keyboard (Tab to it, Enter) at 1180 px and by a tap on a 390 px phone, and whole in each cell's accessible name.
// Nothing is wider than the window and nothing is sent. In English and Chinese, at 1180 and 390.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node --experimental-strip-types tools/request-step-names-check.mjs
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { idleJobsBudget, noCiRuns, noJobs, noLiveJobs, noReviews, unmanagedUpdates } from "./browser-fixtures.mjs";
import { BRIEF_LIMITS } from "../src/intelligent-ui/brief-contract.ts";
import { stepWidth } from "../src/intelligent-ui/brief-advice.ts";

assert.ok(process.env.YUZUNO_UI_DIST, "Use an isolated build");
const dist = resolve(process.env.YUZUNO_UI_DIST);
assert.notEqual(dist, resolve("dist"));
assert.ok(process.env.YUZUNO_BROWSER_OUTPUT, "Give an output directory");
const output = resolve(process.env.YUZUNO_BROWSER_OUTPUT);
await mkdir(output, { recursive: true });
const report = { task: "YN-248 ②", adviceAbove: BRIEF_LIMITS.advice.stepWidth, runs: [], posts: [], unexpected: [], errors: [] };
const HOST = "localhost:47396";
const now = Date.now();
const at = (minutes) => new Date(now - minutes * 60_000).toISOString();

const base = {
  harness: "claude", model: "opus", color: "sage", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0,
  lastSeq: 40, reviewedSeq: 40, goal: "", connectionState: "connected", status: "idle", cwd: "/w/atlas", projectId: "p-dev",
};
const agents = [
  { ...base, id: "l", name: "Dev Lead", kind: "lead" },
  { ...base, id: "x", name: "YN-310 · 按批准的设计实现", kind: "executor", status: "working",
    executor: { state: "running", task: { id: "YN-310", title: "报告改版", shortName: "报告改版" } } },
];
const projects = [{ id: "p-dev", name: "Atlas dev", defaultDirs: {}, createdAt: "", updatedAt: "" }];
const lead = { agentId: "l", name: "Dev Lead", state: "active" };
const executor = { agentId: "x", name: "YN-310 · 按批准的设计实现", kind: "executor", state: "running" };
const node = (type, props, children) => (children ? { type, props, children } : { type, props });

// Synthetic step names. GUIDED as brief_guide asks: an action and its object, 7-9 Chinese characters.
const GUIDED = ["定位过时提示的来源", "改版时保留表格", "写明步骤名的长度", "测量窄屏下的截断", "登记验证与发布状态"];
// LONG: what a step's evidence would say, put in its name.
const LONG = [
  "在 brief_update 的说明和 brief_guide 里写明任务卡计划的每一步名称",
  "按 1180 和 390 像素两种宽度逐步测量请求进度条上每个步骤名的截断",
  "用键盘 Tab 和 Enter 以及手机轻点读出被截断步骤名的完整文字并截图",
  "为没有用 summary.progress 命名计划的任务卡加上 plan_not_progress 建议",
  "在 PR 里登记测试 Job、CI 运行、评审结论以及已验证和待发布的状态",
];
const FEW = ["复现问题", "修复并测试"];
// RANGE: the guide's 10-20 Chinese characters, at 10, 12, 15, 18 and 20.
const RANGE = [
  "核对进度条上的步骤名",
  "补齐窄屏进度条的读全测试",
  "在指南写明每个步骤名的建议字数",
  "为未命名进度计划的任务卡给出命名建议",
  "按宽屏和手机两种宽度测量每个步骤名的截断",
];
assert.deepEqual(RANGE.map((name) => [...name].length), [10, 12, 15, 18, 20]);

let id = 800;
/**
 * A status card at `key` for `task`: its Plan of `names` (the first done, the second in progress), named in
 * summary.progress unless `progress` is false, and bound to its task unless `bound` is false.
 */
const card = (key, task, names, minutes, { progress = true, bound = true } = {}) => ({
  id: id++, key, kind: "status", title: `${task} · 实施中`, version: 2, owner: lead, author: { agentId: "x", name: executor.name },
  updatedAt: at(minutes), updatedTurnId: "t1", status: { asOf: at(minutes), validFor: 86_400, stale: false },
  body: { root: "body", elements: {
    body: node("BriefBody", { summary: { lead: "lead", ...(progress ? { progress: "plan" } : {}), size: "wide" } }, ["lead", "plan"]),
    lead: node("Markdown", { text: "In progress." }),
    plan: node("Plan", { title: "Steps", steps: names.map((text, i) => ({ id: `s${i + 1}`, text, state: i === 0 ? "done" : i === 1 ? "doing" : "todo" })) }),
  } },
  attachments: [], refs: {}, seen: null, history: false,
  ...(bound ? { card: { task: { id: task, title: task, shortName: null, status: "doing", archived: false }, responsible: executor } } : {}),
});
// n: the request's number, its steps, whether its bar shows, and how its card is written.
const cases = [
  { n: 80, names: GUIDED, bar: true },
  { n: 81, names: LONG, bar: true },
  { n: 82, names: FEW, bar: false, options: { progress: false } },
  { n: 83, names: FEW, bar: false, options: { bound: false } },
  { n: 84, names: RANGE, bar: true },
];
const sections = cases.map((c, i) => card(`yn-${310 + i}`, `YN-${310 + i}`, c.names, 2 + i, c.options));
const requests = cases.map((c, i) => ({
  id: `req-${c.n}`, n: c.n, text: `R-${c.n} 的原话`, textBlocks: null, images: [], files: [], title: `R-${c.n} 的请求`,
  createdAt: at(60 + i), frontAgentId: "l", messageId: `m${c.n}`, delivery: "accepted", replies: [],
  notes: [{ note: "好，交给执行者。", by: { agentId: "l", name: "Dev Lead" }, at: at(59 + i) }], routes: [],
  // An unbound card is not the task's: Core names no section for it.
  cards: [{ sectionId: c.options?.bound === false ? null : sections[i].id, key: sections[i].key, title: sections[i].title,
    live: c.options?.bound !== false, responsible: executor,
    task: { id: `YN-${310 + i}`, status: "doing", archived: false, progress: null, blocker: null }, result: null, deliverables: null, prs: { items: [] } }],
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
const planned = { en: "planned", "zh-Hans": "计划" };
const states = { en: ["done", "in progress", "planned"], "zh-Hans": ["完成", "在做", "计划"] };

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });
const runs = [
  { name: "1180", viewport: { width: 1180, height: 1400 }, phone: false, language: "en" },
  { name: "phone-390", viewport: { width: 390, height: 844 }, phone: true, language: "en" },
  { name: "zh-1180", viewport: { width: 1180, height: 1400 }, phone: false, language: "zh-Hans" },
  { name: "zh-phone-390", viewport: { width: 390, height: 844 }, phone: true, language: "zh-Hans" },
];
try {
  for (const run of runs) await check(run);
} finally {
  await browser.close();
  await writeFile(join(output, "request-step-names-check.json"), `${JSON.stringify(report, null, 2)}\n`);
}
assert.deepEqual(report.unexpected, [], "nothing was asked of another host");
assert.deepEqual(report.errors, [], "no page errors");
assert.deepEqual(report.posts, [], "nothing but reads");
console.log(`request-step-names-check: ${report.runs.length} runs, ${report.runs.reduce((n, run) => n + run.checks.length, 0)} checks`);
for (const run of report.runs)
  for (const c of run.checks.filter((one) => one.steps))
    console.log(`  [${run.run}] R-${c.n}: cell ${c.steps[0].cellPx} px; shown ${c.steps.map((s) => `${s.shownChars}/${s.chars}${s.cut ? " cut" : ""}`).join(", ")}`);

async function check(run) {
  const result = { run: run.name, viewport: run.viewport, checks: [], shots: [] };
  report.runs.push(result);
  const pass = (name, extra = {}) => {
    result.checks.push({ name, ...extra });
    console.log(`PASS [${run.name}] ${name}`);
  };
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
    if (path === "/api/workspace") return route.fulfill({ json: { workspace: { id: "ws-yn248" }, agents, projects, runtime: { connected: true }, defaultCwd: "/w" } });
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
  /** Each step's name as its cell sets it: the cell's width, the name's lines, and how much of it shows. */
  const stepsOf = (locator) => locator.locator(".request-bar-cell").evaluateAll((els) => els.map((el) => {
    const name = el.querySelector(".request-bar-name"), seg = el.querySelector(".request-bar-seg");
    const lineHeight = parseFloat(getComputedStyle(name).lineHeight) || parseFloat(getComputedStyle(name).fontSize) * 1.4;
    return {
      name: name.textContent, label: seg.getAttribute("aria-label"),
      cellPx: Math.round(el.getBoundingClientRect().width), clientPx: name.clientWidth, scrollPx: name.scrollWidth,
      lines: Math.round(name.getBoundingClientRect().height / lineHeight), cut: name.scrollWidth > name.clientWidth + 0.5,
    };
  }));
  try {
    await page.goto(`http://${HOST}/#/home?w=ws-yn248`);
    const open = page.locator('[data-glance-project="p-dev"] .project-glance-open');
    await open.waitFor({ timeout: 15_000 });
    await press(open);
    await block(80).waitFor({ timeout: 15_000 });
    await page.waitForTimeout(300);
    // Each request unfolded at its details, where a bar would be.
    for (const { n } of cases) {
      const title = block(n).locator(".request-block-title");
      if ((await title.getAttribute("aria-expanded")) !== "true") await press(title);
      await page.waitForFunction((n) => document.querySelector(`[data-request-block="${n}"] .request-block-title`)?.getAttribute("aria-expanded") === "true", n);
    }
    await page.waitForTimeout(300);

    for (const c of cases.filter((one) => one.bar)) {
      const b = block(c.n);
      await b.locator(".request-bar").waitFor({ timeout: 10_000 });
      const measured = await stepsOf(b);
      assert.deepEqual(measured.map((s) => s.name), c.names, `R-${c.n}: each cell keeps its step's whole name, in order`);
      for (const s of measured) {
        assert.equal(s.lines, 1, `R-${c.n}: "${s.name}" on one line: ${JSON.stringify(s)}`);
        assert.ok(s.label.includes(s.name), `R-${c.n}: the cell's accessible name holds the whole name: ${s.label}`);
      }
      const steps = measured.map((s) => {
        const chars = [...s.name].length, shown = s.cut ? Math.min(chars, Math.floor((chars * s.clientPx) / s.scrollPx)) : chars;
        return { name: s.name, chars, width: stepWidth(s.name), cellPx: s.cellPx, clientPx: s.clientPx, scrollPx: s.scrollPx, cut: s.cut, shownChars: shown,
          shownPct: Math.round((100 * Math.min(s.clientPx, s.scrollPx)) / s.scrollPx) };
      });
      await shot(`r${c.n}`, b);
      pass(`R-${c.n}: ${c.names.length} names on one line each, ${steps.filter((s) => s.cut).length} cut`, { n: c.n, steps });
    }
    const stepsAt = (n) => result.checks.find((one) => one.n === n).steps;
    const [guided, long, range] = [stepsAt(80), stepsAt(81), stepsAt(84)];
    // Each long name is past the advice's width and over the guided names' widest.
    assert.ok(long.every((s) => s.width > BRIEF_LIMITS.advice.stepWidth), JSON.stringify(long.map((s) => s.width)));
    assert.ok(guided.every((s) => s.width <= BRIEF_LIMITS.advice.stepWidth), JSON.stringify(guided.map((s) => s.width)));
    // The guide's range is within the advice's width: 20 Chinese characters are 40 wide, no advice.
    assert.deepEqual(range.map((s) => s.width), [20, 24, 30, 36, 40]);
    // A long name is cut on every screen measured; a guided one shows more of itself than a long one.
    assert.ok(long.every((s) => s.cut), "every long name is cut");
    const share = (steps) => steps.reduce((sum, s) => sum + s.shownChars / s.chars, 0) / steps.length;
    assert.ok(share(guided) > share(long), `guided ${share(guided)} against long ${share(long)}`);
    pass(`guided names show ${Math.round(100 * share(guided))}% of their characters on average, the 10-20 range ${Math.round(100 * share(range))}%, long ones ${Math.round(100 * share(long))}%`);

    // A step's name, whole: by keyboard (Tab from its title to step `index`, Enter) or by a tap, under the bar; again, gone.
    const reveal = async (b, index) => {
      const seg = b.locator(".request-bar-seg").nth(index);
      if (run.phone) await seg.tap();
      else {
        await b.locator(".request-block-title").focus();
        let reached = -1;
        for (let i = 0; i < 20 && reached !== index; i++) {
          await page.keyboard.press("Tab");
          reached = await b.locator(".request-bar-seg").evaluateAll((els) => els.indexOf(document.activeElement));
        }
        assert.equal(reached, index, `Tab reaches step ${index + 1}`);
        await page.keyboard.press("Enter");
      }
      const shown = await text(b.locator(".request-bar-detail"));
      return { shown, hide: async () => {
        if (run.phone) await seg.tap();
        else await page.keyboard.press("Enter");
        assert.equal(await text(b.locator(".request-bar-detail")), "");
      } };
    };
    const b81 = block(81);
    const third = await reveal(b81, 2);
    assert.equal(third.shown, `${LONG[2]} — ${planned[run.language]}`);
    await shot("r81-third-whole", b81);
    await third.hide();
    pass(`R-81: ${run.phone ? "a tap" : "Tab and Enter"} shows the third step's cut name whole, and again hides it`);

    // The guide's range: each of the five names, cut or not, read whole the same way.
    const b84 = block(84);
    const read = [];
    for (const [index, name] of RANGE.entries()) {
      const one = await reveal(b84, index);
      assert.equal(one.shown, `${name} — ${states[run.language][Math.min(index, 2)]}`, `R-84 step ${index + 1}`);
      if (index === RANGE.length - 1) await shot("r84-last-whole", b84);
      await one.hide();
      read.push([...name].length);
    }
    const cut = range.filter((s) => s.cut).map((s) => s.chars);
    pass(`R-84: names of ${read.join(", ")} characters each read whole by ${run.phone ? "a tap" : "Tab and Enter"}; cut: ${cut.length ? cut.join(", ") : "none"}`,
      { n: 84, read, cut });

    // No bar: a bound card whose Plan no summary slot names, and a card at the key that is not bound to the task.
    for (const c of cases.filter((one) => !one.bar)) {
      const b = block(c.n);
      assert.equal(await b.locator(".request-bar").count(), 0, `R-${c.n}: no bar`);
      const words = await text(b);
      for (const name of c.names) assert.ok(!words.includes(name), `R-${c.n}: "${name}" is nowhere in the request: ${words}`);
      await shot(`r${c.n}`, b);
      pass(`R-${c.n}: ${c.options.progress === false ? "a bound card's Plan not named in summary.progress" : "an unbound card's Plan"} gives the request no bar`);
    }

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
