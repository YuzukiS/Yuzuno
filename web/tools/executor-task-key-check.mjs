// R-57 (YN-242, design v2, option A, approved by the user): an executor's
// task key, small, at its name's right, in the built app in Chromium, every
// API answered here (no Core, no CLI, no daily configuration), synthetic
// Agents and tasks. At 1440 with the rail at 180 px (its narrowest) and 244,
// and at 390 (a phone, touch); light and dark; detailed and compact; text
// size 16 and 20; Garden and Yuzu; an archived row in the fold and a
// selected row. For each executor row with a key:
// - the key is the lifecycle's task key, whole, never cut or hidden;
// - it is at the name's right, 6 px from it, on its first line's baseline,
//   when the name keeps min(6em, its one-line width) beside it, by the key's
//   own width (fits = min(6em, name) + 6 + key ≤ line); else under the name,
//   at its left; alone and still too wide it breaks, never past the row;
// - it stays inside the row's link, clear of the ring or pill;
// - the name keeps min(6em, its one-line width, the line) at least, two
//   lines at most; the key is 8.5 px + the text-size step (11.5 px at 16)
//   and weight 500, --text-secondary, ≥ 4.5:1 on its row;
// - a name that began with its key shows without it; no key, no room kept;
//   a standing Agent has none; the key takes no focus; the row's link is
//   named by the name and key.
// Screenshots of the rail for the result.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/executor-task-key-check.mjs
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
const report = { task: "YN-242 (R-57)", runs: {}, checks: [], screenshots: [], unexpected: [], writes: [], errors: [] };
const HOST = "yuzuno-task-key.test";
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const base = { goal: "", cwd: "/fixture/app", model: "gpt-6", color: "sage", harness: "codex", createdAt: "", updatedAt: ago(1),
  unreadCount: 0, pendingCount: 0, lastSeq: 1, reviewedSeq: 1, projectId: "p1", connectionState: "connected", status: "idle" };
const standing = (id, name, extra = {}) => ({ ...base, id, name, ...extra });
const executor = (id, name, task, state, extra = {}, lifecycle = {}) => ({
  ...base, id, name, kind: "executor", ...extra,
  executor: { state, agentId: id, dispatcher: { kind: "agent", id: "lead", name: "Dev Lead" }, task,
    template: { id: "build-from-design", label: "Build from design" }, dispatchedAt: ago(42), since: ago(6), ...lifecycle },
});
// Synthetic Agents and tasks, with names of the kind the rail shows.
const agents = [
  standing("lead", "Dev Lead", { kind: "lead", status: "working", workSummary: { kind: "progress", source: "agent", text: "Routing R-57" } }),
  standing("dev5", "Dev 5", { lastTurnEnd: { seq: 1, outcome: "finished", at: ago(80) } }),
  executor("e240", "YN-240 · Build from design", { id: "YN-240", title: "Request card body and conversation", shortName: "请求卡正文与对话" }, "running",
    { status: "working", workSummary: { kind: "progress", source: "agent", text: "第 2 片：浏览器检查" } }),
  executor("e239", "YN-239 · Design", { id: "YN-239", title: "Home five-second comparison", shortName: "首页五秒对照" }, "running", { status: "working" }),
  executor("e241", "YN-241 · Design", { id: "YN-241", title: "Remind of requests awaiting acceptance", shortName: "请求待验收提醒" }, "running"),
  executor("e242", "YN-242 · Design", { id: "YN-242", title: "执行者侧栏名称右侧任务编号的基线与省略规则" }, "running", { status: "working" }),
  executor("e243", "YN-243 · Design", { id: "YN-243", title: "Align executor task keys on the name baseline in narrow rails" }, "running"),
  // A pill at its right: its PR in review.
  executor("e236", "YN-236 · Fix", { id: "YN-236", title: "Small fixes after review", shortName: "审查后的小修" }, "delivering"),
  executor("e87", "T-87 · Tidy", { id: "T-87", title: "没有项目的整理任务" }, "running"),
  executor("e10234", "Agent 10234", { id: "NEXTGEN-10234", title: "Migrate old data and check counts", shortName: "迁移旧数据并核对计数" }, "running", { status: "working" }),
  // Its name begins with its key.
  executor("e88", "YN-88 · Fix", { id: "YN-88", title: "Fix the login return", shortName: "[YN-88] 修复登录回跳" }, "running"),
  // Named for another key than its task's now.
  executor("e999", "YN-999 · Design", { id: "YN-244", title: "Status bar wording", shortName: "状态栏文案" }, "running"),
  // Its task not read: its own name, no key.
  executor("e198", "YN-198 · Design", null, "running"),
  // Archived, in the fold.
  executor("e220", "YN-220 · Design", { id: "YN-220", title: "Tidy the old notes", shortName: "整理旧说明" }, "archived"),
];
const KEYS = { e240: "YN-240", e239: "YN-239", e241: "YN-241", e242: "YN-242", e243: "YN-243", e236: "YN-236", e87: "T-87", e10234: "NEXTGEN-10234",
  e88: "YN-88", e999: "YN-244", e220: "YN-220", e198: null, lead: null, dev5: null };
const NAMES = { e88: "修复登录回跳", e999: "状态栏文案", e198: "YN-198 · Design", e240: "请求卡正文与对话" };
const live = { executors: { e236: { pr: { number: 712, url: "https://github.com/owner/repo/pull/712", state: "open", headSha: "a".repeat(40), ci: "success",
  reviews: { approved: 0, changesRequested: false, running: true } } } } };
const project = { id: "p1", name: "yuzuno-next", defaultDirs: { local: "/fixture/app" }, createdAt: "", updatedAt: "" };
const home = () => ({ generatedAt: ago(0), order: ["p1"], needsYou: [],
  projects: [{ project: { id: "p1", name: "yuzuno-next" }, agents: { working: 4, idle: 8, waiting: 0, error: 0, offline: 0, total: agents.length },
    errors: [], pending: [], jobs: [], unseen: 0, missing: [], brief: { version: 1, history: [], sections: [] } }] });
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" };

async function route(route) {
  const request = route.request(), url = new URL(request.url()), method = request.method(), path = url.pathname;
  if (url.hostname !== HOST) {
    report.unexpected.push(request.url());
    return route.abort();
  }
  if (/^\/api\/agents\/[^/]+\/reading$/.test(path)) return route.fulfill({ json: method === "GET" ? { handoff: null } : { accepted: true, sourceSeq: 0 } });
  if (method !== "GET" && path.startsWith("/api/collaboration/")) {
    const op = path.split("/").at(-1);
    if (op === "task_list") return route.fulfill({ json: { tasks: [], counts: {}, hasMore: false, nextAfterSeq: null } });
    if (op === "github_repositories") return route.fulfill({ json: { repositories: [], links: [] } });
    report.writes.push({ method, path });
    return route.fulfill({ status: 404, json: { error: "not in the fixture" } });
  }
  if (method !== "GET") return route.fulfill({ json: {} });
  const detail = path.match(/^\/api\/agents\/([^/]+)$/);
  if (detail) return route.fulfill({ json: { agent: agents.find((a) => a.id === detail[1]), pending: [], messageReceipts: [], artifacts: [], turns: [] } });
  if (/^\/api\/agents\/[^/]+\/executor$/.test(path)) return route.fulfill({ status: 404, json: { error: "not in the fixture" } });
  const json = {
    "/api/workspace": { workspace: { id: "ws-task-key" }, agents, projects: [project], runtime: { connected: true }, defaultCwd: "/fixture" },
    "/api/home": home(), "/api/machines": { machines: [] }, "/api/updates": unmanagedUpdates, "/api/jobs/budget": idleJobsBudget,
    "/api/jobs": noJobs, "/api/jobs/live": noLiveJobs, "/api/ci": noCiRuns, "/api/ci/live": noCiRuns, "/api/reviews": noReviews,
    "/api/executors/live": live,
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

// Every row as drawn, with what the design measures.
const measure = (page) => page.locator(".agent-list article[data-agent-id]").evaluateAll((list) => {
  // An element's width on one line, as its styles lay it out.
  const oneLine = (el) => {
    const copy = el.cloneNode(true);
    copy.style.cssText = "position:absolute;visibility:hidden;display:inline-block;white-space:nowrap;max-width:none;width:auto;-webkit-line-clamp:none;flex:none";
    el.parentElement.append(copy);
    const w = copy.getBoundingClientRect().width;
    copy.remove();
    return w;
  };
  // Where its first line's baseline is: an empty inline-block sits on it.
  const baseline = (el) => {
    const mark = document.createElement("span");
    mark.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline";
    el.prepend(mark);
    const y = mark.getBoundingClientRect().bottom;
    mark.remove();
    return y;
  };
  const lines = (el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const end = el.getBoundingClientRect().bottom + 1;
    let n = 0, last = -Infinity;
    for (const b of [...range.getClientRects()].filter((x) => x.width > 0 && x.bottom <= end).map((x) => x.bottom).sort((x, y) => x - y)) if (b - last > 4) { n++; last = b; }
    return n;
  };
  // sRGB colours and their contrast; a background is the first one drawn behind.
  const rgb = (s) => {
    const m = s.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const [r, g, b, a = 1] = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    return { r, g, b, a };
  };
  const behind = (el) => {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const c = rgb(getComputedStyle(e).backgroundColor);
      if (c && c.a > 0) {
        layers.push(c);
        if (c.a >= 1) break;
      }
    }
    let out = { r: 255, g: 255, b: 255 };
    for (const c of layers.reverse()) out = { r: c.r * c.a + out.r * (1 - c.a), g: c.g * c.a + out.g * (1 - c.a), b: c.b * c.a + out.b * (1 - c.a) };
    return out;
  };
  const lum = ({ r, g, b }) => {
    const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const contrast = (a, b) => {
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  };
  const adjust = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--font-adjust")) || 0;
  const secondary = (() => {
    const probe = document.createElement("span");
    probe.style.color = "var(--text-secondary)";
    document.body.append(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    return c;
  })();
  return list.map((r) => {
    const button = r.querySelector(":scope > .agent-select");
    const line = button?.querySelector(":scope > .agent-task-line");
    const name = line?.querySelector(":scope > .agent-task-name");
    const key = line?.querySelector(":scope > .agent-task-key");
    const island = r.querySelector(":scope > .agent-island");
    const shell = r.dataset.form === "pill" ? r.querySelector(":scope > .island-shell") : null;
    const opacity = (() => { let o = 1; for (let e = r; e; e = e.parentElement) o *= parseFloat(getComputedStyle(e).opacity); return o; })();
    const out = { id: r.dataset.agentId, form: r.dataset.form, selected: r.classList.contains("selected"), archived: !!r.closest(".rail-archived-rows"),
      label: button?.getAttribute("aria-label") ?? null, hasLine: !!line, lineChildren: line?.children.length ?? 0,
      name: name?.textContent ?? null, key: key?.textContent ?? null, opacity };
    if (!key) return out;
    const lb = line.getBoundingClientRect(), nb = name.getBoundingClientRect(), kb = key.getBoundingClientRect(), bb = button.getBoundingClientRect();
    const nameFont = parseFloat(getComputedStyle(name).fontSize);
    const nameOne = oneLine(name), keyOne = oneLine(key);
    const ks = getComputedStyle(key);
    // Where the ring or the pill's outline begins.
    const rightEdge = shell?.hasAttribute("style") ? shell.getBoundingClientRect().left : island.querySelector(".island-ringbox")?.getBoundingClientRect().left ?? island.getBoundingClientRect().left;
    // The key's words: each line's boxes, clipped by nothing.
    const range = document.createRange();
    range.selectNodeContents(key);
    const boxes = [...range.getClientRects()].filter((x) => x.width > 0);
    return { ...out,
      lineWidth: +lb.width.toFixed(2), nameFont, nameOne: +nameOne.toFixed(2), keyOne: +keyOne.toFixed(2),
      fits: +(Math.min(6 * nameFont, nameOne) + 6 + keyOne - lb.width).toFixed(2),
      right: kb.top < nb.bottom - 1 && kb.left >= nb.right - 0.5,
      gap: +(kb.left - nb.right).toFixed(2), baseline: +(baseline(key) - baseline(name)).toFixed(2),
      under: kb.top >= nb.bottom - 0.5, leftOff: +(kb.left - nb.left).toFixed(2),
      inButton: kb.left >= bb.left - 0.5 && kb.right <= bb.right + 0.5, clear: kb.right <= rightEdge + 0.5 && Math.max(...boxes.map((x) => x.right)) <= rightEdge + 0.5,
      keyCut: key.scrollWidth > key.clientWidth + 1 || key.scrollHeight > key.clientHeight + 1, keyHidden: ks.visibility !== "visible" || ks.display === "none",
      keyLines: lines(key), nameLines: lines(name), nameWidth: +nb.width.toFixed(2),
      keyFont: parseFloat(ks.fontSize), expectedFont: 8.5 + adjust, keyWeight: ks.fontWeight, keyColor: ks.color, secondary,
      contrast: +contrast(rgb(ks.color), behind(r)).toFixed(2),
      tabIndex: key.tabIndex, keyAttrs: [...key.attributes].map((a) => a.name),
    };
  });
});

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });

async function run({ width, rail = 244, theme = "light", density = "detailed", fontSize = 16, palette = "garden", lang = "zh", select = null }) {
  const phone = width < 600;
  const tag = `${phone ? "phone390" : `rail${rail}`}-${density}-${theme}-${palette}-${fontSize}px-${lang}${select ? "-selected" : ""}`;
  const context = await browser.newContext({ viewport: { width, height: phone ? 900 : 1100 }, locale: lang === "zh" ? "zh-CN" : "en-US", timezoneId: "Asia/Shanghai",
    reducedMotion: "reduce", colorScheme: theme, deviceScaleFactor: 2, ...(phone ? { hasTouch: true, isMobile: true } : {}) });
  await context.addInitScript(({ theme, lang, rail, density, fontSize, palette }) => {
    window.EventSource = class { close() {} };
    localStorage.setItem("yuzuno.appearance", JSON.stringify({ theme, palette, fontSize, agentOrder: "list", agentList: density, projectGroups: "headers" }));
    localStorage.setItem("yuzuno.language", JSON.stringify({ language: lang === "zh" ? "zh-Hans" : "en" }));
    localStorage.setItem("yuzuno.panel-widths", JSON.stringify({ rail }));
    window.addEventListener("yuzuno:open-task-review", (event) => event.stopImmediatePropagation());
  }, { theme, lang, rail, density, fontSize, palette });
  await context.route("**/*", route);
  const page = await context.newPage();
  page.on("pageerror", (error) => report.errors.push(`${tag}: ${error.message}`));
  // An open executor reads its Overview, which this fixture answers 404 on
  // purpose; any other failure counts.
  const unanswered = /\/api\/agents\/[^/]+\/executor$/;
  page.on("console", (message) => message.type() === "error"
    && !(message.text().startsWith("Failed to load resource") && unanswered.test(new URL(message.location().url || "x:", "https://x/").pathname))
    && report.errors.push(`${tag} console: ${message.text()} (${message.location().url})`));
  const list = page.locator(".agent-list");
  try {
    await page.goto(`https://${HOST}/`, { waitUntil: "load" });
    await list.locator('article[data-agent-id="e10234"]').waitFor({ timeout: 15_000 });
    await page.waitForFunction(() => document.querySelector('.agent-list article[data-agent-id="e236"] .island-pill'), null, { timeout: 10_000 });
    await list.locator(".rail-archived-toggle").click();
    await list.locator('article[data-agent-id="e220"]').waitFor({ timeout: 5_000 });
    if (select) {
      await list.locator(`article[data-agent-id="${select}"] .agent-select`).click();
      await page.waitForFunction((id) => document.querySelector(`.agent-list article[data-agent-id="${id}"]`)?.classList.contains("selected"), select, { timeout: 5_000 });
    }
    await page.mouse.move(width - 2, 2);
    await page.evaluate(() => document.fonts.ready);
    if (!phone) assert.equal(await page.evaluate(() => document.querySelector('[style*="--rail-width"]')?.style.getPropertyValue("--rail-width")), `${rail}px`, `${tag}: the rail is ${rail} px`);
    assert.deepEqual(await page.evaluate(() => [document.documentElement.dataset.agentList, document.documentElement.dataset.theme, document.documentElement.dataset.palette, document.documentElement.dataset.fontSize]),
      [density, theme, palette, String(fontSize)], `${tag}: the appearance`);
    const rows = await measure(page);
    report.runs[tag] = rows;
    const seen = Object.fromEntries(rows.map((r) => [r.id, r]));
    for (const [id, key] of Object.entries(KEYS)) {
      const r = seen[id];
      assert.ok(r, `${tag}: ${id} listed`);
      assert.equal(r.key, key, `${tag}: ${id}'s key`);
      if (NAMES[id]) assert.equal(r.name, NAMES[id], `${tag}: ${id}'s name`);
      if (!key) {
        assert.equal(r.lineChildren, r.hasLine ? 1 : 0, `${tag}: ${id} keeps no room for a key`);
        continue;
      }
      // Right of the name, or under it, by the key's own width (design v2, 5).
      const near = Math.abs(r.fits) < 1;
      if (r.fits <= 0 || (near && r.right)) {
        assert.ok(r.right, `${tag}: ${id}'s key at its name's right (fits by ${-r.fits} px)`);
        assert.ok(Math.abs(r.gap - 6) <= 0.6, `${tag}: ${id}'s key 6 px from its name (${r.gap})`);
        assert.ok(Math.abs(r.baseline) <= 0.6, `${tag}: ${id}'s key on its name's first baseline (${r.baseline} px off)`);
      } else {
        assert.ok(r.under, `${tag}: ${id}'s key under its name (${r.fits} px short)`);
        assert.ok(Math.abs(r.leftOff) <= 0.6, `${tag}: ${id}'s key at its name's left (${r.leftOff} px off)`);
      }
      assert.ok(r.inButton && r.clear, `${tag}: ${id}'s key inside its row's link, clear of its ring or pill`);
      assert.equal(r.keyCut || r.keyHidden, false, `${tag}: ${id}'s key whole`);
      if (r.keyOne <= r.lineWidth + 0.5) assert.equal(r.keyLines, 1, `${tag}: ${id}'s key on one line when one holds it`);
      assert.ok(r.nameWidth >= Math.min(6 * r.nameFont, r.nameOne, r.lineWidth) - 0.6, `${tag}: ${id}'s name keeps its room (${r.nameWidth} px)`);
      assert.ok(r.nameLines >= 1 && r.nameLines <= 2, `${tag}: ${id}'s name is ${r.nameLines} lines`);
      assert.deepEqual([r.keyFont, r.keyWeight], [r.expectedFont, "500"], `${tag}: ${id}'s key size and weight`);
      assert.equal(r.keyColor, r.secondary, `${tag}: ${id}'s key in --text-secondary`);
      if (!r.archived) assert.ok(r.contrast >= 4.5, `${tag}: ${id}'s key ${r.contrast}:1 on its row`);
      assert.equal(r.tabIndex, -1, `${tag}: ${id}'s key takes no focus`);
      assert.deepEqual(r.keyAttrs, ["class"], `${tag}: ${id}'s key has no role, label or link`);
      const name = r.name;
      assert.equal(r.label, lang === "zh" ? `打开 ${name}，${key}` : `Open ${name}, ${key}`, `${tag}: ${id}'s link named by its name and key`);
    }
    for (const id of ["lead", "dev5"]) assert.equal(seen[id].hasLine, false, `${tag}: ${id} is a standing Agent's row`);
    assert.equal(seen.e198.label, lang === "zh" ? "打开 YN-198 · Design" : "Open YN-198 · Design");
    // The accessible name as a screen reader gets it.
    const named = lang === "zh" ? "打开 请求卡正文与对话，YN-240" : "Open 请求卡正文与对话, YN-240";
    assert.equal(await page.getByRole("button", { name: named, exact: true }).count(), 1, `${tag}: ${named}`);
    // The keyboard: Tab from a row's link goes past its key.
    if (!phone) {
      await list.locator('article[data-agent-id="e10234"] .agent-select').focus();
      await page.keyboard.press("Tab");
      assert.equal(await page.evaluate(() => !!document.activeElement?.closest(".agent-task-key")), false, `${tag}: no stop at a key`);
    }
    if (select) assert.ok(seen[select].selected, `${tag}: ${select} selected`);
    const shot = `${tag}.png`;
    await list.screenshot({ path: join(output, shot) });
    report.screenshots.push(shot);
    report.checks.push(tag);
    console.log(`PASS ${tag}`);
  } finally {
    await context.close();
  }
}

try {
  const runs = [];
  for (const rail of [180, 244]) for (const theme of ["light", "dark"]) for (const density of ["detailed", "compact"]) runs.push({ width: 1440, rail, theme, density });
  for (const theme of ["light", "dark"]) runs.push({ width: 390, theme });
  runs.push({ width: 1440, rail: 244, fontSize: 20 }, { width: 1440, rail: 180, fontSize: 20 }, { width: 390, fontSize: 20 });
  runs.push({ width: 1440, rail: 244, palette: "yuzu", theme: "dark" }, { width: 1440, rail: 244, palette: "yuzu", theme: "light" });
  runs.push({ width: 1440, rail: 244, select: "e241" }, { width: 1440, rail: 244, theme: "dark", select: "e241" }, { width: 1440, rail: 180, select: "e10234" });
  runs.push({ width: 1440, rail: 244, lang: "en" });
  for (const r of runs) await run(r);
  assert.deepEqual(report.errors, [], "no page errors");
  assert.deepEqual(report.unexpected, [], "no request left the fixture");
  assert.deepEqual(report.writes, [], "no write");
} finally {
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
  await browser.close();
}
