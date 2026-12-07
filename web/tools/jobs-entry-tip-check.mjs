// R-68 #10: the toolbar's Jobs entry, in Chromium, with every API answered
// here (no Core; nothing is submitted, paused or cancelled). Its one tip lists
// this host's unfinished Jobs one by one, each with its state in the Jobs
// list's words and marks, as many as that list shows before folding and then
// how many more; it opens on a resting mouse and on keyboard focus, stays on
// screen, and the entry still opens the panel by click, Enter and touch.
// Desktop (light, English and dark, Chinese) and a phone (touch: no tip).
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/jobs-entry-tip-check.mjs
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { unmanagedUpdates } from "./browser-fixtures.mjs";

assert.ok(process.env.YUZUNO_UI_DIST, "Use an isolated build");
const dist = resolve(process.env.YUZUNO_UI_DIST);
assert.notEqual(dist, resolve("dist"));
assert.ok(process.env.YUZUNO_BROWSER_OUTPUT, "Give an output directory");
const output = resolve(process.env.YUZUNO_BROWSER_OUTPUT);
await mkdir(output, { recursive: true });
const report = { request: "R-68 #10", runs: [], posts: [], unexpected: [], errors: [] };
const HOST = "yuzuno-jobs-entry-tip.test";
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" };

const agent = { id: "a", name: "Mori", status: "idle", harness: "codex", threadId: "native-a", cwd: "/fixture", model: "gpt-6", projectId: null, color: "sage",
  createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0, lastSeq: 1, reviewedSeq: 1, goal: "", connectionState: "connected" };
const home = { generatedAt: new Date().toISOString(), order: [], needsYou: [], projects: [] };
const now = new Date().toISOString();
const resources = { cpuMillis: 1000, memoryMiB: 512, swapMiB: 0 };
// Synthetic Jobs: two holding a slot (one paused), nine queued, two stages
// waiting for an earlier one, and three the tip leaves out: one on an SSH
// machine, a stalled stage and a finished one.
let cursor = 100;
const job = (id, name, status, extra = {}) => ({
  id, requestId: id, name, taskRef: "T-47", agentId: "a", agent: { name: "Mori" }, machine: { name: "Local WSL" }, status,
  reserved: status === "running", reason: null, resources, reservation: resources, cursor: cursor--, createdAt: now,
  startedAt: status === "running" ? now : null, finishedAt: status === "succeeded" ? now : null, ...extra,
});
const LONG = "Synthetic end-to-end browser regression across desktop, phone and both languages with screenshots";
const live = [
  job("run-long", LONG, "running"),
  job("run-paused", "Synthetic GPU training", "running", { pause: { intent: "pause", state: "paused" } }),
  job("wait-1", "Synthetic report · analyse", "waiting", { run: { id: "r1", stage: "analyse", attempt: 1 } }),
  ...Array.from({ length: 9 }, (_, i) => job(`queued-${i + 1}`, `Synthetic queued ${i + 1}`, "queued")),
  job("wait-2", "Synthetic report · publish", "waiting", { run: { id: "r1", stage: "publish", attempt: 1 } }),
];
const left = [
  job("ssh", "Synthetic remote eval", "running", { executor: { kind: "ssh", machineId: "m1", machineName: "lab" } }),
  job("stalled", "Synthetic blocked stage", "waiting", { stalled: "upstream" }),
  job("done", "Synthetic finished build", "succeeded"),
];
const budget = {
  budget: { cpuMillis: 4000, memoryMiB: 4096, swapMiB: 0 }, reserved: resources, activeCount: 2, queuedCount: 9, waitingCount: 2, maxActive: 2,
  collectorOverhead: { cpuMillis: 100, memoryMiB: 64, swapMiB: 0 },
  budgetBounds: { minimum: { cpuMillis: 200, memoryMiB: 128, swapMiB: 0 }, maximum: { cpuMillis: 64000, memoryMiB: 65536, swapMiB: 65536 } },
  machine: { name: "Local WSL", memoryAvailableMiB: 2000, logicalCpus: 8, memoryTotalMiB: 16384, swapTotalMiB: 4096, hostHeadroomMiB: 2048 },
};
const words = {
  en: { title: "Jobs", counts: "2 active · 9 queued · 2 waiting for an earlier stage of their run", more: "3 more", sources: "Local jobs, GitHub Actions and PR reviews",
    states: ["Running", "Paused", ...Array(8).fill("Queued")], list: "Unfinished jobs on this machine" },
  "zh-Hans": { title: "Job", counts: "2 个活跃 · 9 个排队 · 2 个等待所在运行的上游阶段", more: "另有 3 个", sources: "本地 Job、GitHub Actions 与 PR 审查",
    states: ["运行中", "已暂停", ...Array(8).fill("排队中")], list: "此机器上未完成的 Job" },
};
const names = [LONG, "Synthetic GPU training", ...Array.from({ length: 8 }, (_, i) => `Synthetic queued ${i + 1}`)];

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });
const runs = [
  { name: "1280", viewport: { width: 1280, height: 900 }, phone: false, language: "en", scheme: "light" },
  { name: "zh-1280-dark", viewport: { width: 1280, height: 900 }, phone: false, language: "zh-Hans", scheme: "dark" },
  { name: "phone-390", viewport: { width: 390, height: 844 }, phone: true, language: "en", scheme: "dark" },
];
try {
  for (const run of runs) await check(run);
} finally {
  await browser.close();
  await writeFile(join(output, "jobs-entry-tip-check.json"), `${JSON.stringify(report, null, 2)}\n`);
}
assert.deepEqual(report.unexpected, [], "nothing was asked of another host");
assert.deepEqual(report.errors, [], "no page errors");
assert.deepEqual(report.posts, [], "nothing but reads");
console.log(`jobs-entry-tip-check: ${report.runs.length} runs, ${report.runs.reduce((n, run) => n + run.checks.length, 0)} checks`);

async function check(run) {
  const result = { run: run.name, checks: [], shots: [] };
  report.runs.push(result);
  const pass = (name, extra = {}) => {
    result.checks.push({ name, ...extra });
    console.log(`PASS [${run.name}] ${name}`);
  };
  const w = words[run.language];
  const context = await browser.newContext({
    viewport: run.viewport, colorScheme: run.scheme, locale: run.language === "en" ? "en-US" : "zh-CN", timezoneId: "UTC", reducedMotion: "reduce",
    ...(run.phone ? { isMobile: true, hasTouch: true } : {}),
  });
  await context.addInitScript((language) => {
    window.EventSource = class { close() {} };
    localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
  }, run.language);
  await context.route("**/*", async (route) => {
    const request = route.request(), url = new URL(request.url()), method = request.method(), path = url.pathname;
    if (url.hostname !== HOST) {
      report.unexpected.push(request.url());
      return route.abort();
    }
    if (path === "/api/agents/a/reading") return route.fulfill({ json: method === "GET" ? { handoff: null } : { accepted: true, sourceSeq: 0 } });
    if (method !== "GET") {
      report.posts.push({ run: run.name, method, path });
      return route.fulfill({ status: 500, json: { error: "not answered by this fixture" } });
    }
    const json = {
      "/api/workspace": { workspace: { id: "ws-jobs-entry-tip" }, agents: [agent], projects: [], runtime: { connected: true }, defaultCwd: "/fixture" },
      "/api/agents/a": { agent, pending: [], messageReceipts: [], artifacts: [], turns: [] },
      "/api/home": home, "/api/machines": { machines: [] }, "/api/updates": unmanagedUpdates, "/api/jobs/budget": budget,
      "/api/jobs": { jobs: [...left, ...live.slice(0, 3)], liveJobs: live, hasMore: false, nextBefore: null },
      "/api/jobs/live": { agents: {} },
      "/api/jobs/runs": { runs: [] },
      "/api/ci": { runs: [], subscriptions: [], hasMore: false, nextBefore: null },
      "/api/reviews": { reviews: [], hasMore: false, nextBefore: null },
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
  const shot = async (name) => {
    const file = `${run.name}-${name}.png`;
    await page.screenshot({ path: join(output, file) });
    result.shots.push(file);
  };
  const entry = page.locator(".jobs-nav").first();
  const tip = page.locator(".tip").filter({ has: page.locator(".jobs-entry-list") });
  const dialog = page.locator(".jobs-dialog");
  try {
    await page.goto(`https://${HOST}/`);
    await entry.waitFor({ timeout: 15_000 });
    await page.waitForFunction(() => document.querySelector(".jobs-nav .nav-count")?.textContent?.includes("/"), null, { timeout: 15_000 });
    if (run.phone) {
      // Touch opens nothing but the panel.
      await entry.tap();
      await dialog.waitFor({ timeout: 10_000 });
      assert.equal(await page.locator(".tip").count(), 0);
      pass("a tap opens the panel and no tip");
      await shot("tap-drawer");
      return;
    }
    // A resting mouse.
    await entry.hover();
    await tip.waitFor({ timeout: 5_000 });
    const read = () => tip.evaluate((el) => ({
      title: el.querySelector(".tip-title")?.textContent,
      counts: el.querySelector(".tip-status")?.textContent,
      label: el.querySelector(".jobs-entry-list")?.getAttribute("aria-label"),
      rows: [...el.querySelectorAll(".jobs-entry-job")].map((li) => ({
        name: li.querySelector(".jobs-entry-name").textContent,
        state: li.querySelector(".jobs-entry-state").textContent,
        mark: !!li.querySelector(".status-mark svg"),
        lines: Math.round(li.querySelector(".jobs-entry-name").getBoundingClientRect().height / parseFloat(getComputedStyle(li.querySelector(".jobs-entry-name")).lineHeight)),
      })),
      more: el.querySelector(".jobs-entry-more")?.textContent,
      sources: el.querySelector(".tip-body")?.textContent,
      box: (({ left, top, right, bottom }) => ({ left, top, right, bottom }))(el.getBoundingClientRect()),
      view: { width: innerWidth, height: innerHeight },
    }));
    const hovered = await read();
    assert.equal(hovered.title, w.title);
    assert.equal(hovered.counts, w.counts);
    assert.equal(hovered.label, w.list);
    assert.deepEqual(hovered.rows.map((row) => row.name), names, "ten rows: the two holding a slot, then the oldest queued; nothing on another machine, stalled or finished");
    assert.deepEqual(hovered.rows.map((row) => row.state), w.states);
    assert.ok(hovered.rows.every((row) => row.mark), "each row has the Jobs list's mark");
    assert.equal(hovered.rows[0].lines, 2, "a long name keeps two lines");
    assert.ok(hovered.rows.slice(1).every((row) => row.lines === 1));
    assert.equal(hovered.more, w.more);
    assert.equal(hovered.sources, w.sources);
    assert.ok(hovered.box.left >= 0 && hovered.box.top >= 0 && hovered.box.right <= hovered.view.width && hovered.box.bottom <= hovered.view.height, "the tip stays on screen");
    pass("a resting mouse lists each unfinished Job with its state, ten and then the rest", { rows: hovered.rows.length, box: hovered.box });
    await shot("hover");
    await page.mouse.move(640, 700);
    await tip.waitFor({ state: "detached", timeout: 5_000 });
    // The keyboard: focus moved by a key opens the same tip at once.
    await page.keyboard.press("Shift");
    await entry.focus();
    await tip.waitFor({ timeout: 5_000 });
    assert.deepEqual((await read()).rows.map((row) => row.name), names);
    assert.ok(((await entry.getAttribute("aria-describedby")) || "").length > 0, "the list describes the entry while it shows");
    pass("keyboard focus opens the same list");
    await shot("focus");
    await page.keyboard.press("Escape");
    await tip.waitFor({ state: "detached", timeout: 5_000 });
    pass("Escape closes it and keeps the focus", { focused: await entry.evaluate((el) => el === document.activeElement) });
    // Enter and a click still open the panel.
    await page.keyboard.press("Enter");
    await dialog.waitFor({ timeout: 10_000 });
    pass("Enter opens the panel");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached", timeout: 10_000 });
    await entry.click();
    await dialog.waitFor({ timeout: 10_000 });
    await page.locator(".job-row").first().waitFor({ timeout: 10_000 });
    pass("a click opens the panel with its list");
    await shot("click-drawer");
  } finally {
    await context.close();
  }
}
