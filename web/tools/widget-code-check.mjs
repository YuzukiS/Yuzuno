// YN-295 R-114 (YN-296 design r2 §5.4 3, §6.4, W0–W8; Core PR 2-4 a61309c5 ≡ 54d02d95): a background widget whose
// version runs code on what it reads, in Chromium, on a production build, with the stand-in Core of PR 2-4
// (widget-core-fake.mjs `code: true`; no Core, no runner, no network source, no real key or account). The code is
// shown whole, as text, with its bytes, digest, fields, output and limits; while code doesn't run on this platform (as
// on every platform today) the review says why, and no click, tap or key tries or enables it, and a widget it paused
// keeps its last data with no Resume. Then the stand-in alone opens its own platform (never the page): Try runs it once
// with the code's digest, Enable sends its trial's ID, each once, by keyboard or tap; the paused widget is resumed by
// the user; a refresh Core started whose code failed says so and keeps the data; and Settings shows the code switch
// and its limits, turned off by keyboard or tap and saved against the version read. At 1440 light English, 1440 dark
// Chinese, 390 light Chinese, 390 dark English, 320 light English and 320 dark Chinese: nothing wider than its box, a
// phone's targets 40 px, Chinese in a face that has it, and no request to anywhere but this page's own origin (W8).
// The review's actions, their buttons and their words are measured against what is visible of the dialog, left and
// right, before a trial (off, then on), while it is sent, after it, while a cooldown is counted down and while Enable
// is sent: a scrollWidth sees nothing that sticks out on the left. The code switch, on and off: a track wider than
// high, its dot centred, a target 40 px high on a phone, and its focus drawn. Those measures don't stop a run: each
// state is measured, and any that fails fails the check, so a build from before the fix shows every one it fails.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/widget-code-check.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { idleJobsBudget, noCiRuns, noJobs, noLiveJobs, noReviews, unmanagedUpdates } from "./browser-fixtures.mjs";
import { CODE_TEXT, WEATHER, chainSpec, codeBytes, codeDigest, codeSpec, widgetCore } from "./widget-core-fake.mjs";

assert.ok(process.env.YUZUNO_UI_DIST, "Use an isolated build");
const dist = resolve(process.env.YUZUNO_UI_DIST);
assert.notEqual(dist, resolve("dist"));
assert.ok(process.env.YUZUNO_BROWSER_OUTPUT, "Give an output directory");
const output = resolve(process.env.YUZUNO_BROWSER_OUTPUT);
await mkdir(output, { recursive: true });
const report = { task: "YN-295 R-114", checks: [], failures: [], bounds: [], switches: [], screenshots: [], writes: [], unexpected: [], fallback: [], errors: [] };
const check = (name, extra = {}) => { report.checks.push({ name, ...extra }); console.log(`PASS ${name}`); };
/** A measure that doesn't stop the run: what it found wrong fails the check at its end. */
const soft = (name, problems, extra = {}) => {
  if (!problems.length) return check(name, extra);
  report.failures.push({ name, problems, ...extra });
  console.log(`FAIL ${name}\n  ${problems.join("\n  ")}`);
};
const HOST = "yuzuno-widget-code.test";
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
const OUT = { output: { metrics: [{ label: "Now", value: 6.5, unit: "°C", decimals: 1 }, { label: "Now (°F)", value: 43.7, unit: "°F", decimals: 0 }], point: 6.5 } };
const SHA = codeDigest(CODE_TEXT);

/** A draft that runs code; a running chain; and a widget that runs code, enabled while the stand-in's platform was
 * open, paused when code was turned off, its last data kept. Then the platform is as every one is today. */
function seeded() {
  const core = widgetCore({ specs: [1, 2], code: true });
  core.state.sources.set(WEATHER, { json: { current: { temp: 6.5 } } });
  core.state.sources.set(`${WEATHER}/v1/geocode`, { json: { results: [{ latitude: 52.52, longitude: 13.41 }] } });
  core.state.platform = "open";
  core.state.outputs.set("kept", OUT);
  const enable = (id, spec, runCode) => {
    core.draft(id, spec, { author: "agent-1", createdAt: Date.now() - 86_400_000 });
    const offer = core.handle("GET", `/widgets/${id}/versions/1`).body.offer;
    const scope = { hash: offer.hash, targets: offer.targets, account: offer.account, flowDigest: offer.flowDigest };
    const trial = core.handle("POST", `/widgets/${id}/versions/1/trial`, runCode ? { ...scope, runCode: { sha256: offer.transform.sha256 } } : scope);
    assert.ok(trial.body.trialId, JSON.stringify(trial.body));
    assert.equal(core.handle("POST", `/widgets/${id}/enable`, { version: 1, ...scope, trialId: trial.body.trialId }).status, 200);
    core.run(core.state.widgets.get(id));
  };
  enable("city", chainSpec({ title: "Weather by city" }), false);
  enable("kept", codeSpec({ title: "Feels like" }), true);
  assert.equal(core.handle("PUT", "/widgets/run-limits", { version: 0, transforms: "off" }).status, 200);
  assert.equal(core.handle("PUT", "/widgets/run-limits", { version: 1, transforms: "on" }).status, 200);
  core.draft("code", codeSpec(), { author: "agent-1" });
  core.state.trials.clear();
  core.state.reads.length = 0;
  core.state.platform = "unsupported";
  return core;
}

const words = {
  en: { review: "Review", tryCode: "Try and run this code once (sends 2 requests, starts 1 process)", enable: "Enable timed updates (every 30 min, about 49 a day)",
    title: "Code it runs on what it reads", facts: `JavaScript · ${codeBytes(CODE_TEXT)} bytes · sha256 ${SHA.slice(0, 8)}`,
    unsupported: "Code doesn't run on this platform yet. Read it here; it can't be tried, enabled or resumed until a Core release opens it.", enabling: "Enabling…",
    pausedCode: "Paused: code can't run on this Core now; its last data stays below.",
    pausedRuns: "Paused when its code couldn't run. Code runs here now: Resume reads it again.", resume: "Resume",
    refreshFailed: "This refresh didn't update it: its code threw an error. Showing the last data.",
    codeSwitch: "Run widgets' code", save: "Save" },
  zh: { review: "审阅", tryCode: "试读并运行这段代码一次（发出 2 个请求，启动 1 个进程）", enable: "启用定时更新（每 30 分钟，约 49 次/天）",
    title: "对读到的数据运行的代码", facts: `JavaScript · ${codeBytes(CODE_TEXT)} 字节 · sha256 ${SHA.slice(0, 8)}`,
    unsupported: "这个平台还不能运行代码。可以在这里查看；在 Core 版本开放之前，不能试读、启用或恢复。", enabling: "正在启用…",
    pausedCode: "已暂停：这个 Core 现在不能运行代码，下面保留上次的数据。",
    pausedRuns: "曾因代码不能运行而暂停。现在可以运行了：点「恢复」后会再读取。", resume: "恢复",
    refreshFailed: "这次刷新没有更新：代码运行时出错。先显示上次的数据。",
    codeSwitch: "运行组件代码", save: "保存" },
};

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });

async function run({ width, height, theme, lang }) {
  const phone = width < 600;
  const tag = `${width}-${theme}-${lang}`;
  const w = words[lang];
  const core = seeded();
  const requests = [];
  // A write held until the check has measured the page while it is out: path → {release}.
  const held = new Map();
  const hold = (path) => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    held.set(path, gate);
    return () => release();
  };
  const context = await browser.newContext({ viewport: { width, height }, locale: lang === "zh" ? "zh-CN" : "en-US", timezoneId: "Asia/Shanghai",
    reducedMotion: "reduce", colorScheme: theme, ...(phone ? { hasTouch: true, isMobile: true, deviceScaleFactor: 2 } : {}) });
  await context.addInitScript(({ theme, lang }) => {
    window.EventSource = class { close() {} };
    localStorage.setItem("yuzuno.appearance", JSON.stringify({ theme, agentOrder: "list" }));
    localStorage.setItem("yuzuno.language", JSON.stringify({ language: lang === "zh" ? "zh-Hans" : "en" }));
  }, { theme, lang });
  await context.route("**/*", async (r) => {
    const request = r.request(), url = new URL(request.url()), method = request.method(), path = url.pathname;
    // W8: nothing but this page's own origin; anything else is listed and never answered.
    if (url.hostname !== HOST) { report.unexpected.push(`${tag} ${request.url()}`); return r.abort(); }
    const raw = request.postData() ?? "";
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({ method, path });
    if (method !== "GET") report.writes.push({ tag, method, path, body });
    if (method !== "GET" && held.has(path)) {
      const gate = held.get(path);
      held.delete(path);
      await gate;
    }
    const json = (value, status = 200) => r.fulfill({ status, json: value });
    if (/^\/api\/widget(s|-keys)\b/.test(path) || path === "/api/routing/allowances") {
      const answer = core.handle(method, path.slice(4), body);
      return answer ? json(answer.body, answer.status) : r.fulfill({ status: 404, contentType: "text/html", body: "<!doctype html>" });
    }
    if (method === "POST" && path === "/api/collaboration/github_repositories") return json({ repositories: [], links: [] });
    if (method !== "GET") return json({ error: "not answered by this fixture" }, 500);
    const fixed = {
      "/api/workspace": { workspace: { id: "ws-widgets" }, agents: [agent], projects, runtime: { connected: true }, defaultCwd: "/fixture" },
      "/api/agents/agent-1": { agent, pending: [], messageReceipts: [], artifacts: [], turns: [] }, "/api/agents/agent-1/reading": { handoff: null },
      "/api/home": home(), "/api/machine-load": machineLoad(), "/api/machines": { machines: [] }, "/api/updates": unmanagedUpdates,
      "/api/jobs/budget": idleJobsBudget, "/api/jobs": noJobs, "/api/jobs/live": noLiveJobs, "/api/ci": noCiRuns, "/api/ci/live": noCiRuns,
      "/api/reviews": noReviews, "/api/waits/live": { agents: {} },
      "/api/home/presentation": { style: "default", note: "", agentText: null },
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
  const card = (id) => page.locator(`.home-view [data-bg-widget="${id}"]`);
  const dialog = page.locator(".home-bg-review");
  const writes = (pattern) => report.writes.filter((x) => x.tag === tag && pattern.test(x.path));
  const fits = (selector) => page.evaluate((selector) => [...document.querySelectorAll(selector)].flatMap((el) => [el, ...el.querySelectorAll("*")])
    .filter((el) => el.offsetParent && getComputedStyle(el).overflowX !== "auto" && el.scrollWidth > el.clientWidth + 1 && !["CODE", "PRE", "svg"].includes(el.tagName)
      && el.clientWidth > 0 && !el.closest("pre, details:not([open]), .recharts-wrapper, .brief-chart")
      && !el.classList.contains("modal-heading") && !el.closest(".sr-only")
      // The code switch's target is an invisible margin past its track (widgets.css): measured on its own, within its
      // row (`switchDrawn`), not as words or a box too wide.
      && !el.matches(".widget-code-switch > .settings-switch"))
    .map((el) => `${el.tagName.toLowerCase()}.${(el.getAttribute("class") ?? "").split(" ")[0]} ${el.scrollWidth}>${el.clientWidth}`), selector);
  const sideways = () => page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - innerWidth));
  const hanWithoutFace = (selector) => page.evaluate((selector) => {
    const out = [];
    for (const root of document.querySelectorAll(selector)) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!/[　-鿿＀-￯]/.test(node.textContent)) continue;
        const family = getComputedStyle(node.parentElement).fontFamily;
        if (!family.includes("Yuzuno Han")) out.push(`${node.parentElement.tagName.toLowerCase()} “${node.textContent.trim().slice(0, 30)}” in ${family}`);
      }
    }
    return out;
  }, selector);
  const short = (selector) => page.evaluate((selector) => [...document.querySelectorAll(`${selector} button, ${selector} input:not([type=checkbox]), ${selector} select`)]
    .filter((c) => c.offsetParent).map((c) => ({ name: c.getAttribute("aria-label") || c.textContent.trim(), h: Math.round(c.getBoundingClientRect().height) }))
    .filter((c) => c.h < 40), selector);
  /** The review's actions, each button and its words, left and right, against what is visible of them: the viewport
   * cut by each box around them that clips (the dialog's scroll box). Recorded for each state. */
  const actions = async (state) => {
    // In view, so the picture taken after it shows them in this state too.
    await dialog.locator(".modal-actions").scrollIntoViewIfNeeded();
    const seen = await page.evaluate(() => {
      const area = document.querySelector(".home-bg-review .modal-actions");
      let left = 0, right = innerWidth;
      for (let a = area.parentElement; a && a !== document.documentElement; a = a.parentElement) {
        if (getComputedStyle(a).overflowX === "visible") continue;
        const r = a.getBoundingClientRect();
        left = Math.max(left, r.left + a.clientLeft);
        right = Math.min(right, r.left + a.clientLeft + a.clientWidth);
      }
      const at = (n) => Math.round(n * 10) / 10;
      const problems = [];
      const past = (what, l, r, from, to) => {
        if (l < from - 0.5 || r > to + 0.5) problems.push(`${what} ${at(l)}–${at(r)} past ${at(from)}–${at(to)}`);
      };
      const box = area.getBoundingClientRect();
      past("the actions", box.left, box.right, left, right);
      const buttons = [...area.querySelectorAll("button")].filter((b) => b.offsetParent).map((b) => {
        const r = b.getBoundingClientRect();
        const name = b.textContent.trim().replace(/\s+/g, " ");
        const range = document.createRange();
        range.selectNodeContents(b);
        const rects = [...range.getClientRects()].filter((x) => x.width > 0);
        const words = rects.length ? { left: Math.min(...rects.map((x) => x.left)), right: Math.max(...rects.map((x) => x.right)) } : null;
        past(`button “${name}”`, r.left, r.right, left, right);
        if (words) past(`the words of “${name}”`, words.left, words.right, Math.max(left, r.left), Math.min(right, r.right));
        return { name, disabled: b.disabled, left: at(r.left), right: at(r.right), height: at(r.height),
          words: words && { left: at(words.left), right: at(words.right) }, lines: new Set(rects.map((x) => Math.round(x.top))).size };
      });
      return { visible: { left: at(left), right: at(right) }, actions: { left: at(box.left), right: at(box.right) }, buttons, problems };
    });
    const { problems, ...measured } = seen;
    report.bounds.push({ tag, state, ...measured });
    soft(`${tag}: the review's actions within the dialog, ${state}`, problems);
  };
  /** The code switch as drawn: its track, its dot (after its move), the target a finger has, its focus ring. */
  const switchDrawn = (toggle) => toggle.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const dot = getComputedStyle(el, "::after");
    const move = dot.transform && dot.transform !== "none" ? new DOMMatrixReadOnly(dot.transform) : new DOMMatrixReadOnly();
    const pad = getComputedStyle(el, "::before");
    const out = (side) => (pad.content !== "none" && pad.position === "absolute" ? Math.max(0, -parseFloat(pad[side]) || 0) : 0);
    const target = { left: r.left - out("left"), right: r.right + out("right"), top: r.top - out("top"), bottom: r.bottom + out("bottom") };
    const cx = (r.left + r.right) / 2, cy = (r.top + r.bottom) / 2;
    const hits = [[cx, target.top + 1], [cx, target.bottom - 1], [target.left + 1, cy], [target.right - 1, cy]]
      .every(([x, y]) => document.elementFromPoint(x, y) === el);
    const outline = getComputedStyle(el);
    const at = (n) => Math.round(n * 10) / 10;
    const row = el.closest(".settings-row").getBoundingClientRect();
    const inRow = target.left >= row.left - 0.5 && target.right <= row.right + 0.5 && target.top >= row.top - 0.5 && target.bottom <= row.bottom + 0.5;
    return { checked: el.getAttribute("aria-checked"), width: at(r.width), height: at(r.height),
      dot: { top: at(parseFloat(dot.top) + move.m42), left: at(parseFloat(dot.left) + move.m41), size: at(parseFloat(dot.height)) },
      target: { width: at(target.right - target.left), height: at(target.bottom - target.top), hits, inRow },
      focus: el === document.activeElement && el.matches(":focus-visible") ? { style: outline.outlineStyle, width: outline.outlineWidth } : null };
  });
  const switchProblems = (drawn) => {
    const problems = [];
    if (drawn.width <= drawn.height) problems.push(`the track is ${drawn.width}×${drawn.height}, not wider than high`);
    const off = Math.abs(drawn.dot.top + drawn.dot.size / 2 - drawn.height / 2);
    if (off > 0.5) problems.push(`the dot is ${Math.round(off * 10) / 10} px off the track's middle (top ${drawn.dot.top}, ${drawn.dot.size} px, track ${drawn.height} px)`);
    if (drawn.dot.left < 0 || drawn.dot.left + drawn.dot.size > drawn.width) problems.push(`the dot at ${drawn.dot.left} is out of the track`);
    if (!drawn.target.hits) problems.push(`a press at the edges of the ${drawn.target.width}×${drawn.target.height} target misses the switch`);
    if (!drawn.target.inRow) problems.push(`its ${drawn.target.width}×${drawn.target.height} target reaches out of its row`);
    if (phone && (drawn.target.height < 40 || drawn.target.width < 40)) problems.push(`a finger's target is ${drawn.target.width}×${drawn.target.height}, under 40 px`);
    return problems;
  };
  const openHome = async () => {
    await page.goto(`https://${HOST}/`);
    await page.locator(".toolbar-nav .catchup-nav").first().click();
    await page.waitForFunction(() => document.querySelectorAll(".home-view [data-bg-widget]").length === 3, null, { timeout: 20_000 });
  };
  const openReview = async () => {
    await card("code").scrollIntoViewIfNeeded();
    const opener = card("code").getByRole("button", { name: w.review, exact: true });
    if (phone) await opener.tap();
    else { await opener.focus(); await page.keyboard.press("Enter"); }
    await dialog.locator(".home-bg-code").waitFor({ timeout: 10_000 });
    return opener;
  };
  try {
    // 1 · As every platform is today: the code is read, not run.
    await openHome();
    const kept = card("kept");
    await kept.locator(".home-bg-state").waitFor();
    assert.equal(await kept.getAttribute("data-state"), "paused");
    assert.ok((await kept.locator(".home-bg-state").innerText()).includes(w.pausedCode), `${tag}: why it paused, said`);
    assert.match(await kept.locator(".home-bg-data").innerText(), /6\.5/, `${tag}: its last data kept`);
    assert.equal(await kept.getByRole("button", { name: w.resume, exact: true }).count(), 0, `${tag}: no Resume`);
    assert.equal(await card("city").getAttribute("data-state"), "active", `${tag}: a chain goes on`);
    assert.deepEqual(await fits(".home-widget-column"), [], `${tag}: nothing in My widgets wider than its box`);
    assert.equal(await sideways(), 0);
    if (phone) assert.deepEqual(await short(".home-widget-column .home-bg-widget"), [], `${tag}: the cards' targets are 40 px`);
    await kept.scrollIntoViewIfNeeded();
    await shot("home-unsupported");
    check(`${tag}: a widget paused because code can't run keeps its data and offers no Resume`);

    const opener = await openReview();
    const section = dialog.locator(".home-bg-code");
    assert.equal(await section.locator("h4").innerText(), w.title);
    assert.equal(await section.locator(".home-bg-code-facts").innerText(), w.facts);
    assert.equal(await section.locator("pre.home-bg-code-text").evaluate((el) => el.textContent), `${CODE_TEXT}\n`, `${tag}: all of its code, as text`);
    assert.equal(await section.locator("pre.home-bg-code-text").evaluate((el) => !!el.closest("details")), false, `${tag}: not folded`);
    assert.equal(await dialog.locator(".home-bg-gate").getAttribute("data-gate"), "unsupported");
    assert.equal((await dialog.locator(".home-bg-gate").innerText()).trim(), w.unsupported);
    const tryCode = dialog.getByRole("button", { name: w.tryCode, exact: true });
    const enable = dialog.getByRole("button", { name: w.enable, exact: true });
    assert.equal(await tryCode.isDisabled(), true);
    assert.equal(await enable.isDisabled(), true);
    assert.deepEqual(await fits(".home-bg-review"), [], `${tag}: the review fits`);
    if (lang === "zh") assert.deepEqual(await hanWithoutFace(".home-bg-review"), [], `${tag}: the review's Chinese in a face that has it`);
    if (phone) assert.deepEqual(await short(".home-bg-review .modal-actions"), [], `${tag}: the review's buttons are 40 px`);
    await dialog.locator(".modal-actions").scrollIntoViewIfNeeded();
    await actions("before a trial, both off (code can't run)");
    await shot("review-unsupported-actions");
    await section.scrollIntoViewIfNeeded();
    await shot("review-unsupported");
    // Tab through it: the code is reached (to scroll it by keyboard), Try and Enable never; Enter and Space on them,
    // a click and a tap (forced past disabled) send nothing; Escape gives focus back to Review.
    if (!phone) {
      const seen = [];
      for (let i = 0; i < 16; i++) {
        await page.keyboard.press("Tab");
        seen.push(await page.evaluate(() => {
          const el = document.activeElement;
          return { inside: !!el?.closest(".home-bg-review"), code: !!el?.matches("pre.home-bg-code-text"), name: (el?.textContent || "").trim().slice(0, 60) };
        }));
      }
      assert.ok(seen.every((f) => f.inside), `${tag}: focus stays in the review`);
      assert.ok(seen.some((f) => f.code), `${tag}: the code is reached by Tab`);
      assert.ok(!seen.some((f) => f.name === w.tryCode || f.name === w.enable), `${tag}: Tab never reaches Try or Enable`);
      const pre = section.locator("pre.home-bg-code-text");
      await pre.focus();
      await page.keyboard.press("End");
      for (const key of ["Enter", " "]) {
        await tryCode.dispatchEvent("keydown", { key });
        await enable.dispatchEvent("keydown", { key });
      }
    }
    for (const button of [tryCode, enable]) {
      if (phone) await button.tap({ force: true }); else await button.click({ force: true });
    }
    await page.waitForTimeout(300);
    assert.deepEqual(writes(/\/api\/widgets\//), [], `${tag}: nothing tried, enabled or resumed`);
    assert.equal(core.state.reads.length, 0, `${tag}: no source read`);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    if (!phone) {
      const back = await page.waitForFunction(() => !!document.activeElement?.closest('.home-view [data-bg-widget="code"]'), null, { timeout: 3000 }).then(() => true, () => false);
      assert.ok(back && (await opener.evaluate((el) => document.activeElement === el)), `${tag}: Escape gives focus back to Review`);
    }
    check(`${tag}: code shown whole as text, why it can't run said, and no click, tap or key tries or enables it`);

    // 2 · The stand-in opens its own platform (the page has no way to): tried, enabled, resumed by the user.
    core.state.platform = "open";
    core.state.outputs.set("code", OUT);
    await openHome();
    const resume = card("kept").getByRole("button", { name: w.resume, exact: true });
    await resume.waitFor({ timeout: 10_000 });
    assert.ok((await card("kept").locator(".home-bg-state").innerText()).includes(w.pausedRuns));
    await page.waitForTimeout(1000);
    assert.deepEqual(writes(/\/resume$/), [], `${tag}: nothing resumed by itself`);
    await openReview();
    assert.equal(await dialog.locator(".home-bg-gate").count(), 0, `${tag}: no gate while code runs`);
    const tryReady = dialog.getByRole("button", { name: w.tryCode, exact: true });
    const enableReady = dialog.getByRole("button", { name: w.enable, exact: true });
    const enabledNamed = (label) => page.waitForFunction((label) => [...document.querySelectorAll(".home-bg-review button")]
      .some((b) => b.textContent.trim() === label && !b.disabled), label);
    await enabledNamed(w.tryCode);
    await dialog.locator(".modal-actions").scrollIntoViewIfNeeded();
    await actions("before a trial, Try on");
    // While the trial is out: Try draws its spinner, both are off.
    const releaseTrial = hold("/api/widgets/code/versions/1/trial");
    if (phone) await tryReady.tap();
    else { await tryReady.focus(); await page.keyboard.press("Enter"); }
    await dialog.locator(".modal-actions .secondary-button .spin").waitFor({ timeout: 10_000 });
    await actions("while the trial is sent");
    await shot("review-trying");
    releaseTrial();
    await dialog.locator(".home-bg-trial-view").waitFor({ timeout: 10_000 });
    await enabledNamed(w.enable);
    assert.match(await dialog.locator(".home-bg-trial-view").innerText(), /6\.5/);
    await dialog.locator(".modal-actions").scrollIntoViewIfNeeded();
    await actions("after the trial, Enable on");
    await dialog.locator(".home-bg-trial").scrollIntoViewIfNeeded();
    await shot("review-tried");
    await dialog.locator(".modal-actions").scrollIntoViewIfNeeded();
    await shot("review-tried-actions");
    // Tried again at once: Core's cooldown refuses it, Try counts the seconds down, and the trial before stands.
    await enabledNamed(w.tryCode);
    if (phone) await tryReady.tap();
    else { await tryReady.focus(); await page.keyboard.press("Enter"); }
    const waiting = await page.waitForFunction((label) => [...document.querySelectorAll(".home-bg-review .modal-actions button")]
      .map((b) => b.textContent.trim()).find((text) => text.startsWith(`${label} · `) && / s$/.test(text)), w.tryCode, { timeout: 10_000 });
    const waitLabel = await waiting.jsonValue();
    await actions(`while a cooldown is counted down (“… · ${waitLabel.split(" · ").pop()}”)`);
    await shot("review-waiting");
    await enabledNamed(w.enable);
    // While Enable is sent: it says so, with its spinner.
    const releaseEnable = hold("/api/widgets/code/enable");
    if (phone) await enableReady.tap();
    else { await enableReady.focus(); await page.keyboard.press("Enter"); }
    await page.waitForFunction((label) => [...document.querySelectorAll(".home-bg-review .modal-actions button")].some((b) => b.textContent.trim() === label), w.enabling, { timeout: 10_000 });
    await actions("while Enable is sent");
    await shot("review-enabling");
    releaseEnable();
    await dialog.waitFor({ state: "detached" });
    const sent = writes(/\/api\/widgets\/code\//);
    assert.deepEqual(sent.map((x) => x.path), ["/api/widgets/code/versions/1/trial", "/api/widgets/code/versions/1/trial", "/api/widgets/code/enable"],
      `${tag}: a trial, one tried again in its cooldown, one enable`);
    assert.deepEqual(sent[0].body.runCode, { sha256: SHA }, `${tag}: the trial confirms the code shown`);
    assert.deepEqual(Object.keys(sent[0].body).sort(), ["account", "flowDigest", "hash", "runCode", "targets"]);
    assert.deepEqual(Object.keys(sent[2].body).sort(), ["account", "flowDigest", "hash", "targets", "trialId", "version"]);
    const codeTrials = [...core.state.trialIds].filter(([, x]) => JSON.parse(x.scope)[0] === "code").map(([id]) => id);
    assert.deepEqual(codeTrials, [sent[2].body.trialId], `${tag}: enabled with its one trial's ID`);
    await press(card("kept").getByRole("button", { name: w.resume, exact: true }));
    await page.waitForFunction(() => document.querySelector('.home-view [data-bg-widget="kept"]')?.getAttribute("data-state") === "active", null, { timeout: 10_000 });
    assert.equal(writes(/\/api\/widgets\/kept\/resume$/).length, 1);
    check(`${tag}: ready (stand-in only): tried with the code's digest, its cooldown counted down, enabled once with its trial; resumed by the user`);

    // A refresh Core started whose code failed: said, its data kept, never as updated.
    core.run(core.state.widgets.get("code"));
    core.state.widgets.get("code").snapshot.observedAt = ago(5);
    core.state.outputs.set("code", { fail: "transform_script", detail: "TypeError: boom" });
    await openHome();
    const refresh = card("code").locator(".home-bg-refresh");
    await refresh.waitFor();
    if (phone) await refresh.tap();
    else { await refresh.focus(); await page.keyboard.press("Enter"); }
    await page.waitForFunction((text) => document.querySelector('.home-view [data-bg-widget="code"]')?.textContent.includes(text), w.refreshFailed, { timeout: 10_000 });
    assert.match(await card("code").locator(".home-bg-data").innerText(), /6\.5/, `${tag}: the last data kept`);
    await card("code").scrollIntoViewIfNeeded();
    await shot("refresh-failed", card("code"));
    check(`${tag}: a started refresh whose code failed says so and keeps the last data`);

    // 3 · Settings: the switch and code's limits, turned off by keyboard or tap, saved against the version read.
    await page.locator(".workspace-settings").first().click();
    const settings = page.locator(".modal.settings-modal");
    await settings.locator(".settings-center").waitFor({ timeout: 10_000 });
    if (phone) {
      const back = settings.locator(".settings-back");
      if (await back.count()) await press(back);
    }
    await press(settings.locator("#settings-tab-home"));
    const group = settings.locator(".widget-code-switch");
    await group.waitFor({ timeout: 10_000 });
    const toggle = group.locator('button[role="switch"]');
    assert.equal(await toggle.getAttribute("aria-checked"), "true");
    assert.ok((await group.innerText()).includes(w.codeSwitch));
    assert.deepEqual(await fits(".widget-settings"), [], `${tag}: Settings → Home widgets fits with code's limits`);
    if (lang === "zh") assert.deepEqual(await hanWithoutFace(".widget-run-limits"), [], `${tag}: the limits' Chinese in a face that has it`);
    // The switch is Settings' own (`settings-switch`, as every other one there): its height recorded, not this check's to set.
    const switchHeight = Math.round(await toggle.evaluate((el) => el.getBoundingClientRect().height));
    // In the middle of the pane, so a press at its target's edge meets nothing drawn over it.
    await toggle.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.mouse.move(0, 0);
    const on = await switchDrawn(toggle);
    report.switches.push({ tag, ...on });
    soft(`${tag}: the code switch on: a track wider than high, its dot centred, a target a finger can press`, switchProblems(on), { switch: on });
    await shot("settings-code");
    if (phone) await toggle.tap();
    else { await toggle.focus(); await page.keyboard.press("Space"); }
    assert.equal(await toggle.getAttribute("aria-checked"), "false");
    await page.waitForTimeout(300);
    const off = await switchDrawn(toggle);
    report.switches.push({ tag, ...off });
    const offProblems = switchProblems(off);
    // Reached and pressed by keyboard, its focus is drawn.
    if (!phone && (!off.focus || off.focus.style === "none" || parseFloat(off.focus.width) < 2)) offProblems.push(`its keyboard focus is not drawn (${JSON.stringify(off.focus)})`);
    soft(`${tag}: the code switch off${phone ? "" : ", focused by keyboard"}: the same track, its dot centred${phone ? "" : ", its focus drawn"}`, offProblems, { switch: off });
    await shot("settings-code-off");
    const saveBar = settings.locator(".settings-savebar:not([hidden])");
    await saveBar.waitFor({ state: "visible", timeout: 10_000 });
    await press(saveBar.getByRole("button", { name: w.save, exact: true }));
    await page.waitForFunction(() => !document.querySelector(".settings-savebar:not([hidden])"), null, { timeout: 10_000 }).catch(() => {});
    const puts = writes(/\/api\/widgets\/run-limits$/);
    assert.equal(puts.length, 1, `${tag}: one save`);
    assert.equal(puts[0].body.transforms, "off");
    assert.equal(puts[0].body.version, 2, `${tag}: against the version read`);
    assert.equal(core.state.widgets.get("code").state, "paused", `${tag}: a widget that runs code paused`);
    assert.equal(core.state.widgets.get("city").state, "active", `${tag}: a chain goes on`);
    check(`${tag}: Settings turns code off, saved once against the version read; code widgets pause, chains go on`, { switchHeight });
    assert.deepEqual(report.unexpected.filter((x) => x.startsWith(`${tag} `)), [], `${tag}: no request but to this page's origin`);
    check(`${tag}: W8 · no request to a source or anywhere else`);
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
    { width: 320, height: 640, theme: "light", lang: "en" },
    { width: 320, height: 640, theme: "dark", lang: "zh" },
  ]) await run(viewport);
} finally {
  await browser.close();
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
}
if (report.errors.length || report.unexpected.length || report.failures.length) {
  console.error(JSON.stringify({ errors: report.errors, unexpected: report.unexpected, failures: report.failures.map((f) => `${f.name}: ${f.problems.join("; ")}`) }, null, 2));
  process.exit(1);
}
console.log(`OK ${report.checks.length} checks, ${report.screenshots.length} screenshots`);
