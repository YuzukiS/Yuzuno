// YN-296: Home's background widgets in Chromium, on a production build, with a
// stand-in Core answering the widget routes as core/src/widgets/routes.rs does
// (widget-core-fake.mjs; no Core, no network source, no real key or account).
// Usage, weather and price widgets as Home shows them, with a draft, a stale
// one and one paused for a refused key; a draft reviewed, tried once and
// enabled; My widgets organized by keyboard; Settings → Home widgets. At 1440
// light English, 1440 dark Chinese, 390 light Chinese and 390 dark English:
// nothing wider than its box, a phone's targets 40 px, no key in the page or
// its storage, no request to a source and none to Core but the widget reads
// and the user's own actions; an older Core leaves Home as it was. A version of a later definition format (design
// r2 §6.5–6.6, 2-0w), on this Core and on a newer one: the review says which side is behind, and no click, tap or
// key sends a trial or an enable; a widget Core paused for one keeps its last data and offers no Resume. Reads in steps
// (design r2 §5.4, 2-1w) on the Core PR 2-1 merged (5a189c17, as the stand-in has it): each step, its requests and the
// two buttons, tried and enabled by keyboard or tap with the offer, its digest and the trial's ID, once each; the
// paused widget resumed by the user once Core reads its format; and a chain's run limits in Settings, their own group.
// Each piece of Chinese in the review and the run limits drawn in a face that has it (Yuzuno Han, not a fixed-width
// face without Han); Try once and Enable reached by Tab and seen where they are; a run-limit save Core refused says
// why in view, above the page's save bar; a spec 2 usage version Core can't offer before the quota reader has read is
// checked again in place, by itself once the status bar's read finds the accounts, and then tried by the user.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/home-widgets-check.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { idleJobsBudget, noCiRuns, noJobs, noLiveJobs, noReviews, unmanagedUpdates } from "./browser-fixtures.mjs";
import { PRICES, WEATHER, chainSpec, priceSpec, usageSpec, weatherSpec, widgetCore } from "./widget-core-fake.mjs";

assert.ok(process.env.YUZUNO_UI_DIST, "Use an isolated build");
const dist = resolve(process.env.YUZUNO_UI_DIST);
assert.notEqual(dist, resolve("dist"));
assert.ok(process.env.YUZUNO_BROWSER_OUTPUT, "Give an output directory");
const output = resolve(process.env.YUZUNO_BROWSER_OUTPUT);
await mkdir(output, { recursive: true });
const report = { task: "YN-296", checks: [], screenshots: [], writes: [], unexpected: [], fallback: [], errors: [] };
const check = (name, extra = {}) => { report.checks.push({ name, ...extra }); console.log(`PASS ${name}`); };
const HOST = "yuzuno-home-widgets.test";
// Synthetic only, long and unusual, so a page holding one is found by a text search.
const SECRET = "sk-fixture-yn296-WRITE-ONLY-4c1e9a";
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const agent = { id: "agent-1", name: "Mori", status: "idle", harness: "codex", cwd: "/fixture", model: "gpt-6", projectId: "p1", color: "sage",
  createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0, lastSeq: 1, reviewedSeq: 1, goal: "", connectionState: "connected" };
const projects = [{ id: "p1", name: "atlas-notes", defaultDirs: { local: "/fixture" }, createdAt: "", updatedAt: "" }];
const home = () => ({ generatedAt: ago(0), order: ["p1"], needsYou: [], projects: [{ project: { id: "p1", name: "atlas-notes" },
  agents: { working: 0, idle: 1, waiting: 0, error: 0, offline: 0, total: 1 }, errors: [], pending: [], jobs: [], missing: [], unseen: 0,
  brief: { version: 1, history: [], sections: [] } }] });
const machineLoad = () => ({ at: ago(0), cpu: { cores: 8, totalPct: 20, jobsPct: 5, agentsPct: null, otherPct: null },
  memory: { totalMiB: 32768, usedMiB: 9000, availableMiB: 23768, jobsMiB: 0, agentsMiB: null }, gpus: null, jobs: [] });
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" };

/** Every kind of card: usage, weather with a day's history, price, a draft, a stale one and one a refused key paused. */
function seeded() {
  const core = widgetCore();
  core.state.sources.set(WEATHER, { json: { current: { temp: 6.5 } } });
  core.state.sources.set(PRICES, { json: { coin: { usd: 101.5 } } });
  core.state.sources.set(`${WEATHER}/v1/geocode`, { json: { results: [{ latitude: 52.52, longitude: 13.41 }] } });
  core.state.sources.set("pollen.example.test", { fail: "auth_401" });
  core.handle("PUT", "/widget-keys/prices-demo", { value: "sk-fixture-prices-kept-in-core", host: PRICES });
  core.handle("PUT", "/widget-keys/pollen-demo", { value: "sk-fixture-pollen-kept-in-core", host: "pollen.example.test" });
  core.state.usage = { read: true, left: { claude: 62, codex: 48 }, accounts: [
    { scope: "claude", label: "Claude · account 1", account: "claude:fp-0a1b" },
    { scope: "codex", label: "Codex · Work", account: "codex:work:fp-2c3d" },
  ] };
  const on = (id, spec, history) => {
    core.draft(id, spec, { author: "agent-1", createdAt: Date.now() - 86_400_000 });
    const offer = core.handle("GET", `/widgets/${id}/versions/1`).body.offer;
    core.handle("POST", `/widgets/${id}/enable`, { version: 1, hash: offer.hash, targets: offer.targets, account: offer.account });
    const widget = core.state.widgets.get(id);
    if (history) widget.history = history.map((value, i) => ({ slot: `h${i}`, observedAt: ago((history.length - i) * spec.intervalMinutes), value }));
    core.run(widget);
    return widget;
  };
  on("usage", usageSpec());
  on("weather", weatherSpec(), [4.1, 4.4, 4.0, 4.8, 5.2, 5.9, 6.1, 6.0, 6.3]);
  on("price", priceSpec(), [98.2, 99.0, 100.4, 99.7, 100.9, 101.2]);
  const harbour = on("harbour", weatherSpec({ title: "Harbour wind", intervalMinutes: 20,
    display: { metrics: [{ label: "Wind", path: "/current/temp", unit: "m/s", decimals: 1 }] } }));
  harbour.snapshot.observedAt = ago(190);
  on("pollen", priceSpec({ title: "Pollen", intervalMinutes: 60, size: "small",
    source: { type: "http", url: "https://pollen.example.test/v2/today", headers: {}, secretHeaders: { "x-api-key": "pollen-demo" } },
    display: { metrics: [{ label: "Pollen", path: "/level" }] } }));
  core.draft("commute", weatherSpec({ title: "Commute weather", intervalMinutes: 30,
    source: { type: "http", url: `https://${WEATHER}/v1/now?lat=1&lon=1`, headers: {}, secretHeaders: {} } }), { author: "agent-1" });
  return core;
}

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });
const words = {
  en: { review: "Review", review2: "Review version 2", keep1: "Keep version 1", tryOnce: "Try once", enable: "Enable version 1", organize: "Organize", done: "Done", expired: "(expired)",
    authPaused: "Paused: the source refused the key (HTTP 401).", setKey: "Set key", on: "“Commute weather” is on.", moveUp: "Move Pollen up",
    section: "Home widgets", replace: "Replace", saved: "Key saved in prices-demo. Nothing resumed or enabled with it.", settingsHome: "Home",
    usage: "This computer's quota reader · no network request", more: "More for Weather", pause: "Pause",
    reviewV2: "Review version 2", enableV2: "Enable version 2",
    recheck: "The accounts changed after you confirmed them. Check them again to enable this widget.",
    pausedLater: "Paused: this Core can't read the version it runs, so it has stopped updating; its last data stays below. Update Core, or ask the Agent for a version this Core reads.",
    coreBehind: "This Core can't read this version's definition (format 2). Update Core, or ask the Agent for a version this Core reads.",
    pageBehind: "This version's definition is in format 4, which this page doesn't know yet. Refresh the page.", updateCore: "Update Core",
    tryChain: "Try once (sends 2 requests)", enableChain: "Enable timed updates (every 30 min, about 49 a day)",
    laterReads: "Paused when Core couldn't read the version it runs. This Core reads it now: Resume reads it again.",
    requests: "Every 30 min · about 49 a day while kept values are reused, at most 96 a day", runLimits: "Limits for reads in steps",
    stepGeo: "name ← input city = Berlin", stepSource: "lat ← lat kept by geo", kept: "geo on weather.example.test kept lat = 52.52, lon = 13.41",
    intro: "Check what it reads, where it sends it and how often. Try it once; then enable this exact version.",
    introCore: "This version can't be tried or enabled with this Core; only its definition can be read here.",
    introPage: "This page can't review this version yet, so it can't be tried or enabled here.",
    resume: "Resume", save: "Save", conflict: "The step limits changed meanwhile and were read again. Save again to apply yours.",
    unread: "Core can't name what this version would read yet: the quota reader hasn't read these accounts.",
    unreadReading: "The quota reader is reading them now.", checkAgain: "Check again", enableUsage2: "Enable version 1" },
  zh: { review: "审阅", review2: "审阅版本 2", keep1: "保留版本 1", tryOnce: "试读一次", enable: "启用版本 1", organize: "整理", done: "完成", expired: "（已过期）",
    authPaused: "已暂停：数据源拒绝了密钥（HTTP 401）。", setKey: "设置密钥", on: "「Commute weather」已开启。", moveUp: "上移 Pollen",
    section: "Home 组件", replace: "替换", saved: "密钥已存入 prices-demo，没有因此恢复或启用任何组件。", settingsHome: "主页",
    usage: "本机额度读取器 · 不发网络请求", more: "「Weather」的更多操作", pause: "暂停",
    reviewV2: "审阅版本 2", enableV2: "启用版本 2", recheck: "你确认之后，这组账号有了变化。请重新勾选确认，才能启用这个组件。",
    pausedLater: "已暂停：这个 Core 读不了它运行的版本，已停止更新，下面保留上次的数据。请升级 Core，或让 Agent 生成兼容当前 Core 的版本。",
    coreBehind: "这个 Core 读不了这个版本的定义（格式 2）。请升级 Core，或让 Agent 生成兼容当前 Core 的版本。",
    pageBehind: "这个版本的定义是格式 4，这个页面还不认识。请刷新页面。", updateCore: "升级 Core",
    tryChain: "试读一次（发出 2 个请求）", enableChain: "启用定时更新（每 30 分钟，约 49 次/天）",
    laterReads: "曾因 Core 读不了它运行的版本而暂停。现在这个 Core 能读了：点「恢复」后会再读取。",
    requests: "每 30 分钟 · 复用保留值时约 49 次/天，最多 96 次/天", runLimits: "多步取数上限",
    stepGeo: "name ← 输入 city = Berlin", stepSource: "lat ← geo 保留的 lat", kept: "geo（weather.example.test）保留了 lat = 52.52, lon = 13.41",
    intro: "看清它读什么、发往哪里、多久一次。先试读一次，再启用这个确切的版本。",
    introCore: "这个版本在当前 Core 上不能试读或启用，这里只能查看它的定义原文。",
    introPage: "这个页面还不能审阅这个版本，所以这里不能试读或启用它。", resume: "恢复", save: "保存",
    conflict: "多步上限已被更改，已重新读取。再次保存以应用你的值。",
    unread: "额度读取器还没读到这些账号，所以 Core 还说不出这一版会读什么。", unreadReading: "额度读取器正在读取这些账号。",
    checkAgain: "重新检查", enableUsage2: "启用版本 1" },
};

async function run({ width, height, theme, lang, old = false }) {
  const phone = width < 600;
  const tag = `${width}-${theme}-${lang}${old ? "-old-core" : ""}`;
  const w = words[lang];
  const core = seeded();
  const requests = [];
  const context = await browser.newContext({ viewport: { width, height }, locale: lang === "zh" ? "zh-CN" : "en-US", timezoneId: "Asia/Shanghai",
    reducedMotion: "reduce", colorScheme: theme, ...(phone ? { hasTouch: true, isMobile: true, deviceScaleFactor: 2 } : {}) });
  await context.addInitScript(({ theme, lang }) => {
    window.EventSource = class { close() {} };
    localStorage.setItem("yuzuno.appearance", JSON.stringify({ theme, agentOrder: "list" }));
    localStorage.setItem("yuzuno.language", JSON.stringify({ language: lang === "zh" ? "zh-Hans" : "en" }));
  }, { theme, lang });
  await context.route("**/*", async (r) => {
    const request = r.request(), url = new URL(request.url()), method = request.method(), path = url.pathname;
    if (url.hostname !== HOST) { report.unexpected.push(`${tag} ${request.url()}`); return r.abort(); }
    const raw = request.postData() ?? "";
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({ method, path, search: url.search });
    if (method !== "GET") report.writes.push({ tag, method, path, body: /widget-keys/.test(path) ? { host: body?.host, value: "(written)" } : body });
    if (raw.includes(SECRET) && !(method === "PUT" && /^\/api\/widget-keys\/[a-z0-9-]+$/.test(path))) report.errors.push(`${tag}: a key sent to ${method} ${path}`);
    if (request.url().includes(SECRET)) report.errors.push(`${tag}: a key in a URL`);
    const json = (value, status = 200) => r.fulfill({ status, json: value });
    if (/^\/api\/widget(s|-keys)\b/.test(path)) {
      if (old) return r.fulfill({ status: 404, contentType: "text/html", body: "<!doctype html><title>Yuzuno</title>" });
      const answer = core.handle(method, path.slice(4), body);
      return answer ? json(answer.body, answer.status) : r.fulfill({ status: 404, contentType: "text/html", body: "<!doctype html>" });
    }
    // The status bar's read of the allowances, as the stand-in's Core answers it (a read wakes its quota reader).
    if (path === "/api/routing/allowances") {
      if (old) return r.fulfill({ status: 404, contentType: "text/html", body: "<!doctype html>" });
      const answer = core.handle(method, path.slice(4));
      return json(answer.body, answer.status);
    }
    if (method === "POST" && path === "/api/collaboration/github_repositories") return json({ repositories: [], links: [] });
    if (method !== "GET") return json({ error: "not answered by this fixture" }, 500);
    const fixed = {
      "/api/workspace": { workspace: { id: "ws-widgets" }, agents: [agent], projects, runtime: { connected: true }, defaultCwd: "/fixture" },
      "/api/agents/agent-1": { agent, pending: [], messageReceipts: [], artifacts: [], turns: [] }, "/api/agents/agent-1/reading": { handoff: null },
      "/api/home": home(), "/api/machine-load": machineLoad(), "/api/machines": { machines: [] }, "/api/updates": unmanagedUpdates,
      "/api/jobs/budget": idleJobsBudget, "/api/jobs": noJobs, "/api/jobs/live": noLiveJobs, "/api/ci": noCiRuns, "/api/ci/live": noCiRuns,
      "/api/reviews": noReviews, "/api/waits/live": { agents: {} },
      // Settings → Home's own editor, beside Home widgets (settings-shell-check's answer).
      "/api/home/presentation": { style: "default", note: "", agentText: null },
      "/api/brief-refreshes": { limits: { version: 1, minHours: 1, maxActive: 10, pauseAfterFailures: 3, ranges: { minHours: [1, 24], maxActive: [1, 50], pauseAfterFailures: [1, 10] } },
        total: { cards: 0, active: 0, weeklyRuns: 0 }, items: [] },
    }[path];
    if (fixed) return json(fixed);
    if (path.startsWith("/api/")) {
      // Not this check's: answered empty, and listed, so a page that needs it is found here, not as a crash.
      if (!report.fallback.includes(path)) report.fallback.push(path);
      return json({});
    }
    const file = resolve(dist, `.${path === "/" ? "/index.html" : path}`);
    assert.ok(file.startsWith(dist + "/"));
    try { await r.fulfill({ body: await readFile(file), contentType: types[extname(file)] }); } catch { await r.fulfill({ status: 404, body: "" }); }
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => report.errors.push(`${tag}: ${error.message}`));
  const consoleLines = [];
  page.on("console", (message) => {
    consoleLines.push(message.text());
    if (message.type() === "error" && !/Failed to load resource/.test(message.text())) report.errors.push(`${tag} console: ${message.text()}`);
  });
  const press = (locator) => (phone ? locator.tap() : locator.click());
  const shot = async (name, target = page) => {
    await page.mouse.move(0, 0);
    const file = join(output, `${tag}-${name}.png`);
    await target.screenshot({ path: file });
    report.screenshots.push({ name: `${tag}-${name}`, sha256: createHash("sha256").update(await readFile(file)).digest("hex") });
  };
  const card = (id) => page.locator(`.home-view [data-bg-widget="${id}"]`);
  const dialog = page.locator(".home-bg-review");
  // The line under the review's title, as assistive technology reads it (`aria-describedby`).
  const described = () => dialog.evaluate((el) => (document.getElementById(el.getAttribute("aria-describedby") ?? "")?.textContent ?? "").trim());
  /** Desktop: Tab through the whole review, which never reaches Try once or Enable; Enter and Space on both; then
   * Escape, which gives focus back to the Review on the card that opened it. Returns what Tab reached. */
  const keysGoNowhere = async (tryButton, enableButton, opener, id) => {
    const seen = [];
    for (let i = 0; i < 14; i++) {
      await page.keyboard.press("Tab");
      seen.push(await page.evaluate(() => {
        const el = document.activeElement;
        return { inside: !!el?.closest(".home-bg-review"), name: (el?.getAttribute("aria-label") || el?.textContent || "").trim().slice(0, 40) };
      }));
    }
    assert.ok(seen.every((f) => f.inside), `${tag}: focus stays in the review`);
    const reached = [...new Set(seen.map((f) => f.name))];
    assert.ok(!reached.includes(w.tryOnce) && !reached.includes(w.enable), `${tag}: Tab never reaches Try once or Enable`);
    for (const key of ["Enter", " "]) {
      await tryButton.dispatchEvent("keydown", { key });
      await enableButton.dispatchEvent("keydown", { key });
    }
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    // Radix gives focus back in a task after the dialog has gone, not as it goes.
    const back = await page
      .waitForFunction((cardId) => !!document.activeElement?.closest(`.home-view [data-bg-widget="${cardId}"]`), id, { timeout: 3000 })
      .then(() => true, () => false);
    const focused = await page.evaluate(() => {
      const el = document.activeElement;
      return el ? `${el.tagName.toLowerCase()} ${(el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 40)}` : "none";
    });
    assert.ok(back && (await opener.evaluate((el) => document.activeElement === el)), `${tag}: Escape gives focus back to Review (focus on: ${focused})`);
    return reached;
  };
  /** Nothing in `selector` wider than its box. */
  const fits = (selector) => page.evaluate((selector) => [...document.querySelectorAll(selector)].flatMap((el) => [el, ...el.querySelectorAll("*")])
    .filter((el) => el.offsetParent && getComputedStyle(el).overflowX !== "auto" && el.scrollWidth > el.clientWidth + 1 && !["CODE", "PRE", "svg"].includes(el.tagName)
      && el.clientWidth > 0 && !el.closest("pre, details:not([open]), .recharts-wrapper, .brief-chart")
      // The shared Modal's close button sits 8 px into the dialog's padding by design (styles.css `.modal-heading > .icon-button`).
      && !el.classList.contains("modal-heading")
      // Read by a screen reader only, one pixel by design (styles.css `.sr-only`).
      && !el.closest(".sr-only"))
    .map((el) => `${el.tagName.toLowerCase()}.${(el.getAttribute("class") ?? "").split(" ")[0]} ${el.scrollWidth}>${el.clientWidth}`), selector);
  const sideways = () => page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - innerWidth));
  /** Each piece of Chinese in `selector` whose face can't draw it: one whose font stack doesn't name Yuzuno Han, the
   * Han this page ships, so on a machine with no Han of its own (this one) it would be boxes. Looked at, too: the
   * screenshots are read by eye, not taken as drawn because the DOM holds the characters. */
  const hanWithoutFace = (selector) => page.evaluate((selector) => {
    const out = [];
    for (const root of document.querySelectorAll(selector)) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!/[\u3000-\u9fff\uff00-\uffef]/.test(node.textContent)) continue;
        const family = getComputedStyle(node.parentElement).fontFamily;
        if (!family.includes("Yuzuno Han")) out.push(`${node.parentElement.tagName.toLowerCase()} “${node.textContent.trim().slice(0, 30)}” in ${family}`);
      }
    }
    return out;
  }, selector);
  /** Whether `locator` is seen where it is: inside the window, and what is under its middle is it (no layer over it). */
  const seenAt = (locator) => locator.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { seen: r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom <= innerHeight && !!hit && (hit === el || el.contains(hit)),
      top: Math.round(r.top), bottom: Math.round(r.bottom), innerHeight };
  });
  /** Every control a finger presses is 40 px tall at least. */
  const short = (selector) => page.evaluate((selector) => [...document.querySelectorAll(`${selector} button, ${selector} input:not([type=checkbox]), ${selector} select`)]
    .filter((c) => c.offsetParent).map((c) => ({ name: c.getAttribute("aria-label") || c.textContent.trim(), h: Math.round(c.getBoundingClientRect().height) }))
    .filter((c) => c.h < 40), selector);
  const clean = async (when) => {
    assert.ok(!(await page.content()).includes(SECRET), `${tag} ${when}: the page holds the key`);
    const kept = await page.evaluate(() => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage), location.href,
      [...document.querySelectorAll("input")].map((i) => i.value + (i.getAttribute("value") ?? ""))]));
    assert.ok(!kept.includes(SECRET), `${tag} ${when}: storage, the URL or a field holds the key`);
    assert.ok(!consoleLines.some((line) => line.includes(SECRET)), `${tag} ${when}: the console holds the key`);
  };
  try {
    await page.goto(`https://${HOST}/`);
    await page.locator(".toolbar-nav .catchup-nav").first().click();
    await page.locator(".home-view .home-panel, .home-view [data-project-row]").first().waitFor({ timeout: 20_000 });
    if (old) {
      await page.waitForTimeout(800);
      assert.equal(await page.locator(".home-view [data-bg-widget]").count(), 0);
      // Nothing put on show, Home has no My widgets column (R-70), as before widgets; its projects are drawn.
      assert.equal(await page.locator(".home-view .home-widget-column").count(), 0, `${tag}: no column of widgets Core lacks`);
      assert.ok(await page.locator(".home-view .home-panel, .home-view [data-project-row]").count(), `${tag}: Home's projects drawn`);
      // Asked once each, and not again: an older Core is not asked in a loop.
      assert.deepEqual(requests.filter((q) => /^\/api\/widget/.test(q.path)).map((q) => `${q.method} ${q.path}`).sort(),
        ["GET /api/widget-keys", "GET /api/widgets"], `${tag}: the widget routes asked once`);
      assert.equal(await sideways(), 0);
      await shot("home");
      check(`${tag}: an older Core without widget routes leaves Home as it was`);
      return;
    }
    await page.waitForFunction(() => document.querySelectorAll(".home-view [data-bg-widget]").length === 6, null, { timeout: 15_000 });
    const column = page.locator(".home-widget-column");
    // Each card as Home shows it.
    assert.match(await card("weather").innerText(), /6\.5/);
    assert.equal(await card("weather").locator(".home-bg-line .recharts-wrapper, .home-bg-line svg").count() > 0, true, `${tag}: weather draws its history`);
    assert.match(await card("usage").innerText(), new RegExp(w.usage.replace(/[()·]/g, ".")));
    assert.match(await card("harbour").innerText(), new RegExp(w.expired.replace(/[()（）]/g, ".")));
    assert.ok((await card("pollen").innerText()).includes(w.authPaused), `${tag}: the refused key, said`);
    assert.equal(await card("commute").getAttribute("data-state"), "draft");
    assert.equal(await card("commute").locator(".home-bg-data").count(), 0, `${tag}: a draft shows no data`);
    const sizes = await page.locator(".home-widget-slot[data-widget^='bg:']").evaluateAll((list) => Object.fromEntries(list.map((s) => [s.dataset.widget, s.dataset.widgetSize])));
    assert.deepEqual(sizes, { "bg:usage": "wide", "bg:weather": "small", "bg:price": "wide", "bg:harbour": "small", "bg:pollen": "small", "bg:commute": "small" });
    assert.deepEqual(await fits(".home-widget-column"), [], `${tag}: nothing in My widgets wider than its box`);
    assert.equal(await sideways(), 0, `${tag}: Home doesn't scroll sideways`);
    if (phone) assert.deepEqual(await short(".home-widget-column .home-bg-widget"), [], `${tag}: the cards' targets are 40 px`);
    await column.scrollIntoViewIfNeeded();
    await shot("home");
    if (phone) {
      // Home scrolls inside its own pane: the whole column, in a viewport as tall as it, then the phone's again.
      const tall = Math.ceil(await column.evaluate((el) => el.scrollHeight)) + height;
      await page.setViewportSize({ width, height: Math.min(tall, 6000) });
      await column.scrollIntoViewIfNeeded();
      await shot("widgets", column);
      await page.setViewportSize({ width, height });
    }
    check(`${tag}: usage, weather and price cards, a draft, an expired and a paused one`, { sizes });

    // No polling: nothing read again while nothing changed.
    const reads = requests.filter((q) => q.path === "/api/widgets").length;
    await page.waitForTimeout(2500);
    assert.equal(requests.filter((q) => q.path === "/api/widgets").length, reads, `${tag}: no polling of the widgets`);
    assert.ok(!requests.some((q) => q.method !== "GET" && /widget/.test(q.path)), `${tag}: nothing written without the user`);
    check(`${tag}: the page reads the widgets once and asks no source`);

    // The keyboard: More opens, Escape closes it back on its button; Refresh now goes by Enter.
    if (!phone) {
      const more = card("weather").getByRole("button", { name: w.more });
      await more.focus();
      await page.keyboard.press("Enter");
      await card("weather").locator(".home-summary-more-list").getByRole("button", { name: w.pause }).waitFor();
      await page.keyboard.press("Escape");
      assert.equal(await more.evaluate((el) => document.activeElement === el), true, `${tag}: Escape gives focus back to More`);
      await card("weather").locator(".home-bg-refresh").focus();
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => document.querySelector('[data-bg-widget="weather"] .home-bg-note'), null, { timeout: 5000 });
      assert.ok(report.writes.some((x) => x.tag === tag && x.path === "/api/widgets/weather/refresh"));
      check(`${tag}: More and Refresh now by keyboard`);
    }

    // A draft: its review, one trial, and enabling that version.
    await card("commute").scrollIntoViewIfNeeded();
    await press(card("commute").getByRole("button", { name: w.review, exact: true }));
    await dialog.locator(".home-bg-facts").waitFor();
    assert.equal(await described(), w.intro, `${tag}: a version both read: the usual steps under the title`);
    assert.deepEqual(await fits(".home-bg-review"), [], `${tag}: the review fits`);
    if (phone) assert.deepEqual(await short(".home-bg-review .modal-actions"), [], `${tag}: the review's buttons are 40 px`);
    assert.equal(await dialog.getByRole("button", { name: w.enable }).isDisabled(), true, `${tag}: no enable before a trial`);
    await shot("review");
    await press(dialog.getByRole("button", { name: w.tryOnce }));
    await dialog.locator(".home-bg-trial-view").waitFor();
    await page.waitForFunction((label) => [...document.querySelectorAll(".home-bg-review button")].some((b) => b.textContent.trim() === label && !b.disabled), w.enable);
    if (!phone) assert.equal(await page.evaluate((label) => document.activeElement?.textContent.trim() === label, w.enable), true, `${tag}: focus moves to Enable after a good trial`);
    await dialog.locator(".home-bg-trial").scrollIntoViewIfNeeded();
    await shot("trial");
    await press(dialog.getByRole("button", { name: w.enable }));
    await dialog.waitFor({ state: "detached" });
    await page.waitForFunction(() => document.querySelector('[data-bg-widget="commute"]')?.dataset.state === "active");
    const enabled = report.writes.filter((x) => x.tag === tag && x.path === "/api/widgets/commute/enable");
    assert.equal(enabled.length, 1);
    assert.deepEqual(Object.keys(enabled[0].body).sort(), ["account", "hash", "targets", "version"]);
    assert.deepEqual(enabled[0].body.targets, [WEATHER]);
    check(`${tag}: a draft tried once and enabled as offered`, { enable: enabled[0].body });

    // Organize: a background widget moved by keyboard, its size from its definition.
    const open = page.locator(".home-widget-organize, .home-widgets-open").first();
    await open.scrollIntoViewIfNeeded();
    await press(open);
    const organize = page.locator(".home-organize");
    await organize.waitFor();
    const order = () => page.locator(".home-widget-grid .home-widget-slot").evaluateAll((list) => list.map((s) => s.dataset.widget));
    const before = await order();
    const up = organize.getByRole("button", { name: w.moveUp });
    if (phone) await up.tap(); else { await up.focus(); await page.keyboard.press("Enter"); }
    await page.waitForFunction((was) => JSON.stringify([...document.querySelectorAll(".home-widget-grid .home-widget-slot")].map((s) => s.dataset.widget)) !== was, JSON.stringify(before));
    const after = await order();
    assert.equal(after.indexOf("bg:pollen"), before.indexOf("bg:pollen") - 1, `${tag}: Pollen moved up one`);
    await shot("organize");
    await press(organize.getByRole("button", { name: w.done }));
    check(`${tag}: a background widget organized like any other`, { before, after });

    // Settings → Home → Home widgets: a key replaced, written only.
    await page.locator(".workspace-settings").first().click();
    const settings = page.locator(".modal.settings-modal");
    await settings.locator(".settings-center").waitFor({ timeout: 10_000 });
    if (phone) {
      const back = settings.locator(".settings-back");
      if (await back.count()) await press(back);
    }
    await press(settings.locator("#settings-tab-home"));
    const section = settings.locator(".widget-settings");
    await section.locator(".widget-limits").waitFor({ timeout: 10_000 });
    const row = section.locator('.widget-key-row[data-slot="prices-demo"]');
    await row.scrollIntoViewIfNeeded();
    await press(row.getByRole("button", { name: w.replace, exact: true }));
    await row.locator('input[type="password"]').fill(SECRET);
    await press(row.locator('button[type="submit"]'));
    await section.getByText(w.saved).waitFor();
    assert.deepEqual(await fits(".widget-settings"), [], `${tag}: Settings → Home widgets fits`);
    if (phone) assert.deepEqual(await short(".widget-settings .widget-keys"), [], `${tag}: the key rows' targets are 40 px`);
    await clean("after a key is written");
    await row.scrollIntoViewIfNeeded();
    await shot("settings");
    await section.locator(".widget-limits").scrollIntoViewIfNeeded();
    await shot("settings-limits");
    assert.ok(!report.writes.some((x) => x.tag === tag && /\/(resume|enable)$/.test(x.path) && x.path !== "/api/widgets/commute/enable"), `${tag}: a key resumed nothing`);
    check(`${tag}: Settings → Home widgets writes a key once and resumes nothing`);

    // A usage group confirmed, then other accounts under the same scopes, names and count: the confirmation is cleared
    // and asked for again, Enable sends nothing until then, and once only after (lead comment 15790).
    core.draft("usage", usageSpec({ intervalMinutes: 10 }), { author: "agent-1" });
    await page.goto(`https://${HOST}/`);
    await page.locator(".toolbar-nav .catchup-nav").first().click();
    const waiting = card("usage").getByRole("button", { name: w.reviewV2, exact: true });
    await waiting.waitFor({ timeout: 20_000 });
    await waiting.scrollIntoViewIfNeeded();
    await press(waiting);
    await dialog.locator(".home-bg-accounts").waitFor();
    const group = dialog.locator(".home-bg-group input");
    await group.check();
    core.state.usage.accounts = core.state.usage.accounts.map((a) => ({ ...a, account: `${a.account}-again` }));
    await press(dialog.getByRole("button", { name: w.tryOnce }));
    await dialog.getByText(w.recheck).waitFor({ timeout: 10_000 });
    await dialog.locator(".home-bg-trial-view").waitFor();
    assert.equal(await group.isChecked(), false, `${tag}: the confirmation of the accounts before is cleared`);
    const enableV2 = dialog.getByRole("button", { name: w.enableV2 });
    assert.equal(await enableV2.isDisabled(), true, `${tag}: no enable before the group is confirmed again`);
    assert.ok(!(await dialog.innerText()).includes("fp-"), `${tag}: no account's own name shown`);
    assert.deepEqual(await fits(".home-bg-review"), [], `${tag}: the review fits with the notice`);
    await dialog.locator(".home-bg-accounts").scrollIntoViewIfNeeded();
    await shot("recheck");
    const usageEnables = () => report.writes.filter((x) => x.tag === tag && x.path === "/api/widgets/usage/enable");
    assert.equal(usageEnables().length, 0, `${tag}: nothing enabled before the group is confirmed again`);
    await group.check();
    await press(enableV2);
    await dialog.waitFor({ state: "detached" });
    const granted = core.state.usage.accounts.map((a) => a.account).sort().join(",");
    assert.deepEqual(usageEnables().map((x) => [x.body.version, x.body.account]), [[2, granted]], `${tag}: one enable, of the group confirmed`);
    check(`${tag}: a usage group confirmed for other accounts is confirmed again, then enabled once as shown`, { enable: usageEnables()[0].body });

    // W0 (design r2 §6.5–6.6, 2-0w): a draft of a later format, and a widget a newer Core enabled with one before a
    // rollback, which this Core paused at its first run.
    core.draft("city", chainSpec({ title: "Weather by city" }), { author: "agent-1" });
    core.draft("tide", weatherSpec({ title: "Tide" }), { author: "agent-1", createdAt: Date.now() - 86_400_000 });
    const tideOffer = core.handle("GET", "/widgets/tide/versions/1").body.offer;
    core.handle("POST", "/widgets/tide/enable", { version: 1, hash: tideOffer.hash, targets: tideOffer.targets, account: tideOffer.account });
    core.run(core.state.widgets.get("tide"));
    core.draft("tide", chainSpec({ title: "Tide" }), { author: "agent-1" });
    core.run(core.enabledByNewer("tide", 2));
    const sourceReads = core.state.reads.length;
    const triedOrEnabled = () => report.writes.filter((x) => x.tag === tag && /\/(trial|enable)$/.test(x.path) && /\/(city|tide)\//.test(x.path));
    await page.goto(`https://${HOST}/`);
    await page.locator(".toolbar-nav .catchup-nav").first().click();
    await card("city").waitFor({ timeout: 20_000 });
    await card("tide").waitFor();
    const tide = card("tide");
    assert.equal(await tide.getAttribute("data-state"), "paused");
    assert.ok((await tide.innerText()).includes(w.pausedLater), `${tag}: the pause of a later format, said`);
    assert.equal(await tide.locator(".home-bg-data").count(), 1, `${tag}: its last data stays`);
    assert.equal(await tide.getByRole("button", { name: w.resume, exact: true }).count(), 0, `${tag}: no Resume Core would refuse`);
    assert.deepEqual(await fits(".home-widget-column"), [], `${tag}: nothing in My widgets wider than its box, with them`);
    await tide.scrollIntoViewIfNeeded();
    await shot("later-card", tide);
    const reviewCity = card("city").getByRole("button", { name: w.review, exact: true });
    await reviewCity.scrollIntoViewIfNeeded();
    if (phone) await reviewCity.tap();
    else { await reviewCity.focus(); await page.keyboard.press("Enter"); }
    const formatNotice = dialog.locator(".home-bg-format");
    await formatNotice.waitFor();
    assert.equal(await formatNotice.getAttribute("data-side"), "core");
    assert.ok((await formatNotice.innerText()).includes(w.coreBehind), `${tag}: Core said to be behind`);
    assert.equal(await described(), w.introCore, `${tag}: under the title, only what can be done here`);
    const tryCity = dialog.getByRole("button", { name: w.tryOnce });
    const enableCity = dialog.getByRole("button", { name: w.enable });
    assert.equal(await tryCity.isDisabled(), true);
    assert.equal(await enableCity.isDisabled(), true);
    assert.equal(await dialog.locator(".home-bg-facts").count(), 0, `${tag}: nothing read from it as if known`);
    assert.deepEqual(await fits(".home-bg-review"), [], `${tag}: the later-format review fits`);
    if (phone) assert.deepEqual(await short(".home-bg-review .modal-actions"), [], `${tag}: its buttons are 40 px`);
    await shot("format-core");
    // Pressed every way a user can: a forced click or tap on each, and the keyboard through the whole dialog.
    for (const button of [tryCity, enableCity]) {
      if (phone) await button.tap({ force: true }); else await button.click({ force: true });
    }
    let reached = [];
    if (!phone) reached = await keysGoNowhere(tryCity, enableCity, reviewCity, "city");
    else {
      await page.waitForTimeout(200);
      await press(dialog.locator(".modal-actions").getByRole("button", { name: lang === "zh" ? "关闭" : "Close", exact: true }));
      await dialog.waitFor({ state: "detached" });
    }
    await page.waitForTimeout(200);
    assert.deepEqual(triedOrEnabled(), [], `${tag}: no trial or enable of a later format`);
    assert.equal(core.state.reads.length, sourceReads, `${tag}: no source read`);
    check(`${tag}: a later format on this Core: Core said to be behind, nothing tried or enabled by click, tap or key; its paused card keeps its data`,
      { tabbed: reached });

    // 2-1w: the Core PR 2-1 merged reads spec 2 and names it in its capabilities. The draft is reviewed step by step,
    // tried once and enabled with its trial's ID; the widget paused for its format is resumed by the user.
    core.state.specs = [1, 2];
    await page.goto(`https://${HOST}/`);
    await page.locator(".toolbar-nav .catchup-nav").first().click();
    await card("tide").waitFor({ timeout: 20_000 });
    const resumeTide = card("tide").getByRole("button", { name: w.resume, exact: true });
    await resumeTide.waitFor({ timeout: 10_000 });
    assert.ok((await card("tide").innerText()).includes(w.laterReads), `${tag}: the pause no longer holds, said`);
    await page.waitForTimeout(300);
    assert.ok(!report.writes.some((x) => x.tag === tag && x.path === "/api/widgets/tide/resume"), `${tag}: not resumed by itself`);
    await card("tide").scrollIntoViewIfNeeded();
    await shot("later-resume", card("tide"));
    await press(resumeTide);
    await page.waitForFunction(() => document.querySelector('[data-bg-widget="tide"]')?.dataset.state === "active", null, { timeout: 10_000 });
    assert.equal(report.writes.filter((x) => x.tag === tag && x.path === "/api/widgets/tide/resume").length, 1, `${tag}: resumed once, by the user`);
    check(`${tag}: a widget paused for a format Core couldn't read is resumed by the user once Core reads it`);

    const reviewChain = card("city").getByRole("button", { name: w.review, exact: true });
    await reviewChain.scrollIntoViewIfNeeded();
    if (phone) await reviewChain.tap();
    else { await reviewChain.focus(); await page.keyboard.press("Enter"); }
    await dialog.locator(".home-bg-steps").waitFor();
    assert.equal(await dialog.locator(".home-bg-format").count(), 0, `${tag}: a chain this page and Core read`);
    assert.equal(await described(), w.intro);
    const chainText = await dialog.innerText();
    for (const line of [w.stepGeo, w.stepSource, w.requests]) assert.ok(chainText.includes(line), `${tag}: the review shows “${line}”`);
    const tryChain = dialog.getByRole("button", { name: w.tryChain, exact: true });
    const enableChain = dialog.getByRole("button", { name: w.enableChain, exact: true });
    assert.equal(await enableChain.isDisabled(), true, `${tag}: no enable before a trial`);
    assert.deepEqual(await fits(".home-bg-review"), [], `${tag}: the chain's review fits`);
    if (phone) assert.deepEqual(await short(".home-bg-review .modal-actions"), [], `${tag}: its buttons are 40 px`);
    // Its Chinese in a face that has it; its names and values as code, the words around them not.
    assert.deepEqual(await hanWithoutFace(".home-bg-review"), [], `${tag}: no Chinese in a face without it`);
    assert.deepEqual(await dialog.locator(".home-bg-step-sends code").evaluateAll((els) => els.map((el) => el.textContent).filter((t) => /[\u3000-\u9fff]/.test(t))), [],
      `${tag}: the words of a step's lines are not code`);
    await dialog.locator(".home-bg-steps").scrollIntoViewIfNeeded();
    await shot("chain-review");
    await shot("chain-steps", dialog.locator(".home-bg-steps"));
    // Try once reached as the user reaches it (Tab on a desktop, scrolled to on a phone), and seen there.
    if (phone) await tryChain.scrollIntoViewIfNeeded();
    else {
      await dialog.locator(".modal-heading").click({ position: { x: 4, y: 4 } });
      let reached = false;
      for (let i = 0; i < 60 && !reached; i++) {
        await page.keyboard.press("Tab");
        reached = await tryChain.evaluate((el) => document.activeElement === el);
      }
      assert.ok(reached, `${tag}: Tab reaches Try once`);
    }
    const trySeen = await seenAt(tryChain);
    assert.ok(trySeen.seen, `${tag}: Try once seen where it is reached ${JSON.stringify(trySeen)}`);
    await shot("chain-try-reached");
    if (phone) await enableChain.tap({ force: true }); else await enableChain.click({ force: true });
    await page.waitForTimeout(200);
    const cityWrites = () => report.writes.filter((x) => x.tag === tag && /\/api\/widgets\/city\/(versions\/1\/trial|enable)$/.test(x.path));
    assert.deepEqual(cityWrites(), [], `${tag}: a disabled Enable, pressed, sends nothing`);
    const readsBefore = core.state.reads.length;
    if (phone) await tryChain.tap();
    else { await tryChain.focus(); await page.keyboard.press("Enter"); }
    await dialog.locator(".home-bg-trial-view").waitFor();
    await page.waitForFunction((label) => [...document.querySelectorAll(".home-bg-review button")].some((b) => b.textContent.trim() === label && !b.disabled), w.enableChain);
    assert.ok((await dialog.innerText()).includes(w.kept), `${tag}: what the first step kept, shown`);
    assert.equal(core.state.reads.length - readsBefore, 2, `${tag}: the trial's two requests, once`);
    if (!phone) assert.equal(await enableChain.evaluate((el) => document.activeElement === el), true, `${tag}: focus moves to Enable`);
    if (phone) await enableChain.scrollIntoViewIfNeeded();
    const enableSeen = await seenAt(enableChain);
    assert.ok(enableSeen.seen, `${tag}: Enable seen where focus or the finger finds it ${JSON.stringify(enableSeen)}`);
    assert.deepEqual(await hanWithoutFace(".home-bg-review"), [], `${tag}: no Chinese in a face without it, tried`);
    await dialog.locator(".home-bg-trial").scrollIntoViewIfNeeded();
    await shot("chain-trial");
    if (phone) await enableChain.tap(); else await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "detached" });
    await page.waitForFunction(() => document.querySelector('[data-bg-widget="city"]')?.dataset.state === "active", null, { timeout: 10_000 });
    const [trialSent, enableSent, ...more] = cityWrites();
    assert.deepEqual(more, [], `${tag}: one trial and one enable`);
    assert.deepEqual(Object.keys(trialSent.body).sort(), ["account", "flowDigest", "hash", "targets"], `${tag}: the trial names the offer shown`);
    assert.deepEqual(Object.keys(enableSent.body).sort(), ["account", "flowDigest", "hash", "targets", "trialId", "version"]);
    assert.equal(enableSent.body.flowDigest, trialSent.body.flowDigest);
    check(`${tag}: a chain reviewed step by step, tried once and enabled with its trial, by ${phone ? "tap" : "keyboard"}`,
      { trial: trialSent.body, enable: { ...enableSent.body, trialId: "(Core's)" } });

    // A later version beside it, with Chinese where a definition may have it (a city sent, its title): the step lines'
    // values as code, its changes and the whole definition's lines, each in a face that has the Chinese.
    core.draft("city", chainSpec({ title: "按城市的天气", inputs: { city: { type: "text", value: "柏林", maxLength: 64 } } }), { author: "agent-2" });
    await page.goto(`https://${HOST}/`);
    await page.locator(".toolbar-nav .catchup-nav").first().click();
    const reviewLater = card("city").getByRole("button", { name: w.review2, exact: true });
    await reviewLater.waitFor({ timeout: 20_000 });
    await reviewLater.scrollIntoViewIfNeeded();
    await press(reviewLater);
    const laterDiff = dialog.locator(".home-bg-diff");
    await laterDiff.waitFor({ timeout: 10_000 });
    assert.ok((await dialog.locator(".home-bg-chain-diff").innerText()).includes("柏林"), `${tag}: the value sent, changed`);
    assert.ok((await dialog.locator(".home-bg-step-sends code").allInnerTexts()).includes("柏林"), `${tag}: a Chinese value as code`);
    assert.ok((await laterDiff.locator("pre").innerText()).includes("按城市的天气"), `${tag}: the whole definition's lines, Chinese in them`);
    assert.deepEqual(await hanWithoutFace(".home-bg-review"), [], `${tag}: a later chain's Chinese, in code, its changes and its lines, in a face that has it`);
    assert.deepEqual(await fits(".home-bg-review"), [], `${tag}: that review fits`);
    await dialog.locator(".home-bg-steps").scrollIntoViewIfNeeded();
    await shot("chain-later-steps", dialog.locator(".home-bg-steps"));
    await laterDiff.scrollIntoViewIfNeeded();
    // The definition's own lines scrolled to its first added one, so the Chinese in them is in the picture.
    await laterDiff.locator("pre .is-add").first().evaluate((line) => { const pre = line.closest("pre"); pre.scrollTop = line.offsetTop - pre.offsetTop - 40; });
    await shot("chain-later-diff", laterDiff);
    await press(dialog.getByRole("button", { name: w.keep1, exact: true }));
    await dialog.waitFor({ state: "detached" });
    assert.deepEqual(report.writes.filter((x) => x.tag === tag && /\/api\/widgets\/city\/(versions\/2\/trial|enable)$/.test(x.path)).length, 1,
      `${tag}: only version 1's enable: nothing tried or enabled for version 2 by itself`);
    check(`${tag}: a later chain's Chinese values, changes and definition lines drawn in a face that has them`);

    // Settings: the chain's run limits, a group of their own.
    await page.locator(".workspace-settings").first().click();
    const runSettings = page.locator(".modal.settings-modal");
    await runSettings.locator(".settings-center").waitFor({ timeout: 10_000 });
    if (phone) {
      const back = runSettings.locator(".settings-back");
      if (await back.count()) await press(back);
    }
    await press(runSettings.locator("#settings-tab-home"));
    const runGroup = runSettings.locator(".widget-run-limits");
    await runGroup.waitFor({ timeout: 10_000 });
    assert.ok((await runGroup.innerText()).includes(w.runLimits));
    assert.deepEqual(await fits(".widget-settings"), [], `${tag}: Settings → Home widgets fits with the run limits`);
    await runGroup.scrollIntoViewIfNeeded();
    await shot("settings-run-limits");
    assert.ok(!report.writes.some((x) => x.tag === tag && /run-limits/.test(x.path)), `${tag}: nothing saved by opening them`);
    assert.deepEqual(await hanWithoutFace(".widget-run-limits"), [], `${tag}: the run limits' Chinese in a face that has it`);
    check(`${tag}: Settings shows a chain's run limits as their own group`);

    // Changed here while changed elsewhere: Save (the page's bar) says why in view, above the bar, as an alert; the
    // user's change stays to save again, and nothing is saved by itself.
    const maxSteps = runGroup.locator('input[name="widget-run-maxSteps"]');
    await maxSteps.focus();
    await page.keyboard.press("ArrowRight");
    const elsewhere = core.handle("GET", "/widgets/run-limits").body;
    core.handle("PUT", "/widgets/run-limits", { ...elsewhere, runTimeoutSeconds: 60 });
    const saveBar = runSettings.locator(".settings-savebar:not([hidden])");
    await saveBar.waitFor({ state: "visible", timeout: 10_000 });
    const putsBefore = report.writes.filter((x) => x.tag === tag && x.path === "/api/widgets/run-limits").length;
    await press(saveBar.getByRole("button", { name: w.save, exact: true }));
    const runSaid = runGroup.locator(".widget-run-error");
    await runSaid.waitFor({ timeout: 10_000 });
    await page.waitForTimeout(400);
    assert.equal(await runSaid.innerText(), w.conflict);
    assert.equal(await runSaid.getAttribute("role"), "alert");
    const where = await runSaid.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const bar = [...document.querySelectorAll(".settings-savebar:not([hidden])")].find((b) => b.parentElement?.contains(el))?.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + Math.min(24, r.width / 2), r.top + r.height / 2);
      const group = el.closest(".widget-run-limits")?.getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), barTop: bar ? Math.round(bar.top) : null, innerHeight, onTop: !!hit && (hit === el || el.contains(hit)),
        inset: group ? [Math.round(r.left - group.left), Math.round(group.right - r.right)] : null };
    });
    assert.ok(where.onTop && where.top >= 0 && where.barTop !== null && where.bottom <= where.barTop, `${tag}: the reason in view, above the save bar ${JSON.stringify(where)}`);
    assert.ok(where.inset && where.inset.every((x) => x >= 12), `${tag}: the reason inset like the group's rows ${JSON.stringify(where)}`);
    await shot("settings-run-conflict");
    assert.equal(report.writes.filter((x) => x.tag === tag && x.path === "/api/widgets/run-limits").length, putsBefore + 1, `${tag}: one save, none by itself`);
    await press(saveBar.getByRole("button", { name: w.save, exact: true }));
    await page.waitForFunction(() => !document.querySelector(".widget-run-limits .widget-run-error"), null, { timeout: 10_000 });
    const runPuts = report.writes.filter((x) => x.tag === tag && x.path === "/api/widgets/run-limits");
    assert.equal(runPuts.length, putsBefore + 2);
    const resaved = runPuts.at(-1).body;
    assert.equal(resaved.maxSteps, elsewhere.maxSteps + 1, `${tag}: the user's change saved`);
    assert.equal(resaved.runTimeoutSeconds, 60, `${tag}: the change made elsewhere kept`);
    check(`${tag}: a run-limit save Core refused says why in view, above the save bar, and keeps the user's change to save again`,
      { where, resaved });

    // A spec 2 usage version on a Core whose quota reader hasn't read the accounts (a fresh Core): the review says why
    // and checks again in place; once the status bar's read finds the accounts read, it reads the version once more,
    // and the user tries it, confirms the accounts and enables it. Nothing of it by itself.
    core.state.usage.read = false;
    core.draft("quota2", usageSpec({ spec: 2, title: "Usage, read in steps", source: { type: "quota", show: ["claude"] } }), { author: "agent-1" });
    await page.goto(`https://${HOST}/`);
    await page.locator(".toolbar-nav .catchup-nav").first().click();
    await card("quota2").waitFor({ timeout: 20_000 });
    await card("quota2").scrollIntoViewIfNeeded();
    const reviewQuota = card("quota2").getByRole("button", { name: w.review, exact: true });
    if (phone) await reviewQuota.tap();
    else { await reviewQuota.focus(); await page.keyboard.press("Enter"); }
    const unreadBlock = dialog.locator(".home-bg-unread");
    await unreadBlock.waitFor({ timeout: 10_000 });
    const unreadText = await unreadBlock.innerText();
    assert.ok(unreadText.includes(w.unread), `${tag}: why it can't be offered yet`);
    assert.ok(unreadText.includes(w.unreadReading), `${tag}: the reader is reading`);
    assert.equal(await dialog.getByRole("button", { name: w.tryOnce, exact: true }).isDisabled(), true);
    assert.deepEqual(await hanWithoutFace(".home-bg-review"), [], `${tag}: that review's Chinese in a face that has it`);
    assert.deepEqual(await fits(".home-bg-review"), [], `${tag}: that review fits`);
    if (phone) assert.deepEqual(await short(".home-bg-unread"), [], `${tag}: Check again is 40 px`);
    await unreadBlock.scrollIntoViewIfNeeded();
    await shot("quota-unread");
    const quotaReads = () => requests.filter((x) => x.method === "GET" && x.path === "/api/widgets/quota2/versions/1").length;
    const checkAgain = dialog.getByRole("button", { name: w.checkAgain, exact: true });
    const readsBefore2 = quotaReads();
    await press(checkAgain);
    await page.waitForFunction((label) => [...document.querySelectorAll(".home-bg-unread button")].some((b) => b.textContent.trim() === label && !b.disabled), w.checkAgain);
    assert.equal(quotaReads(), readsBefore2 + 1, `${tag}: checked again once`);
    // The reader reads; the status bar reads again while Core said it was reading (5 s), and the review follows.
    core.state.usage.read = true;
    core.state.usage.observedAt = new Date().toISOString();
    await dialog.locator(".home-bg-accounts").waitFor({ timeout: 20_000 });
    assert.equal(await unreadBlock.count(), 0);
    assert.ok(!report.writes.some((x) => x.tag === tag && /\/api\/widgets\/quota2\//.test(x.path)), `${tag}: nothing tried or enabled by itself`);
    const tryQuota = dialog.getByRole("button", { name: w.tryOnce, exact: true });
    await page.waitForFunction((label) => [...document.querySelectorAll(".home-bg-review button")].some((b) => b.textContent.trim() === label && !b.disabled), w.tryOnce);
    await dialog.locator(".home-bg-accounts").scrollIntoViewIfNeeded();
    await shot("quota-offered");
    await press(tryQuota);
    await dialog.locator(".home-bg-trial-view").waitFor({ timeout: 10_000 });
    await press(dialog.locator(".home-bg-group input"));
    const enableQuota = dialog.getByRole("button", { name: w.enableUsage2, exact: true });
    await page.waitForFunction((label) => [...document.querySelectorAll(".home-bg-review button")].some((b) => b.textContent.trim() === label && !b.disabled), w.enableUsage2);
    await press(enableQuota);
    await dialog.waitFor({ state: "detached" });
    const quotaWrites = report.writes.filter((x) => x.tag === tag && /\/api\/widgets\/quota2\//.test(x.path));
    assert.deepEqual(quotaWrites.map((x) => x.path), ["/api/widgets/quota2/versions/1/trial", "/api/widgets/quota2/enable"], `${tag}: one trial, one enable, by the user`);
    assert.deepEqual(Object.keys(quotaWrites[1].body).sort(), ["account", "flowDigest", "hash", "targets", "trialId", "version"]);
    const allowanceReads = requests.filter((x) => x.path === "/api/routing/allowances");
    assert.ok(allowanceReads.length > 0 && allowanceReads.every((x) => x.method === "GET" && x.search === ""),
      `${tag}: only the status bar's plain reads of the allowances, none that reads 1Password ${JSON.stringify(allowanceReads.map((x) => x.search))}`);
    check(`${tag}: a spec 2 usage version the quota reader hadn't read: said, checked again in place, then tried and enabled by the user`,
      { versionReads: quotaReads(), checkedByHand: 1 });

    // A format past this page's on a newer Core still, as a page opened before it was updated sees it: refresh the page.
    core.state.specs = [1, 2, 3, 4];
    core.draft("nova", chainSpec({ spec: 4, title: "Nova" }), { author: "agent-1" });
    await page.goto(`https://${HOST}/`);
    await page.locator(".toolbar-nav .catchup-nav").first().click();
    await card("nova").waitFor({ timeout: 20_000 });
    await card("nova").scrollIntoViewIfNeeded();
    const reviewNewer = card("nova").getByRole("button", { name: w.review, exact: true });
    if (phone) await reviewNewer.tap();
    else { await reviewNewer.focus(); await page.keyboard.press("Enter"); }
    await dialog.locator('.home-bg-format[data-side="page"]').waitFor();
    const pageNotice = await dialog.locator(".home-bg-format").innerText();
    assert.ok(pageNotice.includes(w.pageBehind), `${tag}: the page said to be behind`);
    assert.ok(!pageNotice.includes(w.updateCore) && !pageNotice.includes("Agent"), `${tag}: only a refresh asked for`);
    assert.equal(await described(), w.introPage, `${tag}: under the title, only what can be done here`);
    const tryNewer = dialog.getByRole("button", { name: w.tryOnce });
    const enableNewer = dialog.getByRole("button", { name: w.enable });
    assert.equal(await tryNewer.isDisabled(), true);
    assert.equal(await enableNewer.isDisabled(), true);
    assert.deepEqual(await fits(".home-bg-review"), [], `${tag}: that review fits`);
    await shot("format-page");
    for (const button of [tryNewer, enableNewer]) {
      if (phone) await button.tap({ force: true }); else await button.click({ force: true });
    }
    if (!phone) await keysGoNowhere(tryNewer, enableNewer, reviewNewer, "nova");
    await page.waitForTimeout(200);
    assert.ok(!report.writes.some((x) => x.tag === tag && /\/api\/widgets\/nova\//.test(x.path)), `${tag}: no trial or enable on a newer Core either`);
    check(`${tag}: a later format on a newer Core: the page said to be behind, nothing tried or enabled by click, tap or key`);
  } catch (error) {
    report.errors.push(`${tag}: ${error.stack ?? error}`);
    await shot("failure").catch(() => {});
  } finally {
    await context.close();
  }
}

try {
  for (const viewport of [
    { width: 1440, height: 900, theme: "light", lang: "en" },
    { width: 1440, height: 900, theme: "dark", lang: "zh" },
    { width: 390, height: 844, theme: "light", lang: "zh" },
    { width: 390, height: 844, theme: "dark", lang: "en" },
    { width: 1440, height: 900, theme: "light", lang: "en", old: true },
  ]) await run(viewport);
} finally {
  await browser.close();
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
}
if (report.errors.length || report.unexpected.length) {
  console.error(JSON.stringify({ errors: report.errors, unexpected: report.unexpected }, null, 2));
  process.exit(1);
}
console.log(`OK ${report.checks.length} checks, ${report.screenshots.length} screenshots`);
