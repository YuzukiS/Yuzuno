// In Chromium, a passive request leads with its condition. Its progress is available in Details,
// while an active request keeps its seven-step plan visible at desktop and phone widths.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/request-progress-visible-check.mjs
import { agents, at, BLOCKER, home, projects, projectStatus, requests } from "./request-progress-fixture.mjs";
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
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" };
const words = {
  en: { label14: "Done 3/3 · usable 3", label70: "Done 1/7", details: "Details 4" },
  "zh-Hans": { label14: "完成 3/3 · 可用 3", label70: "完成 1/7", details: "详情 4" },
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
    viewport: run.viewport, colorScheme: run.phone ? "dark" : "light", locale: run.language === "en" ? "en-US" : "zh-CN", timezoneId: "UTC",
    ...(run.phone ? { isMobile: true, hasTouch: true } : {}),
  });
  await context.addInitScript((language) => {
    if (window !== window.top) return;
    window.EventSource = class { close() {} };
    localStorage.setItem("yuzuno.appearance", JSON.stringify({ theme: "system" }));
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
    // Into the project from its row on Home (YN-254 lists projects by name; its glance card, which this check opened
    // before, is gone, and the check failed waiting for it on main as on this branch).
    const open = page.locator('[data-project-row="p-dev"] .project-list-open');
    await open.waitFor({ timeout: 15_000 });
    await press(open);
    await block(14).waitFor({ timeout: 15_000 });
    await page.waitForTimeout(300);

    assert.equal(await page.locator("html").getAttribute("data-theme"), run.phone ? "dark" : "light");

    // Folded: the condition is immediately visible.
    const r14 = block(14);
    assert.equal(await r14.locator(".request-block-title").getAttribute("aria-expanded"), "false", "R-14 folded");
    let l = await layout(14);
    assert.equal(l.body, null);
    assert.equal(l.bars, 0);
    assert.ok(l.look.seen && l.look.bottom <= l.foot.top);
    assert.equal(await text(r14.locator("[data-wait-summary] .request-next-text")), BLOCKER);
    assert.equal(await text(r14.locator('.request-block-more[data-view="cards"]')), w.details);
    await shot("r14-folded", r14);
    pass("R-14 folded: the wait is visible without its progress history", l);

    assert.equal(await r14.locator("[data-wait-summary] button, [data-wait-summary] a").count(), 0);
    const age = page.locator(".project-head-lead .home-data-age");
    const expectedAge = run.language === "en" ? "Data as of 2 months ago" : "数据截至 2 个月前";
    assert.equal(await text(age), expectedAge);
    assert.equal(await age.locator("time").getAttribute("datetime"), projectStatus.status.asOf);
    const staleColor = await age.evaluate((el) => getComputedStyle(el).color);
    await press(page.locator(".project-head-lead [data-step=lead]"));
    const heading = page.locator(".report-head h1");
    await heading.waitFor();
    assert.equal(await text(heading), projectStatus.title);
    assert.equal(await text(page.locator(".report-meta .home-data-age.home-stale")), expectedAge);
    await press(page.locator(".report-back"));
    await page.locator(".home-report").waitFor({ state: "detached" });
    pass("Waiting requests omit the project shortcut; the project status and its page show the same relative age");

    // R-70 folded: a Plan of seven, five a row.
    l = await layout(70);
    between(l, "R-70 folded");
    assert.deepEqual(l.rows, [5, 2]);
    assert.equal(await text(block(70).locator(".request-bar-label")), w.label70);
    await shot("r70-folded", block(70));
    pass("R-70 folded: its Plan's bar, five a row (5 + 2)", l);

    // Details holds the full progress and its PRs.
    await press(r14.locator('.request-block-more[data-view="cards"]'));
    await r14.locator(".request-block-body").waitFor();
    l = await layout(14);
    const currentAge = r14.locator(".request-block-body .home-data-age").first();
    assert.equal(await text(currentAge), run.language === "en" ? "as of 45 min ago" : "截至 45 分钟前");
    assert.notEqual(await currentAge.evaluate((el) => getComputedStyle(el).color), staleColor);
    assert.equal(l.inBody, 1);
    assert.equal(l.bars, 1);
    assert.equal(l.nexts, 1);
    assert.equal(await text(r14.locator(".request-bar-label")), w.label14);
    assert.deepEqual(await r14.locator(".request-bar-name").evaluateAll((els) => els.map((el) => el.textContent.trim())),
      requests[1].cards[0].prs.items.map((pr) => `#${pr.number} ${pr.title}`));
    assert.ok(l.foot.bottom <= l.body.top, "Details under its ways in");
    assert.equal(await text(r14.locator('.request-block-more[data-view="cards"]')), w.details);
    assert.equal(await r14.locator('.request-block-details .request-evidence section[data-evidence="installed"] li').count(), 3, "its PRs stay under Details");
    await shot("r14-details", r14);
    pass("R-14 at Details: still the one bar, its PRs under Details, the count as before", l);

    // Conversation keeps the condition visible and the progress tucked away.
    await press(r14.locator('.request-block-more[data-view="thread"]'));
    await r14.locator('.request-block-body[data-view="thread"]').waitFor();
    l = await layout(14);
    assert.equal(l.bars, 0);
    assert.equal(await text(r14.locator("[data-wait-summary] .request-next-text")), BLOCKER);
    await shot("r14-conversation", r14);
    pass("R-14 at its conversation: just the condition above the thread", l);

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
