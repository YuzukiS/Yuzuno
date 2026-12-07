// R-68 #10: the toolbar's Jobs entry, in Chromium, with every API answered
// here (no Core; nothing is submitted, paused or cancelled). Its card is the
// list behind the badge's numbers: this host's unfinished Jobs one by one,
// each with its state in the Jobs list's words and marks, and nothing else.
// The list is read only once the entry is pointed at or focused: never while
// nobody looks, not even on a job change, which the status bar and the
// conversation's dock read for themselves. As many rows
// show as the Jobs list shows before folding; the rest scroll under a pointer
// resting on the card, or by keys on the entry. The entry still opens the
// panel by click, Enter and touch. Desktop (light, English and dark, Chinese)
// and a phone (touch: no card).
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/jobs-entry-tip-check.mjs
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { noLiveCi, noLiveJobs, unmanagedUpdates } from "./browser-fixtures.mjs";

assert.ok(process.env.YUZUNO_UI_DIST, "Use an isolated build");
const dist = resolve(process.env.YUZUNO_UI_DIST);
assert.notEqual(dist, resolve("dist"));
assert.ok(process.env.YUZUNO_BROWSER_OUTPUT, "Give an output directory");
const output = resolve(process.env.YUZUNO_BROWSER_OUTPUT);
await mkdir(output, { recursive: true });
// Each run's reads of the Jobs list: the whole list (`/api/jobs`, as the
// entry and the status bar ask for it) apart from one Agent's (the dock's).
const report = { request: "R-68 #10", runs: [], posts: [], unexpected: [], errors: [], listReads: {} };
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
  en: { states: ["Running", "Paused", ...Array(9).fill("Queued"), "Waiting for upstream", "Waiting for upstream"], list: "Unfinished jobs on this machine" },
  "zh-Hans": { states: ["运行中", "已暂停", ...Array(9).fill("排队中"), "等待上游", "等待上游"], list: "此机器上未完成的 Job" },
};
const names = [LONG, "Synthetic GPU training", ...Array.from({ length: 9 }, (_, i) => `Synthetic queued ${i + 1}`), "Synthetic report · analyse", "Synthetic report · publish"];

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

// A pointer leaving the card and the entry as a mouse does: in steps, to rest
// off both and off the way between them, then once more. (One jump would
// leave the entry at its landing point, which then lies on the way to the
// card, where the card rightly stays.)
async function leaveCard(page, tip, entry) {
  const [card, trigger] = [await tip.boundingBox(), await entry.boundingBox()];
  const view = page.viewportSize();
  const left = Math.min(card.x, trigger.x), right = Math.max(card.x + card.width, trigger.x + trigger.width);
  const x = left >= 60 ? left - 40 : Math.min(view.width - 10, right + 40);
  const y = Math.min(view.height - 10, Math.max(card.y + card.height, trigger.y + trigger.height) + 40);
  await page.mouse.move(x, y, { steps: 12 });
  await page.mouse.move(x + 4, y + 4, { steps: 2 });
  return { x, y };
}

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
  // Core's event stream, open and quiet: no job changes, a heartbeat now and
  // then. A stream that never opened would have the page poll every 5 s and
  // read every list again each time.
  await context.addInitScript((language) => {
    window.EventSource = class {
      constructor() {
        this.readyState = 0;
        this.listeners = {};
        setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 0);
        this.beat = setInterval(() => (this.listeners.heartbeat || []).forEach((listener) => listener()), 10_000);
      }
      addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
      close() { clearInterval(this.beat); this.readyState = 2; }
    };
    localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
  }, run.language);
  await context.route("**/*", async (route) => {
    const request = route.request(), url = new URL(request.url()), method = request.method(), path = url.pathname;
    if (url.hostname !== HOST) {
      report.unexpected.push(request.url());
      return route.abort();
    }
    if (path === "/api/jobs") {
      const reads = (report.listReads[run.name] ??= { list: 0, agent: 0, log: [] });
      reads[url.search ? "agent" : "list"]++;
      reads.log.push(`${Date.now() - started} ms ${path}${url.search}`);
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
      // What an open stream has the page read as well: who waits on what, and Needs you.
      "/api/jobs/live": noLiveJobs, "/api/ci/live": noLiveCi, "/api/waits/live": { agents: {} },
      "/api/home/needs": { generatedAt: home.generatedAt, needsYou: home.needsYou },
      // The Codex Agent's plan use and tools, unknown and none.
      "/api/agents/a/codex/usage": { revision: 1, status: "unknown", account: null, accountId: null, source: { generation: "fixture", label: "Codex", machineId: null, runtimeId: null },
        checkedAt: null, observedAt: null, ordinaryUsageAllowed: null, error: null, buckets: [] },
      "/api/agents/a/codex/mcp": { state: "observed", reason: "", generation: 1, more: 0, servers: [] },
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
  const started = Date.now();
  const page = await context.newPage();
  page.on("pageerror", (error) => report.errors.push(`${run.name}: ${error.message}`));
  // Kept to explain a failure (an error screen logs its cause here), not checked.
  page.on("console", (message) => message.type() === "error" && (report.console ??= []).push(`${run.name}: ${message.text().slice(0, 400)}`));
  const shot = async (name) => {
    const file = `${run.name}-${name}.png`;
    await page.screenshot({ path: join(output, file) });
    result.shots.push(file);
  };
  const entry = page.locator(".jobs-nav").first();
  const tip = page.locator(".tip[data-jobs-entry]");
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
    // Nobody looks: past the stream's first reads, for longer than a poll.
    const reads = () => (({ list = 0, agent = 0 } = {}) => ({ list, agent }))(report.listReads[run.name]);
    await page.waitForTimeout(2000);
    const settled = reads();
    await page.waitForTimeout(6000);
    assert.deepEqual(reads(), settled, "no list read while nobody looks");
    pass("no list read while nobody looks", { list: settled.list, agent: settled.agent });
    // A job change while nobody looks: the status bar reads the whole list
    // and the dock its Agent's (each its own read, before R-68); the entry
    // adds none, so the whole list is read once, not twice.
    await page.evaluate(() => window.dispatchEvent(new Event("yuzuno:jobs-refresh")));
    await page.waitForTimeout(2000);
    const changed = reads();
    assert.equal(changed.agent, settled.agent + 1, "the dock reads its Agent's Jobs on the change");
    assert.equal(changed.list, settled.list + 1, "only the status bar reads the whole list on a job change while nobody looks");
    await page.waitForTimeout(1000);
    assert.deepEqual(reads(), changed);
    pass("a job change while nobody looks reads no list for the entry", { list: changed.list - settled.list, agent: changed.agent - settled.agent });
    // A resting mouse.
    await entry.hover();
    await tip.waitFor({ timeout: 5_000 });
    await tip.locator(".jobs-entry-job").first().waitFor({ timeout: 5_000 });
    const read = () => tip.evaluate((el) => {
      const scroll = el.querySelector(".jobs-entry-scroll");
      const box = (node) => (({ left, top, right, bottom }) => ({ left, top, right, bottom }))(node.getBoundingClientRect());
      return {
        shown: [...el.children].filter((child) => !child.classList.contains("sr-only")).length,
        label: el.querySelector(".jobs-entry-list")?.getAttribute("aria-label"),
        rows: [...el.querySelectorAll(".jobs-entry-job")].map((li) => ({
          name: li.querySelector(".jobs-entry-name").textContent,
          state: li.querySelector(".jobs-entry-state").textContent,
          mark: !!li.querySelector(".status-mark svg"),
          lines: Math.round(li.querySelector(".jobs-entry-name").getBoundingClientRect().height / parseFloat(getComputedStyle(li.querySelector(".jobs-entry-name")).lineHeight)),
        })),
        // Rows wholly inside the scroll area now.
        visible: [...el.querySelectorAll(".jobs-entry-job")].filter((li) => {
          const r = li.getBoundingClientRect(), s = scroll.getBoundingClientRect();
          return r.top >= s.top - 1 && r.bottom <= s.bottom + 1;
        }).map((li) => li.querySelector(".jobs-entry-name").textContent),
        scrollTop: scroll.scrollTop,
        scrollable: scroll.scrollHeight > scroll.clientHeight,
        box: box(el),
        view: { width: innerWidth, height: innerHeight },
      };
    });
    const hovered = await read();
    assert.deepEqual(reads(), { ...changed, list: changed.list + 1 }, "pointing at the entry reads the whole list once, and nothing else is read");
    assert.equal(hovered.shown, 1, "the list is all the card shows");
    assert.equal(hovered.label, w.list);
    assert.deepEqual(hovered.rows.map((row) => row.name), names, "every unfinished Job of this host, holding a slot first; nothing on another machine, stalled or finished");
    assert.deepEqual(hovered.rows.map((row) => row.state), w.states);
    assert.ok(hovered.rows.every((row) => row.mark), "each row has the Jobs list's mark");
    assert.equal(hovered.rows[0].lines, 2, "a long name keeps two lines");
    assert.ok(hovered.rows.slice(1).every((row) => row.lines === 1));
    assert.ok(hovered.scrollable, "thirteen rows scroll");
    assert.ok(hovered.visible.length >= 8 && hovered.visible.length <= 10, `about the Jobs list's ten rows show before scrolling (${hovered.visible.length})`);
    assert.ok(hovered.box.left >= 0 && hovered.box.top >= 0 && hovered.box.right <= hovered.view.width && hovered.box.bottom <= hovered.view.height, "the card stays on screen");
    pass("a resting mouse shows only the list of unfinished Jobs with their states", { rows: hovered.rows.length, visible: hovered.visible.length, box: hovered.box });
    await shot("hover");
    // The pointer moves onto the card and scrolls it; the card stays.
    const scrollBox = await tip.locator(".jobs-entry-scroll").boundingBox();
    await page.mouse.move(scrollBox.x + scrollBox.width / 2, scrollBox.y + 4, { steps: 8 });
    await page.mouse.move(scrollBox.x + scrollBox.width / 2, scrollBox.y + scrollBox.height / 2, { steps: 4 });
    await page.mouse.wheel(0, 400);
    await page.waitForTimeout(300);
    const wheeled = await read();
    assert.ok(wheeled.scrollTop > 0, "the wheel scrolls the list");
    assert.ok(wheeled.visible.includes(names.at(-1)), "down to the last Job");
    pass("the pointer rests on the card and scrolls to the last Job", { scrollTop: wheeled.scrollTop });
    await shot("hover-scrolled");
    const rest = await leaveCard(page, tip, entry);
    await tip.waitFor({ state: "detached", timeout: 5_000 });
    pass("the pointer leaving the card and the entry closes it", rest);
    // The keyboard: focus moved by a key opens the card at once; keys on the
    // entry page through it.
    await page.keyboard.press("Shift");
    await entry.focus();
    await tip.locator(".jobs-entry-job").first().waitFor({ timeout: 5_000 });
    const focused = await read();
    assert.deepEqual(focused.rows.map((row) => row.name), names);
    assert.equal(focused.scrollTop, 0, "a new showing starts at the top");
    assert.ok(((await entry.getAttribute("aria-describedby")) || "").length > 0, "the card describes the entry while it shows");
    pass("keyboard focus opens the same list");
    await shot("focus");
    await page.keyboard.press("PageDown");
    await page.waitForTimeout(200);
    const paged = await read();
    assert.ok(paged.scrollTop > 0 && !paged.visible.includes(names[0]), "PageDown pages the list");
    await page.keyboard.press("End");
    await page.waitForTimeout(200);
    assert.ok((await read()).visible.includes(names.at(-1)), "End reaches the last Job");
    await page.keyboard.press("Home");
    await page.waitForTimeout(200);
    assert.equal((await read()).scrollTop, 0, "Home goes back to the first");
    assert.ok(await entry.evaluate((el) => el === document.activeElement), "the focus stays on the entry");
    pass("PageDown, End and Home scroll the list from the entry", { pageDown: paged.scrollTop });
    await page.keyboard.press("Escape");
    await tip.waitFor({ state: "detached", timeout: 5_000 });
    pass("Escape closes it");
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
