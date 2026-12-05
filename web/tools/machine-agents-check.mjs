// R-69: a machine's Agents in Settings › Machines, in isolated Chromium, with
// a long-lived Core host's history: 3 current Agents and 361 closed ones.
// Every request is answered by synthetic fixtures; no Core, no real storage.
// What the jsdom tests cannot see: that the current Agents, the Closed group,
// "Show more", a search and its no-match note lay out at 1440 and 390 px in
// English and Chinese without sideways overflow, and that only the shown
// batch is in the page. Screenshots and a report go to YUZUNO_BROWSER_OUTPUT.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/machine-agents-check.mjs
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { chromium } from "playwright-core";
import { idleJobsBudget, noCiRuns, noJobs, noLiveJobs, noReviews, unmanagedUpdates } from "./browser-fixtures.mjs";

assert.ok(process.env.YUZUNO_UI_DIST && process.env.YUZUNO_BROWSER_OUTPUT, "Explicit isolated assets/output required");
const dist = resolve(process.env.YUZUNO_UI_DIST), output = resolve(process.env.YUZUNO_BROWSER_OUTPUT);
assert.ok(!dist.endsWith("/web/dist"), "Use a separate build");
await mkdir(output, { recursive: true });
const origin = "http://machine-agents.test";
const report = { task: "YN-253 (R-69)", checks: [], writes: [], errors: [] };
const check = (name, extra = {}) => {
  report.checks.push({ name, ...extra });
  console.log(`PASS ${name}`);
};

const base = { harness: "codex", model: "fixture-model", color: "sage", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0,
  lastSeq: 1, reviewedSeq: 1, goal: "", connectionState: "connected", cwd: "/fixture/work" };
const agent = (id, name, extra) => ({ ...base, id, name, status: "idle", ...extra });
const closed = Array.from({ length: 361 }, (_, i) => agent(`h${i + 1}`, `YN-${i + 1} · Fix (PR)`, {
  status: "offline", projectId: (i + 1) % 10 === 0 ? "tennis" : "app",
  closedAt: new Date(Date.UTC(2026, 9, 1) + i * 3600e3).toISOString(),
}));
const current = [agent("lead", "Dev Lead", { projectId: "app" }), agent("lead2", "Dev Lead 2", { projectId: "app", status: "working" }),
  agent("elastic", "elasticLM")];
const machines = [
  { id: "local", name: "Core host", kind: "local", defaultCwd: "/fixture/work", lastCheck: null },
  { id: "lab", name: "Lab box", kind: "ssh", target: "lab", codex: "codex", defaultCwd: "/srv/lab", lastCheck: null },
];
const agents = [...closed.slice(0, 200), ...current, ...closed.slice(200),
  agent("kaze", "Kaze", { cwd: "/srv/lab/x", remote: { machine: machines[1] }, connectionState: "disconnected" })];
const projects = [{ id: "app", name: "Yuzuno", defaultDirs: {}, createdAt: "", updatedAt: "" },
  { id: "tennis", name: "Tennis track", defaultDirs: {}, createdAt: "", updatedAt: "" }];
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png" };
const words = {
  en: { list: "3 Agents · 361 closed", current: "Current", closed: "Closed", more: "Show 8 more (353 not shown)",
    more2: "Show 8 more (345 not shown)", search: "Search by name or project", none: "No closed agents match “zzz”." },
  "zh-Hans": { list: "3 个 Agent · 361 个已关闭", current: "当前", closed: "已关闭", more: "再显示 8 个（还有 353 个未显示）",
    more2: "再显示 8 个（还有 345 个未显示）", search: "按名称或项目搜索", none: "没有与「zzz」匹配的已关闭 Agent。" },
};

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/bin/chromium" });
async function open({ language, width }) {
  const phone = width < 600;
  const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, hasTouch: phone, isMobile: phone,
    deviceScaleFactor: 1, locale: language === "zh-Hans" ? "zh-CN" : "en-US", reducedMotion: "reduce" });
  await context.addInitScript(([language]) => {
    window.EventSource = class { close() {} };
    localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
    localStorage.setItem("yuzuno.appearance", JSON.stringify({ theme: "dark", fontSize: 16, palette: "garden" }));
    localStorage.setItem("yuzuno.selected", JSON.stringify("lead"));
  }, [language]);
  await context.route("**/*", async (route) => {
    const request = route.request(), url = new URL(request.url());
    assert.equal(url.origin, origin, "No real or third-party services");
    if (!url.pathname.startsWith("/api/")) {
      const path = resolve(dist, "." + (url.pathname === "/" ? "/index.html" : url.pathname));
      assert.ok(path.startsWith(dist + "/"));
      try { return await route.fulfill({ body: await readFile(path), contentType: mime[extname(path)] || "application/octet-stream" }); }
      catch { return route.fulfill({ status: 404, body: "" }); }
    }
    // Only display changes here: anything but a read is recorded, and must not happen.
    if (request.method() !== "GET" && !url.pathname.includes("/reading") && !url.pathname.includes("/collaboration/"))
      report.writes.push(`${request.method()} ${url.pathname}`);
    const respond = (value) => route.fulfill({ contentType: "application/json", body: JSON.stringify(value) });
    switch (url.pathname) {
      case "/api/health": return respond({ product: "yuzuno", application: "yuzuno-next", workspaceId: "machine-agents", releaseId: "fixture" });
      case "/api/workspace": return respond({ agents, projects, projectUsage: {}, runtime: { connected: true }, defaultCwd: "/fixture/work", workspace: { id: "machine-agents" } });
      case "/api/agents/lead": return respond({ agent: current[0], turns: [], pending: [], artifacts: [], messages: [] });
      case "/api/updates": case "/api/updates/check": return respond(unmanagedUpdates);
      case "/api/models": return respond({ models: [] });
      case "/api/machines": return respond({ machines });
      case "/api/jobs": return respond(noJobs);
      case "/api/jobs/budget": return respond(idleJobsBudget);
      case "/api/jobs/live": return respond(noLiveJobs);
      case "/api/ci": case "/api/ci/live": return respond(noCiRuns);
      case "/api/reviews": return respond(noReviews);
      case "/api/catchup": return respond({ items: [], agents: [] });
      case "/api/executor-slots": return respond({ workspace: { version: 0, startLimitSeconds: 300 },
        limits: { min: 1, max: 64, default: 3, startLimitSeconds: { min: 30, max: 3600, default: 300 } }, inUse: { waiting: 0, starting: 0, running: 1 },
        machines: [{ id: "local", name: "this Core host", version: 1, slots: 8, saved: true, default: 3, executors: 1 }], total: 8 });
      default: return respond(url.pathname.includes("/collaboration/") ? { tasks: [], messages: [], agents: [] } : {});
    }
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => report.errors.push(`${language} ${width}: ${error.message}`));
  page.on("console", (message) => { if (message.type() === "error" && /TypeError|ReferenceError|Minified React error/.test(message.text())) report.errors.push(message.text()); });
  await page.goto(origin);
  await page.locator(".workspace-settings").first().waitFor({ timeout: 15_000 });
  return { page, context };
}

const dialog = (page) => page.locator(".modal.settings-modal");
async function noOverflow(page, label) {
  const parts = await dialog(page).evaluate((el) => [el, el.querySelector(".settings-pane"), el.querySelector(".machine-agents")]
    .filter(Boolean).map((part) => ({ name: part.className, scroll: part.scrollWidth, client: part.clientWidth })));
  for (const part of parts) assert.ok(part.scroll <= part.client + 1, `${label}: ${part.name} overflows sideways (${part.scroll} > ${part.client})`);
  // Every tool and tile ends inside the section.
  const outside = await dialog(page).locator(".machine-agents").evaluate((el) => {
    const right = el.getBoundingClientRect().right + 1;
    return [...el.querySelectorAll(".choice-chip, input, .machine-agent, .machine-agents-more")]
      .filter((c) => c.getBoundingClientRect().right > right).map((c) => c.textContent || c.getAttribute("aria-label"));
  });
  assert.deepEqual(outside, [], `${label}: parts past the section's edge`);
}
const tiles = (section) => section.locator(".machine-agent");

try {
  for (const language of ["en", "zh-Hans"]) {
    for (const width of [1440, 390]) {
      const label = `${width} ${language}`;
      const t = words[language];
      const { page, context } = await open({ language, width });
      await page.locator(".workspace-settings").first().click();
      await dialog(page).locator(".settings-center").waitFor();
      await dialog(page).locator("#settings-tab-machines").click();
      const row = dialog(page).locator('[data-machine-row="local"]');
      await row.waitFor({ timeout: 10_000 });
      assert.match(await row.textContent(), new RegExp(t.list));
      await row.click();
      const section = dialog(page).locator('article[data-machine-id="local"] .machine-agents');
      await section.waitFor({ timeout: 10_000 });
      // Current Agents only, and only they are in the page.
      assert.equal(await tiles(section).count(), 3, `${label}: the current three`);
      assert.equal(await section.locator("li").count(), 3);
      assert.equal(await section.locator(".machine-agents-search").count(), 1, `${label}: a search, the machine has 364`);
      await section.scrollIntoViewIfNeeded();
      await noOverflow(page, `${label} current`);
      await section.screenshot({ path: resolve(output, `${language}-${width}-current.png`) });
      // Closed: newest first, 8 at a time, with a search.
      await section.locator(".choice-chip", { hasText: t.closed }).click();
      await section.locator(".machine-agents-more").waitFor();
      assert.equal(await tiles(section).count(), 8);
      assert.match(await tiles(section).first().textContent(), /YN-361/);
      assert.equal((await section.locator(".machine-agents-more").textContent()).trim(), t.more);
      assert.equal(await section.locator(".machine-agents-search input").getAttribute("aria-label"), t.search);
      await noOverflow(page, `${label} closed`);
      await section.screenshot({ path: resolve(output, `${language}-${width}-closed.png`) });
      await section.locator(".machine-agents-more").click();
      await page.waitForFunction(() => document.querySelectorAll(".machine-agents .machine-agent").length === 16);
      assert.equal((await section.locator(".machine-agents-more").textContent()).trim(), t.more2);
      assert.equal(await section.locator("li").count(), 16, `${label}: 16 rendered of 361`);
      // A search over all 361, by project.
      await section.locator(".machine-agents-search input").fill("tennis");
      await page.waitForFunction(() => document.querySelectorAll(".machine-agents .machine-agent").length === 8);
      assert.match(await tiles(section).first().textContent(), /YN-360.*Tennis track/);
      await noOverflow(page, `${label} search`);
      await section.screenshot({ path: resolve(output, `${language}-${width}-search.png`) });
      await section.locator(".machine-agents-search input").fill("zzz");
      await section.locator(".machine-note").waitFor();
      assert.equal(await section.locator(".machine-note").textContent(), t.none);
      await noOverflow(page, `${label} no match`);
      await section.screenshot({ path: resolve(output, `${language}-${width}-no-match.png`) });
      // Typed in Current, cleared to the last letter, then typed on: the box
      // stays focused and filters (YN-253 review).
      await section.locator(".choice-chip", { hasText: t.current }).click();
      const input = section.locator(".machine-agents-search input");
      await input.fill("zzz");
      await section.locator(".machine-note").waitFor();
      await input.press("End");
      for (let i = 0; i < 3; i++) await input.press("Backspace");
      await page.waitForFunction(() => document.querySelectorAll(".machine-agents .machine-agent").length === 3);
      assert.ok(await page.evaluate(() => document.activeElement?.matches(".machine-agents-search input")), `${label}: focus stays in the search`);
      await page.keyboard.type("lead 2");
      await page.waitForFunction(() => document.querySelectorAll(".machine-agents .machine-agent").length === 1);
      assert.equal(await input.inputValue(), "lead 2");
      assert.match(await tiles(section).first().textContent(), /Dev Lead 2/);
      await input.fill("");
      await page.waitForFunction(() => document.querySelectorAll(".machine-agents .machine-agent").length === 3);
      await section.screenshot({ path: resolve(output, `${language}-${width}-current-cleared.png`) });
      await section.locator(".choice-chip", { hasText: t.closed }).click();
      await section.locator(".machine-agents-more").waitFor();
      assert.equal(await tiles(section).count(), 8, `${label}: at most 8 again`);
      // A closed Agent opens as any other.
      await section.locator(".machine-agents-search input").fill("YN-361");
      await page.waitForFunction(() => document.querySelectorAll(".machine-agents .machine-agent").length === 1);
      await tiles(section).first().click();
      await dialog(page).waitFor({ state: "detached", timeout: 10_000 });
      await context.close();
      check(`${label}: current by default, closed newest first in batches of 8, search and no match lay out; clearing keeps focus; a closed Agent opens`);
    }
  }
  assert.deepEqual(report.writes, [], "display only: nothing written to Core");
  assert.deepEqual(report.errors, [], "no page errors");
  await writeFile(resolve(output, "machine-agents-check.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(`PASS ${report.checks.length} checks; screenshots in ${output}`);
} finally {
  await browser.close();
}
