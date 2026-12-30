// R-130 (YN-309): Home's weather widget in Chromium, on a production build, with a stand-in Core that reads spec 3
// answering the widget routes as core/src/widgets/routes.rs does (widget-core-fake.mjs, weather-fixtures.mjs: no Core,
// no request to Open-Meteo, synthetic places only). A card of three places and one with none yet, at 1440 light
// English, 1440 dark Chinese, 390 light Chinese and 390 dark English (touch): each of the five views drawn and in its
// box, the carousel swiped and kept in step with its tabs, places switched by key or tap, the words on each view's
// colours at 4.5:1 or more, a phone's targets 40 px, the places panel with a search, and the empty card's search.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/weather-widget-check.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { idleJobsBudget, noCiRuns, noJobs, noLiveJobs, noReviews, unmanagedUpdates } from "./browser-fixtures.mjs";
import { forecastSpec, widgetCore } from "./widget-core-fake.mjs";
import { EASTVALE, NORTHPORT, SHOWERY, SOUTHBAY, enabledWeather, forecastSource } from "./weather-fixtures.mjs";

assert.ok(process.env.YUZUNO_UI_DIST, "Use an isolated build");
const dist = resolve(process.env.YUZUNO_UI_DIST);
assert.notEqual(dist, resolve("dist"));
assert.ok(process.env.YUZUNO_BROWSER_OUTPUT, "Give an output directory");
const output = resolve(process.env.YUZUNO_BROWSER_OUTPUT);
await mkdir(output, { recursive: true });
const report = { task: "YN-309", checks: [], screenshots: [], writes: [], unexpected: [], fallback: [], errors: [], contrast: [] };
const check = (name, extra = {}) => { report.checks.push({ name, ...extra }); console.log(`PASS ${name}`); };
const HOST = "yuzuno-weather.test";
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

/** Three places, the showery one the default, and a widget with none yet. */
function seeded() {
  const core = forecastSource(widgetCore({ specs: [1, 2, 3] }), { northport: SHOWERY, southbay: { current: { weather_code: 0, temperature_2m: 27.4 } } });
  enabledWeather(core, "wx", [NORTHPORT, SOUTHBAY, EASTVALE], forecastSpec([NORTHPORT, SOUTHBAY, EASTVALE], { title: "Weather" }));
  core.handle("PUT", "/widgets/wx/weather/default", { place: "northport" });
  core.draft("wx-new", forecastSpec([], { title: "Travel weather" }));
  core.forecasts = 0;
  return core;
}
const words = {
  en: { views: ["Now", "24 h", "7 days", "Precip", "Details"], manage: "Manage the cities of Weather", search: "Search", close: "Close" },
  zh: { views: ["现在", "24 小时", "7 天", "降水", "详情"], manage: "管理「Weather」的城市", search: "搜索", close: "关闭" },
};
const VIEWS = ["now", "hours", "days", "precip", "more"];

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });

async function run({ width, height, theme, lang }) {
  const phone = width < 600;
  const tag = `${width}-${theme}-${lang}`;
  const w = words[lang];
  const core = seeded();
  const context = await browser.newContext({ viewport: { width, height }, locale: lang === "zh" ? "zh-CN" : "en-US", timezoneId: "Asia/Shanghai",
    reducedMotion: "reduce", colorScheme: theme, ...(phone ? { hasTouch: true, isMobile: true, deviceScaleFactor: 2 } : {}) });
  await context.addInitScript(({ theme, lang }) => {
    window.EventSource = class { close() {} };
    localStorage.setItem("yuzuno.appearance", JSON.stringify({ theme, agentOrder: "list" }));
    localStorage.setItem("yuzuno.language", JSON.stringify({ language: lang === "zh" ? "zh-Hans" : "en" }));
    localStorage.setItem("yuzuno.time", JSON.stringify({ clock: "h24", timeZone: null }));
  }, { theme, lang });
  await context.route("**/*", async (r) => {
    const request = r.request(), url = new URL(request.url()), method = request.method(), path = url.pathname;
    if (url.hostname !== HOST) { report.unexpected.push(`${tag} ${request.url()}`); return r.abort(); }
    const raw = request.postData() ?? "";
    const body = raw ? JSON.parse(raw) : undefined;
    if (method !== "GET") report.writes.push({ tag, method, path, body });
    const json = (value, status = 200) => r.fulfill({ status, json: value });
    if (/^\/api\/(widget(s|-keys)|routing\/allowances)\b/.test(path)) {
      const answer = core.handle(method, path.slice(4), body);
      return answer ? json(answer.body, answer.status) : r.fulfill({ status: 404, contentType: "text/html", body: "<!doctype html>" });
    }
    if (method === "POST" && path === "/api/collaboration/github_repositories") return json({ repositories: [], links: [] });
    if (method !== "GET") return json({ error: "not answered by this fixture" }, 500);
    const fixed = {
      "/api/workspace": { workspace: { id: "ws-weather" }, agents: [agent], projects, runtime: { connected: true }, defaultCwd: "/fixture" },
      "/api/agents/agent-1": { agent, pending: [], messageReceipts: [], artifacts: [], turns: [] }, "/api/agents/agent-1/reading": { handoff: null },
      "/api/home": home(), "/api/machine-load": machineLoad(), "/api/machines": { machines: [] }, "/api/updates": unmanagedUpdates,
      "/api/jobs/budget": idleJobsBudget, "/api/jobs": noJobs, "/api/jobs/live": noLiveJobs, "/api/ci": noCiRuns, "/api/ci/live": noCiRuns,
      "/api/reviews": noReviews, "/api/waits/live": { agents: {} },
      "/api/brief-refreshes": { limits: { version: 1, minHours: 1, maxActive: 10, pauseAfterFailures: 3, ranges: { minHours: [1, 24], maxActive: [1, 50], pauseAfterFailures: [1, 10] } },
        total: { cards: 0, active: 0, weeklyRuns: 0 }, items: [] },
    }[path];
    if (fixed) return json(fixed);
    if (path.startsWith("/api/")) {
      if (!report.fallback.includes(path)) report.fallback.push(path);
      return json({});
    }
    const file = resolve(dist, `.${path === "/" ? "/index.html" : path}`);
    assert.ok(file.startsWith(dist + "/"));
    try { await r.fulfill({ body: await readFile(file), contentType: types[extname(file)] }); } catch { await r.fulfill({ status: 404, body: "" }); }
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => report.errors.push(`${tag}: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error" && !/Failed to load resource/.test(message.text())) report.errors.push(`${tag} console: ${message.text()}`);
  });
  const press = (locator) => (phone ? locator.tap() : locator.click());
  const shot = async (name, target = page) => {
    await page.mouse.move(0, 0);
    const file = join(output, `${tag}-${name}.png`);
    await target.screenshot({ path: file });
    report.screenshots.push({ name: `${tag}-${name}`, sha256: createHash("sha256").update(await readFile(file)).digest("hex") });
  };
  const card = page.locator('.home-view [data-bg-widget="wx"]');
  /** Nothing in `selector` wider than its box (the carousel and the tabs scroll sideways by design). */
  const fits = (selector) => page.evaluate((selector) => [...document.querySelectorAll(selector)].flatMap((el) => [el, ...el.querySelectorAll("*")])
    .filter((el) => el.offsetParent && !["auto", "scroll"].includes(getComputedStyle(el).overflowX) && el.scrollWidth > el.clientWidth + 1
      && !["CODE", "PRE", "svg"].includes(el.tagName) && el.clientWidth > 0 && !el.closest(".sr-only, .wx-pane[inert]"))
    .map((el) => `${el.tagName.toLowerCase()}.${(el.getAttribute("class") ?? "").split(" ")[0]} ${el.scrollWidth}>${el.clientWidth}`), selector);
  const sideways = () => page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - innerWidth));
  /** Every control a finger presses is 40 px tall at least. */
  const short = (selector) => page.evaluate((selector) => [...document.querySelectorAll(`${selector} button, ${selector} input`)]
    .filter((c) => c.offsetParent && !c.closest(".wx-pane[inert]")).map((c) => ({ name: c.getAttribute("aria-label") || c.textContent.trim(), h: Math.round(c.getBoundingClientRect().height) }))
    .filter((c) => c.h < 40), selector);
  /** The contrast of each piece of text in the view shown against the colour under it (WCAG 2.x), the lowest few. */
  const contrast = () => card.evaluate((cardEl) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const g = canvas.getContext("2d", { willReadFrequently: true });
    const rgba = (colour) => {
      g.clearRect(0, 0, 1, 1);
      g.fillStyle = "#000";
      g.fillStyle = colour;
      g.fillRect(0, 0, 1, 1);
      const [r, gg, b, a] = g.getImageData(0, 0, 1, 1).data;
      return [r, gg, b, a / 255];
    };
    const over = (top, bottom) => top.slice(0, 3).map((c, i) => c * top[3] + bottom[i] * (1 - top[3])).concat(1);
    const lum = ([r, gg, b]) => [r, gg, b].map((c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; })
      .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
    const behind = (el) => {
      const layers = [];
      for (let node = el; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        const colour = rgba(style.backgroundColor);
        if (colour[3] > 0) layers.push(colour);
        if (colour[3] >= 1) break;
      }
      return layers.reverse().reduce((under, layer) => over(layer, under), [255, 255, 255, 1]);
    };
    const pane = cardEl.querySelector(".wx-pane:not([inert])");
    const out = [];
    const walker = document.createTreeWalker(pane, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const el = node.parentElement;
      if (!node.textContent.trim() || !el.offsetParent || el.closest(".sr-only")) continue;
      const fg = rgba(getComputedStyle(el).color);
      const bg = behind(el);
      const [a, b] = [lum(over(fg, bg)), lum(bg)].sort((x, y) => y - x);
      out.push({ text: node.textContent.trim().slice(0, 24), cls: el.className, ratio: Math.round(((a + 0.05) / (b + 0.05)) * 100) / 100 });
    }
    return out.sort((x, y) => x.ratio - y.ratio);
  });
  try {
    await page.goto(`https://${HOST}/`);
    await page.locator(".toolbar-nav .catchup-nav").first().click();
    await page.locator(".home-view .home-panel, .home-view [data-project-row]").first().waitFor({ timeout: 20_000 });
    await card.locator(".wx .wx-tab").first().waitFor({ timeout: 15_000 });
    await card.scrollIntoViewIfNeeded();
    // The places, the default first; the big number in °C.
    assert.deepEqual(await card.locator(".wx-tab").evaluateAll((list) => list.map((tab) => tab.dataset.place)), ["northport", "southbay", "eastvale"]);
    assert.match(await card.locator(".wx-pane.is-now .wx-temp").evaluate((el) => el.textContent), /^\d+°C$/);
    assert.equal(await page.locator('.home-widget-slot[data-widget="bg:wx"]').getAttribute("data-widget-size"), "small");
    // Each view, picked from its tab, drawn and in its box, its words readable.
    for (const [i, view] of VIEWS.entries()) {
      await press(card.locator(".wx-view-tab").nth(i));
      await page.waitForFunction((view) => document.querySelector(`.home-view [data-bg-widget="wx"] .wx-pane.is-${view}:not([inert])`), view);
      await page.waitForTimeout(250);
      // In view: the carousel shows the pane its tab picked.
      const shown = await card.evaluate((el, view) => {
        const track = el.querySelector(".wx-track");
        const pane = el.querySelector(`.wx-pane.is-${view}`);
        return Math.abs(pane.getBoundingClientRect().left - track.getBoundingClientRect().left);
      }, view);
      assert.ok(shown < 2, `${tag}: ${view} is the pane shown (${shown} px off)`);
      assert.equal(await card.locator(".wx-view-tab").nth(i).getAttribute("aria-selected"), "true");
      assert.equal(await card.locator(".wx-view-tab").nth(i).innerText(), w.views[i]);
      assert.deepEqual(await fits('.home-view [data-bg-widget="wx"]'), [], `${tag}: ${view} fits`);
      const low = (await contrast()).filter((item) => item.ratio < 4.5);
      report.contrast.push({ tag, view, lowest: (await contrast()).slice(0, 3) });
      assert.deepEqual(low, [], `${tag}: ${view}'s words at 4.5:1 or more`);
      if (phone) assert.deepEqual(await short('.home-view [data-bg-widget="wx"]'), [], `${tag}: ${view}'s targets are 40 px`);
      await shot(`card-${view}`, card);
    }
    check(`${tag}: five views, each drawn in its box, its words at 4.5:1 or more${phone ? ", targets 40 px" : ""}`);
    // The carousel swiped (scrolled as a finger or trackpad would) picks the view under it, and its tab follows.
    await card.locator(".wx-track").evaluate((track) => track.scrollTo({ left: track.clientWidth * 2 + 8 * 2, behavior: "instant" }));
    await page.waitForFunction(() => document.querySelector('.home-view [data-bg-widget="wx"] .wx-view-tab[aria-selected="true"]')?.dataset.view === "2",
      null, { timeout: 3000 });
    assert.ok(await card.locator(".wx-pane.is-days:not([inert])").count());
    check(`${tag}: a swipe of the carousel picks the view, and its tab follows`);
    // Another place keeps the view: by arrow key on a desktop, by tap on a phone.
    if (phone) await card.locator(".wx-tab").nth(1).tap();
    else {
      await card.locator(".wx-tab").first().focus();
      await page.keyboard.press("ArrowRight");
    }
    await page.waitForFunction(() => document.querySelector('.home-view [data-bg-widget="wx"] .wx')?.dataset.weatherPlace === "southbay");
    assert.ok(await card.locator(".wx-pane.is-days:not([inert])").count(), `${tag}: the view stays`);
    if (!phone) assert.equal(await page.evaluate(() => document.activeElement?.dataset.place), "southbay");
    await shot("card-southbay-days", card);
    check(`${tag}: another place keeps the view`);
    // The hours chart by keys or a drag.
    await press(card.locator(".wx-view-tab").nth(1));
    const slider = card.locator('.wx-pane.is-hours [role="slider"]');
    await slider.waitFor();
    if (phone) {
      const box = await slider.boundingBox();
      await page.touchscreen.tap(box.x + box.width * 0.6, box.y + box.height / 2);
    } else {
      await slider.focus();
      for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowRight");
    }
    await page.waitForFunction(() => Number(document.querySelector('.home-view [data-bg-widget="wx"] .wx-pane.is-hours [role="slider"]')?.getAttribute("aria-valuenow")) > 0);
    await shot("card-hours-picked", card);
    check(`${tag}: an hour picked on the chart is read out above it`);
    // The places panel, over the card, with a search.
    await press(card.getByRole("button", { name: w.manage }));
    const sheet = card.locator('.wx-sheet[role="dialog"]');
    await sheet.waitFor();
    await sheet.locator('input[type="search"]').fill("North");
    await press(sheet.getByRole("button", { name: w.search }));
    await sheet.locator(".wx-result").first().waitFor();
    // A place already in the list is found but can't be added again.
    assert.equal(await sheet.locator(".wx-result").first().isDisabled(), true, `${tag}: Northport, already listed, is not offered again`);
    assert.deepEqual(await fits('.home-view [data-bg-widget="wx"] .wx-sheet'), [], `${tag}: the panel fits`);
    if (phone) assert.deepEqual(await short('.home-view [data-bg-widget="wx"] .wx-sheet'), [], `${tag}: the panel's targets are 40 px`);
    await shot("places-search", card);
    await press(sheet.locator(".wx-result:not([disabled])").first());
    await sheet.locator(".wx-confirm").waitFor();
    assert.deepEqual(await fits('.home-view [data-bg-widget="wx"] .wx-sheet'), [], `${tag}: the confirmation fits`);
    await shot("places-confirm", card);
    await press(sheet.getByRole("button", { name: w.close }));
    await sheet.waitFor({ state: "detached" });
    check(`${tag}: the places panel and its search, in the card's box`);
    // The card with no place yet.
    const empty = page.locator('.home-view [data-bg-widget="wx-new"]');
    await empty.locator(".wx-empty").waitFor();
    await empty.scrollIntoViewIfNeeded();
    assert.deepEqual(await fits('.home-view [data-bg-widget="wx-new"]'), [], `${tag}: the empty card fits`);
    if (phone) assert.deepEqual(await short('.home-view [data-bg-widget="wx-new"]'), [], `${tag}: the empty card's targets are 40 px`);
    await shot("empty", empty);
    check(`${tag}: a weather widget with no place asks for one`);
    assert.equal(await sideways(), 0, `${tag}: Home doesn't scroll sideways`);
    await card.scrollIntoViewIfNeeded();
    await shot("home");
    // Nothing went to Open-Meteo, and nothing was sent but the search the user asked for.
    assert.equal(core.forecasts, 0, `${tag}: nothing read`);
    assert.deepEqual(report.writes.filter((x) => x.tag === tag).map((x) => `${x.method} ${x.path}`), ["POST /api/widgets/weather/search"]);
    check(`${tag}: no read, and no write but the search asked for`);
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
