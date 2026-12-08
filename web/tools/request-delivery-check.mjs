// YN-274 (R-88) in Chromium, every API answered here (no Core, no daily configuration), through the production build:
// a request's bar counts the features its Agents marked done, and Yuzuno's delivery line under it says each PR once,
// from what Core read of its current commit. The three cards of R-88 as the user saw them, each now counted as marked:
// R-84 five features done waiting for review, R-86 three of four on a draft whose checks run, R-87 four of five whose
// every step names #1198 and whose Core checks failed (with an earlier PR installed). Then: a new commit with no check
// results yet and a review of the commit before it, a running check whose last read failed, a request with no PR, two
// tasks sharing one PR (once), an older Core that keeps no checks, and a task with no Plan. In English and Chinese, at
// 1180 px and on a 390 px phone; nothing is wider than the window and nothing is sent.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/request-delivery-check.mjs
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
const report = { request: "R-88", task: "YN-274", runs: [], posts: [], unexpected: [], errors: [] };
const HOST = "localhost:47396";
const now = Date.now();
const at = (minutes) => new Date(now - minutes * 60_000).toISOString();

const base = {
  harness: "claude", model: "opus", color: "sage", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0,
  lastSeq: 40, reviewedSeq: 40, goal: "", connectionState: "connected", status: "idle", cwd: "/w/atlas", projectId: "p-dev",
};
const agents = [
  { ...base, id: "l", name: "Dev Lead", kind: "lead" },
  { ...base, id: "x", name: "YN-300 · 实施", kind: "executor", status: "working",
    executor: { state: "running", task: { id: "YN-300", title: "实施", shortName: "实施" } } },
];
const projects = [{ id: "p-dev", name: "Atlas dev", defaultDirs: {}, createdAt: "", updatedAt: "" }];
const lead = { agentId: "l", name: "Dev Lead", state: "active" };
const executor = { agentId: "x", name: "YN-300 · 实施", kind: "executor", state: "running" };
const node = (type, props, children) => (children ? { type, props, children } : { type, props });
let id = 900;
/** A status card bound to `task`; with `steps`, its summary names their Plan as the task's progress. */
const card = (task, steps, minutes) => ({
  id: id++, key: task.toLowerCase(), kind: "status", title: `${task} · 实施中`, version: 2, owner: lead, author: { agentId: "x", name: executor.name },
  updatedAt: at(minutes), updatedTurnId: "t1", status: { asOf: at(minutes), validFor: 86_400, stale: false },
  body: { root: "body", elements: steps
    ? {
      body: node("BriefBody", { summary: { lead: "lead", progress: "plan", size: "wide" } }, ["lead", "plan"]),
      lead: node("Markdown", { text: "实施中。" }),
      plan: node("Plan", { title: "功能", steps: steps.map(([text, state, prs], i) => ({ id: `s${i + 1}`, text, state, ...(prs ? { prs } : {}) })) }),
    }
    : { body: node("BriefBody", { summary: { lead: "lead", size: "wide" } }, ["lead"]), lead: node("Markdown", { text: "实施中。" }) } },
  attachments: [], refs: {}, seen: null, history: false,
  card: { task: { id: task, title: task, shortName: null, status: "doing", archived: false }, responsible: executor },
});
const head = (c) => c.repeat(40);
/** What Core read of an open PR's current commit (`installed.rs` → `pull_stage::delivery`). */
const facts = (minutes, checks, extra = {}) => ({
  headSha: head("a"), observedAt: at(minutes), stale: false, readFailed: false, lastAttemptAt: null,
  checks: checks && { complete: checks.state !== "pending", observedAt: at(minutes), failed: [], cancelled: [], pending: [], passed: 0, ...checks },
  review: null, earlierReview: false, mergeQueue: null, ...extra,
});
const pr = (number, state, delivery, extra = {}) => ({
  number, title: `PR ${number}`, url: `https://example.test/pull/${number}`, repository: "o/r", state,
  mergedAt: state === "merged" ? at(600) : null, installed: state === "merged" ? true : null, ...(delivery ? { delivery } : {}), ...extra,
});
const FIVE = ["图片附件", "回复来源", "历史分页", "浏览器验证"];

// n, title, cards: [task, steps | null, prs], what the bar says and each delivery line in each language.
const cases = [
  {
    n: 84, title: "R-84 合成报告", cards: [["YN-301", [...FIVE.map((s) => [s, "done"]), ["PR 与审查", "done", [1196]]],
      [pr(1196, "open", facts(3, { state: "success", passed: 6 }))]]],
    bar: { en: "Features done 5/5", zh: "功能已完成 5/5" },
    lines: [["reviewWaiting", "wait", { en: "#1196 Checks passed; waiting for review", zh: "#1196 检查已过，等待审查" }, "3"]],
  },
  {
    n: 86, title: "R-86 卡面尺寸", cards: [["YN-302", [["尺寸规则", "done"], ["窄屏布局", "done"], ["字号", "done"], ["PR 与审查", "doing", [1197]]],
      [pr(1197, "draft", facts(2, { state: "pending", pending: ["Web tests"], passed: 4 }))]]],
    bar: { en: "Features done 3/4", zh: "功能已完成 3/4" },
    lines: [["checksRunning", "run", { en: "#1197 Draft · Checks running", zh: "#1197 草稿 · 自动检查在跑" }, "2"]],
  },
  {
    // Every step names #1198, as the old guide asked: still four of five, as marked.
    n: 87, title: "R-87 请求对话", cards: [["YN-303", [...FIVE.map((s) => [s, "done", [1198]]), ["PR 与审查", "doing", [1198]]],
      [pr(1198, "open", facts(4, { state: "failure", failed: ["Core build and test"], passed: 5 })), pr(1190, "merged")]]],
    bar: { en: "Features done 4/5", zh: "功能已完成 4/5" },
    lines: [
      ["checksFailed", "fix", { en: "#1198 Checks failed: Core build and test; needs a fix", zh: "#1198 自动检查没过：Core build and test 失败，待修复" }, "4"],
      ["installed", "done", { en: "#1190 Installed", zh: "#1190 已装" }, null],
    ],
  },
  {
    // A new head: the old head's green checks and passing review are not this one's.
    n: 90, title: "换提交", cards: [["YN-304", [["接口", "done"], ["界面", "done"], ["PR 与审查", "doing", [1201]]],
      [pr(1201, "open", facts(1, null, { headSha: head("b"), earlierReview: true }))]]],
    bar: { en: "Features done 2/3", zh: "功能已完成 2/3" },
    lines: [["checksUnknown", "wait", { en: "#1201 No check results for this commit yet", zh: "#1201 这个提交的检查结果还没拿到" }, "1"]],
  },
  {
    n: 91, title: "读取失败", cards: [["YN-305", [["修复", "done"], ["PR 与审查", "doing", [1202]]],
      [pr(1202, "open", facts(12, { state: "pending", pending: ["Core build and test"] }, { stale: true, readFailed: true, lastAttemptAt: at(1) }))]]],
    bar: { en: "Features done 1/2", zh: "功能已完成 1/2" },
    lines: [["checksRunning", "run", { en: "#1202 Checks running", zh: "#1202 自动检查在跑" }, "12", true]],
  },
  {
    n: 92, title: "还没有 PR", cards: [["YN-306", [["调查", "done"], ["方案", "doing"], ["实施", "todo"]], []]],
    bar: { en: "Done 1/3", zh: "完成 1/3" }, lines: null,
  },
  {
    // Two tasks share #1205: said once. #1206 waits in the merge queue.
    n: 93, title: "两个任务", cards: [
      ["YN-307", [["Core", "done", [1205]], ["Web", "done", [1205]]], [pr(1205, "open", facts(2, { state: "success", passed: 6 },
        { review: { reviewId: "rv-1", round: 1, status: "completed", conclusion: "changes_requested", findings: { P1: 1, P2: 2, P3: 1 }, finishedAt: at(2) } }))]],
      ["YN-308", [["指南", "done", [1205]], ["迁移", "done", [1206]]], [pr(1205, "open", facts(2, { state: "success", passed: 6 },
        { review: { reviewId: "rv-1", round: 1, status: "completed", conclusion: "changes_requested", findings: { P1: 1, P2: 2, P3: 1 }, finishedAt: at(2) } })),
        pr(1206, "open", facts(1, { state: "success", passed: 6 }, { review: { reviewId: "rv-2", round: 1, status: "completed", conclusion: "passed", findings: {}, finishedAt: at(5) },
          mergeQueue: { state: "queued", reason: null, blocker: null } }))]],
    ],
    bar: { en: "Features done 4/4", zh: "功能已完成 4/4" },
    lines: [
      ["reviewChanges", "fix", { en: "#1205 Review asked for changes; needs a fix (P1×1, P2×2)", zh: "#1205 审查要求修改，待修复（P1×1、P2×2）" }, "2"],
      ["queued", "run", { en: "#1206 In the merge queue", zh: "#1206 在合并队列中" }, "1"],
    ],
  },
  {
    // An older Core keeps no checks or review: the PR is open, and says so.
    n: 94, title: "旧版 Core", cards: [["YN-309", [["功能", "done"], ["PR 与审查", "doing", [1207]]], [pr(1207, "open", null)]]],
    bar: { en: "Features done 1/2", zh: "功能已完成 1/2" },
    lines: [["open", "wait", { en: "#1207 Not merged · this Core does not report checks or review", zh: "#1207 未合入 · 这个 Core 版本不提供检查和审查" }, null]],
  },
  {
    // No Plan: Core's own track of the task's two PRs, and the delivery line under it.
    n: 95, title: "没有计划", cards: [["YN-310", null, [pr(1208, "open", facts(3, { state: "success", passed: 6 },
      { review: { reviewId: "rv-3", round: 1, status: "running", findings: {} } })), pr(1209, "merged")]]],
    bar: null,
    lines: [
      ["reviewRunning", "run", { en: "#1208 Checks passed; review in progress", zh: "#1208 检查已过，审查进行中" }, "3"],
      ["installed", "done", { en: "#1209 Installed", zh: "#1209 已装" }, null],
    ],
  },
];
const sections = [];
const requests = cases.map((c, i) => {
  const cards = c.cards.map(([task, steps, prs]) => {
    const section = card(task, steps, 2 + i);
    sections.push(section);
    return { sectionId: section.id, key: section.key, title: section.title, live: true, responsible: executor,
      task: { id: task, status: "doing", archived: false, progress: null, blocker: null }, result: null, deliverables: null, prs: { items: prs } };
  });
  return {
    id: `req-${c.n}`, n: c.n, text: `R-${c.n} 的原话`, textBlocks: null, images: [], files: [], title: c.title,
    createdAt: at(90 - i), frontAgentId: "l", messageId: `m${c.n}`, delivery: "accepted", replies: [],
    notes: [{ note: "好，交给执行者。", by: { agentId: "l", name: "Dev Lead" }, at: at(89 - i) }], routes: [],
    cards, state: "doing", confirmedAt: null, progress: { cards: cards.length, ended: 0 }, lines: [],
  };
});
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
  en: { label: "Delivery", list: "Delivery, as Yuzuno read it", read: (m) => `Yuzuno read it ${m} min ago`, failed: " · the last read failed · may be out of date" },
  zh: { label: "交付", list: "交付，由 Yuzuno 核对", read: (m) => `Yuzuno 核对于 ${m} 分钟前`, failed: " · 上次读取失败 · 可能已过期" },
};

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });
const runs = [
  { name: "en-1180", viewport: { width: 1180, height: 1400 }, phone: false, language: "en" },
  { name: "zh-1180", viewport: { width: 1180, height: 1400 }, phone: false, language: "zh" },
  { name: "en-390", viewport: { width: 390, height: 844 }, phone: true, language: "en" },
  { name: "zh-390", viewport: { width: 390, height: 844 }, phone: true, language: "zh" },
];
try {
  for (const run of runs) await check(run);
} finally {
  await browser.close();
  await writeFile(join(output, "request-delivery-check.json"), `${JSON.stringify(report, null, 2)}\n`);
}
assert.deepEqual(report.unexpected, [], "nothing was asked of another host");
assert.deepEqual(report.errors, [], "no page errors");
assert.deepEqual(report.posts, [], "nothing but reads");
console.log(`request-delivery-check: ${report.runs.length} runs, ${report.runs.reduce((n, run) => n + run.checks.length, 0)} checks`);

async function check(run) {
  const result = { run: run.name, checks: [], shots: [] };
  report.runs.push(result);
  const pass = (name, extra = {}) => {
    result.checks.push({ name, ...extra });
    console.log(`PASS [${run.name}] ${name}`);
  };
  const w = words[run.language];
  const language = run.language === "en" ? "en" : "zh-Hans";
  const context = await browser.newContext({
    viewport: run.viewport, locale: run.language === "en" ? "en-US" : "zh-CN", timezoneId: "UTC",
    ...(run.phone ? { isMobile: true, hasTouch: true } : {}),
  });
  await context.addInitScript((language) => {
    if (window !== window.top) return;
    window.EventSource = class { close() {} };
    localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
  }, language);
  await context.route("**/*", async (route) => {
    const request = route.request(), url = new URL(request.url()), method = request.method(), path = url.pathname;
    if (url.host !== HOST) {
      report.unexpected.push(request.url());
      return route.abort();
    }
    if (path === "/api/workspace") return route.fulfill({ json: { workspace: { id: "ws-r88" }, agents, projects, runtime: { connected: true }, defaultCwd: "/w" } });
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
  const now = (n) => block(n).locator(":scope > .request-block-now");
  try {
    await page.goto(`http://${HOST}/#/home?w=ws-r88&p=p-dev`);
    await block(84).waitFor({ timeout: 20_000 });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(300);

    /** One block's bar and delivery line, as `c` says, folded or not; each line's mark hangs before its first line of words. */
    const verify = async (c, state) => {
      const b = now(c.n);
      if (c.bar) assert.equal(await text(b.locator(".request-bar-label")), c.bar[run.language], `R-${c.n} ${state}: its bar`);
      else assert.equal(await b.locator(".request-bar").count(), 1, `R-${c.n} ${state}: Core's own track with no Plan`);
      if (!c.lines) {
        assert.equal(await b.locator(".request-delivery").count(), 0, `R-${c.n} ${state}: no PR, no delivery line`);
        return `${c.bar[run.language]}, no PR and no delivery line`;
      }
      assert.equal(await text(b.locator(".request-delivery-label")), w.label);
      assert.equal(await b.locator(".request-delivery ul").getAttribute("aria-label"), w.list);
      const rows = b.locator(".request-delivery li");
      assert.equal(await rows.count(), c.lines.length, `R-${c.n} ${state}: one line per PR`);
      for (const [i, [stage, tone, said, minutes, failed]] of c.lines.entries()) {
        const row = rows.nth(i), where = `R-${c.n} ${state} line ${i}`;
        assert.equal(await row.getAttribute("data-stage"), stage, where);
        assert.equal(await row.getAttribute("data-tone"), tone, where);
        assert.equal(await text(row.locator(".request-delivery-text")), said[run.language], where);
        const read = row.locator(".request-delivery-at");
        if (minutes) {
          assert.equal(await text(read), w.read(minutes) + (failed ? w.failed : ""), `${where}: when Yuzuno read it`);
          assert.equal(await read.evaluate((el) => el.hasAttribute("data-stale")), !!failed, `${where}: out of date only when said`);
        } else assert.equal(await read.count(), 0, `${where}: no read time`);
        const hang = await row.evaluate((li) => {
          const box = li.getBoundingClientRect(), mark = li.querySelector(".request-delivery-mark").getBoundingClientRect();
          const first = li.querySelector(".request-delivery-text").getClientRects()[0];
          return { line: first.height, mark: mark.top - box.top, text: first.top - box.top, gap: first.left - mark.right };
        });
        assert.ok(hang.mark >= 0 && hang.mark < hang.line && hang.text < hang.line / 2 && hang.gap >= 4, `${where}: the mark beside the first words ${JSON.stringify(hang)}`);
      }
      // The bar's label and "Delivery" share their column on a wide window; one column on a phone.
      if (c.bar) {
        const lefts = await b.evaluate((el) => {
          const box = (s) => el.querySelector(s).getBoundingClientRect();
          return { bar: Math.round(box(".request-bar-label").left), delivery: Math.round(box(".request-delivery-label").left),
            cells: Math.round(box(".request-bar-cells").left), list: Math.round(box(".request-delivery ul").left) };
        });
        assert.equal(lefts.bar, lefts.delivery, `R-${c.n} ${state}: labels aligned ${JSON.stringify(lefts)}`);
        assert.equal(lefts.cells, lefts.list, `R-${c.n} ${state}: bar and lines start together ${JSON.stringify(lefts)}`);
      }
      return `${c.bar?.[run.language] ?? "track"}; ${c.lines.map(([, , said]) => said[run.language]).join(" | ")}`;
    };
    const fits = async (state) => {
      const widths = await page.evaluate(() => {
        const edge = document.querySelector(".home-view").getBoundingClientRect().right;
        const over = [...document.querySelectorAll(".request-block, .request-bar, .request-delivery, .request-delivery li")]
          .filter((el) => el.getBoundingClientRect().right > edge + 1).map((el) => el.className || el.tagName);
        return { page: document.scrollingElement.scrollWidth, window: innerWidth, over };
      });
      assert.ok(widths.page <= widths.window + 1, JSON.stringify(widths));
      assert.deepEqual(widths.over, []);
      pass(`${state}: nothing wider than the window`, widths);
    };

    // Folded, as the user first sees each request: the bar and the delivery line are its line of now.
    for (const c of cases) {
      const said = await verify(c, "folded");
      await shot(`r${c.n}`, block(c.n));
      pass(`R-${c.n} folded: ${said}`);
    }
    const multi = now(93);
    assert.equal(await multi.locator('.request-delivery a[href$="/1205"]').count(), 1, "R-93: a PR two tasks share is said once");
    pass("R-93: the PR two tasks share is said once");
    await fits("folded");
    await page.screenshot({ path: join(output, `${run.name}-page.png`), fullPage: true });
    result.shots.push(`${run.name}-page.png`);

    // Unfolded: the same lines above Details.
    for (const c of cases) {
      const title = block(c.n).locator(".request-block-title");
      if ((await title.getAttribute("aria-expanded")) !== "true") await press(title);
    }
    await page.waitForTimeout(200);
    for (const c of cases) {
      const said = await verify(c, "unfolded");
      // A phone's unfolded block is taller than the window: its folded shot shows the same lines.
      if (!run.phone) await shot(`r${c.n}-open`, block(c.n));
      pass(`R-${c.n} unfolded: ${said}`);
    }
    await fits("unfolded");
  } catch (error) {
    await shot("failure").catch(() => {});
    throw error;
  } finally {
    await context.close();
  }
}
