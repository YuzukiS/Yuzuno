// YN-300: an archived executor's row card in Chromium, its row as Core's slim
// list gives it (its route chosen, its account left out: slim-row.mjs), with
// every API answered here (no Core, synthetic data only). Opened by a mouse
// resting on its row, by keyboard focus and by a touch held on its ring, at
// 1440 and on a 390 phone, in English and Chinese: the card opens and says
// what the executor runs without an account (never this host's login), the
// page never goes to its recovery screen, and opening the card reads nothing.
// The same archived executor's full row says its account (the control), and
// an executor at work reads as before.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/archived-route-card-check.mjs
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { idleJobsBudget, noCiRuns, noJobs, noLiveJobs, noReviews, unmanagedUpdates } from "./browser-fixtures.mjs";
import { slimRow } from "./slim-row.mjs";

assert.ok(process.env.YUZUNO_UI_DIST, "Use an isolated build");
const dist = resolve(process.env.YUZUNO_UI_DIST);
assert.notEqual(dist, resolve("dist"));
assert.ok(process.env.YUZUNO_BROWSER_OUTPUT, "Give an output directory");
const output = resolve(process.env.YUZUNO_BROWSER_OUTPUT);
await mkdir(output, { recursive: true });
const report = { task: "YN-300", checks: [], screenshots: [], unexpected: [], reads: [], errors: [] };
const check = (name, extra = {}) => {
  report.checks.push({ name, ...extra });
  console.log(`PASS ${name}`);
};
const HOST = "yuzuno-archived-route-card.test";
const WORKSPACE = "ws-archived-route";

const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const base = { goal: "", cwd: "/synthetic/app", model: "gpt-demo", color: "sage", harness: "codex", createdAt: ago(600), updatedAt: ago(5),
  unreadCount: 0, pendingCount: 0, lastSeq: 1, reviewedSeq: 1, projectId: "p1", connectionState: "connected", settings: {} };
const you = { kind: "user" };
const template = { id: "red-test-fix", label: "Red test first" };
const executor = (id, title, state, route, extra = {}) => ({
  ...base, id, name: `${id} · ${template.label}`, kind: "executor", status: "idle", ...extra,
  executor: { state, agentId: id, dispatcher: you, task: { id: `YN-${id.slice(1)}`, title }, template, dispatchedAt: ago(120), since: ago(30),
    route, tempDir: { path: "/synthetic/tmp/x" } },
});
const released = { closedAt: ago(30), releasedAt: ago(30), releasedBy: "user" };
// Its slim row, as Core lists it: the credential left out.
const slim = slimRow(executor("e1", "Archived, listed slim", "archived", { kind: "chosen", candidate: "c-cx", harness: "codex",
  model: "openai/gpt-demo", effort: "high", credential: { kind: "codexHome", id: "home-2" }, tier: "fast", tierSource: "template" }, released));
const full = executor("e2", "Archived, listed whole", "archived", { kind: "chosen", candidate: "c-cl", harness: "claude", model: "opus",
  credential: { kind: "pool", account: { fingerprint: "0f1e2d3c4b5a6978", number: 2 } }, tier: "strong", tierSource: "lead" }, released);
const working = executor("e3", "At work", "running", { kind: "chosen", candidate: "c-ds", harness: "opencode", model: "deepseek/deepseek-flash",
  credential: { kind: "apiKey", keyId: "deepseek-main" }, tier: "fast", tierSource: "template" }, { status: "working" });
const agents = [{ ...base, id: "lead", name: "Dev Lead", kind: "lead" }, working, full, slim];
assert.equal(slim.listing, "slim");
assert.equal("credential" in slim.executor.route, false, "the slim row's route has no credential");

const routeSays = {
  en: { e1: "Route: Codex · gpt-demo · high · fast work (template)",
    e2: "Route: Claude Code · opus · claude-swap #2 · 0f1e2d3c · strong work (lead)",
    e3: "Route: OpenCode · deepseek-flash · API key deepseek-main · fast work (template)" },
  "zh-Hans": { e1: "路由：Codex · gpt-demo · high · 快活（模板）",
    e2: "路由：Claude Code · opus · claude-swap #2 · 0f1e2d3c · 强活（负责人）",
    e3: "路由：OpenCode · deepseek-flash · API key deepseek-main · 快活（模板）" },
};
const noAccount = /this host's login|主机的登录|claude-swap|API key|Codex account|Codex 账号|home-2|@/;

const project = { id: "p1", name: "Synthetic app", defaultDirs: { local: "/synthetic/app" }, createdAt: "", updatedAt: "" };
const home = { generatedAt: ago(0), order: ["p1"], needsYou: [],
  projects: [{ project: { id: "p1", name: project.name }, agents: { working: 1, idle: 3, waiting: 0, error: 0, offline: 0, total: 4 },
    errors: [], pending: [], jobs: [], unseen: 0, missing: [], brief: { version: 1, history: [], sections: [] } }] };
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" };

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });

/** Every API answered here; an Agent's own reads are kept, to say the card read none. */
async function route(route, tag) {
  const request = route.request(), url = new URL(request.url()), method = request.method(), path = url.pathname;
  if (url.hostname !== HOST) {
    report.unexpected.push(request.url());
    return route.abort();
  }
  if (path.startsWith("/api/agents/")) report.reads.push({ tag, method, path });
  if (method !== "GET") return route.fulfill({ json: {} });
  const listing = path.match(/^\/api\/agents\/([^/]+)\/listing$/);
  if (listing) {
    const agent = listing[1] === slim.id ? executor("e1", "Archived, listed slim", "archived", { ...slim.executor.route, credential: { kind: "codexHome", id: "home-2" } }, released)
      : agents.find((a) => a.id === listing[1]);
    return route.fulfill({ json: agent });
  }
  const detail = path.match(/^\/api\/agents\/([^/]+)$/);
  if (detail) return route.fulfill({ json: { agent: agents.find((a) => a.id === detail[1]), pending: [], messageReceipts: [], artifacts: [], turns: [] } });
  if (/^\/api\/agents\/[^/]+\/reading$/.test(path)) return route.fulfill({ json: { handoff: null } });
  if (path === "/api/collaboration/task_list") return route.fulfill({ json: { tasks: [], counts: {}, hasMore: false, nextAfterSeq: null } });
  const json = {
    "/api/workspace": { workspace: { id: WORKSPACE }, agents, projects: [project], runtime: { connected: true }, defaultCwd: "/synthetic",
      ...(request.headers()["x-yuzuno-listing"] === "slim" ? { listing: "slim" } : {}) },
    "/api/home": home, "/api/machines": { machines: [] }, "/api/updates": unmanagedUpdates, "/api/jobs/budget": idleJobsBudget,
    "/api/jobs": noJobs, "/api/jobs/live": noLiveJobs, "/api/ci": noCiRuns, "/api/ci/live": noCiRuns, "/api/reviews": noReviews,
    "/api/executors/live": { executors: {} },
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
}

const recovery = (page) => page.locator(".app-recovery").count();
/** The open card's lines: each child a line, each of its facts a line. */
const cardLines = (page) => page.locator('.tip.agent-card[role="tooltip"], .tip.agent-card').first().evaluate((tip) => {
  const lines = [];
  for (const child of tip.children) {
    for (const part of child.classList.contains("agent-card-facts") ? [...child.children] : [child]) {
      const text = part.textContent.replace(/\s+/g, " ").trim();
      if (text) lines.push(text);
    }
  }
  return lines;
});
const card = (page) => page.locator(".tip.agent-card");

async function run({ width, height, language, touch }) {
  const tag = `${width}-${language}`;
  const phone = width < 600;
  const context = await browser.newContext({ viewport: { width, height }, locale: language === "zh-Hans" ? "zh-CN" : "en-US", timezoneId: "Asia/Shanghai",
    reducedMotion: "reduce", hasTouch: touch, isMobile: phone, deviceScaleFactor: phone ? 2 : 1 });
  await context.addInitScript(([language]) => {
    window.EventSource = class { close() {} };
    localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
  }, [language]);
  await context.route("**/*", (r) => route(r, tag));
  const page = await context.newPage();
  page.on("pageerror", (error) => report.errors.push(`${tag}: ${error.message}`));
  page.on("console", (message) => message.type() === "error" && report.errors.push(`${tag} console: ${message.text()}`));
  const row = (id) => page.locator(`.agent-list article[data-agent-id="${id}"]`);
  const says = routeSays[language];
  // What a card could read: the executors' own rows (the lead's conversation, open on load, reads its own).
  const reads = () => report.reads.filter((r) => r.tag === tag && /^\/api\/agents\/e\d(\/|$)/.test(r.path)).length;
  /** After `open`, the card shows, the page stays, and it says `id`'s route; `how` names the way it was opened. */
  async function opened(id, how, open, close) {
    const before = reads();
    await open();
    await page.waitForFunction(() => document.querySelector(".tip.agent-card") || document.querySelector(".app-recovery"), null, { timeout: 5000 });
    assert.equal(await recovery(page), 0, `${tag} ${id} ${how}: the page stays, not its recovery screen`);
    await card(page).waitFor({ state: "visible", timeout: 5000 });
    const lines = await cardLines(page);
    assert.ok(lines.includes(says[id]), `${tag} ${id} ${how}: ${lines.join(" | ")}`);
    if (id === "e1") assert.doesNotMatch(lines.join("\n"), noAccount, `${tag} ${id} ${how}: no account it doesn't have`);
    await page.waitForTimeout(150);
    assert.equal(reads(), before, `${tag} ${id} ${how}: opening its card read nothing`);
    await shot(page, `${tag}-${id}-${how}`);
    await close();
    await card(page).waitFor({ state: "detached", timeout: 5000 });
    assert.equal(await recovery(page), 0);
    return lines;
  }
  try {
    await page.goto(`https://${HOST}/`);
    await row("e3").waitFor({ timeout: 15_000 });
    // The archived fold, opened as the user does.
    const fold = page.locator('[data-rail-part="archived"] .rail-archived-toggle');
    if ((await fold.getAttribute("aria-expanded")) !== "true") await fold.click();
    await row("e1").waitFor();
    await row("e2").waitFor();
    assert.equal(await recovery(page), 0);
    const away = async () => page.mouse.move(phone ? width - 4 : width - 20, height - 20);
    if (!phone) {
      for (const id of ["e1", "e2", "e3"]) {
        await opened(id, "hover", () => row(id).locator(".agent-select").hover(), away);
      }
      check(`${tag}: a mouse resting on each row opens its card; the slim row's says what it runs, no account`);
      // Keyboard: Tab moves focus (Tip opens on focus the keyboard moved).
      await opened("e1", "focus", async () => {
        await page.keyboard.press("Tab");
        await row("e1").locator(".agent-select").focus();
      }, async () => {
        await page.locator(".agent-list").evaluate(() => document.activeElement?.blur());
      });
      check(`${tag}: keyboard focus on the slim row opens its card`);
    }
    if (touch) {
      // A touch held on its ring: the card stays after the lift; the next tap anywhere closes it.
      const ring = row("e1").locator(":scope > .agent-island");
      const box = await ring.boundingBox();
      const at = { pointerType: "touch", isPrimary: true, pointerId: 7, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2, bubbles: true };
      await opened("e1", "long-press", async () => {
        await ring.dispatchEvent("pointerdown", at);
        await page.waitForTimeout(700);
        await ring.dispatchEvent("pointerup", at);
      }, async () => {
        await page.keyboard.press("Escape");
      });
      check(`${tag}: a touch held on the slim row's ring opens its card`);
    }
    assert.equal(await recovery(page), 0, `${tag}: never the recovery screen`);
    assert.equal(reads(), 0, `${tag}: no executor's row, full row or account read for its card`);
  } catch (error) {
    await page.screenshot({ path: join(output, `${tag}-failure.png`) }).catch(() => {});
    throw error;
  } finally {
    await context.close();
  }
}

async function shot(page, name) {
  await page.screenshot({ path: join(output, `${name}.png`) });
  report.screenshots.push(name);
}

try {
  for (const language of ["en", "zh-Hans"]) {
    await run({ width: 1440, height: 900, language, touch: true });
    await run({ width: 390, height: 844, language, touch: true });
  }
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.unexpected, []);
  report.status = "passed";
} catch (error) {
  report.status = "failed";
  report.failure = String(error?.stack || error);
  console.log(`FAIL ${report.failure}`);
} finally {
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
  await browser.close();
}
process.exitCode = report.status === "passed" ? 0 : 1;
