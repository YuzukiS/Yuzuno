// R-126 P-02: a request's long conversation opened on its project page shows its newest message with the block's
// title, in the real page, every API answered here (no Core, no daily data). What is seen, not where boxes are: each
// thing's share of a grid of points that hit it (elementFromPoint), so a sticky head, the jump bar or the composer
// over it counts against it; the conversation's box under none of them and inside what the view shows. In a short
// window (720 × 450 at DPR 2, a 200 % zoom) the block's row of ways in stays with it under its sticky head; at 1440 and
// on a 390 px phone the head itself. Normal and reduced motion; opened by a press and with Enter; its image coming in
// late; the user's wheel in the middle of the landing (the page stays, nothing is left listening); Shift+Tab back up to a
// control under the stuck head (it comes out from under it, seen whole); closed again (its head and the toggle stay
// put on every frame). The text keeps its size and every line is still there.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/home-thread-room-check.mjs
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { chromium } from "playwright-core";
import { idleJobsBudget, noCiRuns, noJobs, noLiveJobs, noReviews, unmanagedUpdates } from "./browser-fixtures.mjs";

if (!process.env.YUZUNO_UI_DIST) throw new Error("Use an isolated build (YUZUNO_UI_DIST)");
const dist = await realpath(process.env.YUZUNO_UI_DIST);
if (dist === (await realpath("dist").catch(() => null))) throw new Error("Use an isolated build, never web/dist.");
const output = resolve(process.env.YUZUNO_BROWSER_OUTPUT || "../target/home-thread-room");
await mkdir(output, { recursive: true });

const HOST = "localhost:47412";
const WORKSPACE = "ws-thread-room";
const now = Date.now();
const at = (minutes) => new Date(now - minutes * 60_000).toISOString();

/** A PNG of two bands, so a stretch would show. */
function png(width, height, top, bottom) {
  const raw = Buffer.alloc((1 + width * 3) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) raw.set(y < height / 2 ? top : bottom, y * (1 + width * 3) + 1 + x * 3);
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length);
    head.write(type, 4, "ascii");
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])));
    return Buffer.concat([head, data, tail]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const images = { "ddd4.png": { original: png(900, 900, [88, 117, 82], [196, 64, 60]), thumb: png(240, 240, [88, 117, 82], [196, 64, 60]) } };

const base = { harness: "claude", model: "opus", color: "sage", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0,
  lastSeq: 40, reviewedSeq: 40, goal: "", connectionState: "connected", status: "idle", cwd: "/w/atlas", projectId: "p-dev" };
const executor = (id, task, label, title) => ({ ...base, id, name: `${task} · ${label}`, kind: "executor", status: "working",
  executor: { state: "running", task: { id: task, title, shortName: title } } });
const agents = [{ ...base, id: "l", name: "Dev Lead", kind: "lead" }, executor("e273", "YN-273", "Build", "Images"), executor("e271", "YN-271", "Quick fix", "Two rows")];
const projects = [{ id: "p-dev", name: "atlas", defaultDirs: {}, createdAt: "", updatedAt: "" }];
const node = (type, props, children) => (children ? { type, props, children } : { type, props });
const desk = { agentId: "l", name: "Dev Lead" };
const who = (id) => { const a = agents.find((x) => x.id === id); return { agentId: id, name: a.name, kind: a.kind, state: a.kind === "executor" ? "running" : "active" }; };
const ownerOf = (id) => ({ agentId: id, name: agents.find((a) => a.id === id).name, state: "active" });
let ids = 900;
const section = (key, title, owner, text, task, agent) => ({
  id: ids++, key, kind: "status", title, version: 2, owner, author: { agentId: owner.agentId, name: owner.name }, authorKnown: true, updatedAt: at(5),
  updatedTurnId: "t", body: { root: "body", elements: { body: node("BriefBody", { summary: { lead: "lead", size: "wide" } }, ["lead"]), lead: node("Markdown", { text }) } },
  attachments: [], refs: {}, seen: null, history: false, status: { asOf: at(5), validFor: 3600, stale: false },
  card: { task: { id: task, title, shortName: title, status: "doing", archived: false }, responsible: who(agent) },
});
const follow = (n, minutes, text, imgs = []) => ({ n, text, textBlocks: null, images: imgs, files: [], at: at(minutes), messageId: `f-${n}`,
  deliveredTo: [{ agentId: "l", name: "Dev Lead", delivery: "accepted" }] });
const request = (n, minutes, title, s, task, agent, extra = {}) => ({ id: `req-${n}`, n, text: `Words of R-${n}`, textBlocks: null, images: [], files: [], title,
  createdAt: at(minutes), frontAgentId: "l", messageId: `m${n}`, delivery: "accepted", replies: [], notes: [], routes: [], state: "doing", confirmedAt: null,
  cards: [{ sectionId: s.id, key: s.key, title: s.title, live: true, responsible: who(agent), task: { id: task, status: "doing", archived: false, progress: null, progressAt: null, blocker: null }, prs: { items: [] } }],
  progress: { cards: 1, ended: 0 }, lines: [], from: null, proposals: [], ...extra });
// R-87: twenty progress notes, then the user's two follow-ups, the newest with an image; R-85 and R-84 below it.
const s87 = section("yn-273", "Images in the conversation", ownerOf("e273"), "Images under each message.", "YN-273", "e273");
const s85 = section("yn-271", "Two rows apart", ownerOf("e271"), "Two rows apart.", "YN-271", "e271");
const s84 = section("yn-270", "Quieter toolbar", ownerOf("l"), "Toolbar spacing.", "YN-270", "l");
const requests = { requests: [
  request(87, 60, "Images in the conversation", s87, "YN-273", "e273", {
    text: "See the screenshots: the project's answer is needed too.",
    notes: Array.from({ length: 20 }, (_, i) => ({ n: i + 1, note: `Progress update ${i + 1}.`, by: desk, at: at(35 - i) })),
    replies: [follow(1, 50, "Show my images in the conversation too."), follow(2, 10, "And this one, from the phone.", ["ddd4.png"])] }),
  request(85, 30, "Two rows apart", s85, "YN-271", "e271", { notes: [{ n: 1, note: "Split by author.", by: desk, at: at(25), replyTo: null }] }),
  request(84, 90, "Quieter toolbar", s84, "YN-270", "l", { notes: [{ n: 1, note: "On it.", by: desk, at: at(80), replyTo: null }] }),
], hasMore: false, kept: [], installedRelease: { releaseId: "core-20261207-abcdef0", version: "core.41", gitSha: "a".repeat(40) }, mergedAfterInstalled: 0 };
const home = { generatedAt: at(0), order: ["p-dev"], needsYou: [], projects: [{
  project: { id: "p-dev", name: "atlas" }, agents: { working: 2, idle: 1, waiting: 0, error: 0, offline: 0, total: 3 },
  contentEditors: { version: 1, editorAgentIds: ["l"] }, errors: [], pending: [], jobs: [], unseen: 0, missing: [],
  brief: { version: 9, history: [], sections: [s87, s85, s84] } }] };
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" };

const report = { dist, checks: [], failures: [], errors: [], writes: [], unexpected: [], measured: {} };
const ok = (name, cond, detail) => {
  (cond ? report.checks : report.failures).push({ name, detail });
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${cond ? "" : ` ${JSON.stringify(detail).slice(0, 900)}`}`);
};

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });
const VIEWS = {
  short: { viewport: { width: 720, height: 450 }, dsf: 2, phone: false, short: true },
  wide: { viewport: { width: 1440, height: 900 }, dsf: 1, phone: false, short: false },
  phone: { viewport: { width: 390, height: 844 }, dsf: 2, phone: true, short: false },
};

/** One fresh page on `view`, at the project's page, R-87 in the middle of the view. */
async function page(viewName, reduced, { lateImages = 0 } = {}) {
  const view = VIEWS[viewName];
  const context = await browser.newContext({
    viewport: view.viewport, deviceScaleFactor: view.dsf, locale: "zh-CN", timezoneId: "UTC", colorScheme: "light",
    reducedMotion: reduced ? "reduce" : "no-preference", ...(view.phone ? { isMobile: true, hasTouch: true } : {}),
  });
  await context.addInitScript(() => {
    if (window !== window.top) return;
    window.EventSource = class { close() {} addEventListener() {} };
    localStorage.setItem("yuzuno.language", JSON.stringify({ language: "zh-Hans" }));
    localStorage.setItem("yuzuno.appearance", JSON.stringify({ theme: "system" }));
  });
  await context.route("**/*", async (route) => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    if (url.host !== HOST) { report.unexpected.push(req.url()); return route.abort(); }
    if (req.method() !== "GET") {
      if (/\/brief\/(seen|opened)$/.test(path)) return route.fulfill({ json: { ok: true, recorded: true } });
      if (req.method() === "PUT" && /^\/api\/agents\/[\w-]+\/reading$/.test(path)) return route.fulfill({ json: { accepted: true } });
      if (path === "/api/collaboration/github_repositories") return route.fulfill({ json: { repositories: [], links: [] } });
      report.writes.push(`${req.method()} ${path}`);
      return route.fulfill({ status: 500, json: { error: "not answered by this fixture" } });
    }
    if (path === "/api/workspace") return route.fulfill({ json: { workspace: { id: WORKSPACE }, agents, projects, runtime: { connected: true }, defaultCwd: "/w" } });
    if (path === "/api/home") return route.fulfill({ json: home });
    const image = path.match(/^\/api\/projects\/p-dev\/images\/([\w.]+)$/);
    if (image) {
      if (lateImages) await new Promise((r) => setTimeout(r, lateImages));
      const kept = images[image[1]];
      return (kept ? route.fulfill({ body: url.searchParams.get("thumb") === "true" ? kept.thumb : kept.original, contentType: "image/png" })
        : route.fulfill({ status: 404, json: { error: "This image is no longer kept." } })).catch(() => {});
    }
    if (/^\/api\/projects\/p-dev\/requests\/\d+\/updates$/.test(path)) return route.fulfill({ json: { items: [], more: [] } });
    if (path === "/api/projects/p-dev/front-desk") return route.fulfill({ json: { version: 1, agentId: "l", effectiveAgentId: "l" } });
    if (path === "/api/projects/p-dev/requests") return route.fulfill({ json: url.searchParams.get("before") ? { requests: [], hasMore: false } : requests });
    const detail = path.match(/^\/api\/agents\/([\w-]+)$/);
    if (detail) return route.fulfill({ json: { agent: agents.find((a) => a.id === detail[1]), pending: [], messageReceipts: [], artifacts: [], turns: [] } });
    const json = {
      "/api/machines": { machines: [] }, "/api/updates": unmanagedUpdates, "/api/jobs/budget": idleJobsBudget, "/api/jobs": noJobs,
      "/api/jobs/live": noLiveJobs, "/api/ci": noCiRuns, "/api/ci/live": { agents: {} }, "/api/reviews": noReviews, "/api/machine-live": { machines: [] },
      "/api/collaboration/github_repositories": { repositories: [], links: [] }, "/api/executor-templates": { available: [] },
      "/api/catchup": { items: [], generatedAt: at(0), source: "records", coverage: { fromSeq: 0, toSeq: 0 } },
    }[path];
    if (json) return route.fulfill({ json });
    if (path.startsWith("/api/")) return route.fulfill({ json: {} });
    const file = resolve(dist, `.${path === "/" ? "/index.html" : path}`);
    if (!file.startsWith(dist + "/")) return route.fulfill({ status: 404, body: "" });
    try { await route.fulfill({ body: await readFile(file), contentType: types[extname(file)] || "application/octet-stream" }); }
    catch { await route.fulfill({ status: 404, body: "" }); }
  });
  const p = await context.newPage();
  p.on("pageerror", (error) => report.errors.push(`${viewName}: ${error.message}`));
  await p.goto(`http://${HOST}/#/home?w=${WORKSPACE}&p=p-dev`);
  await p.locator('[data-request-block="87"]').waitFor({ timeout: 15000 });
  await p.evaluate(() => document.fonts.ready);
  await p.locator('[data-request-block="87"]').evaluate((el) => el.scrollIntoView({ block: "center" }));
  await p.waitForTimeout(400);
  return { context, page: p, view };
}
const toggleOf = (p) => p.locator('[data-request-block="87"] .request-block-more[data-view="thread"]');
async function openThread(p, view, how) {
  if (how === "keys") { await toggleOf(p).focus(); await p.keyboard.press("Enter"); }
  else if (view.phone) await toggleOf(p).tap();
  else await toggleOf(p).click();
  await p.locator('[data-request-block="87"] .request-thread').waitFor({ timeout: 4000 });
}

/** What is seen of the open conversation (see the top of this file). */
function seenNow() {
  const block = document.querySelector('[data-request-block="87"]');
  const hits = (el, cols = 9, rows = 7) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    let hit = 0;
    for (let i = 0; i < cols; i++) for (let j = 0; j < rows; j++) {
      const t = document.elementFromPoint(r.x + ((i + 0.5) / cols) * r.width, r.y + ((j + 0.5) / rows) * r.height);
      if (t && (t === el || el.contains(t))) hit++;
    }
    return Math.round((hit / (cols * rows)) * 1000) / 1000;
  };
  const shown = (el) => !!el && el.getBoundingClientRect().height > 0 && getComputedStyle(el).visibility !== "hidden";
  const view = document.querySelector(".home-view"), vr = view.getBoundingClientRect();
  const dock = document.querySelector(".home-dock"), dr = shown(dock) ? dock.getBoundingClientRect() : null;
  const jumps = document.querySelector(".home-jumps"), jr = shown(jumps) && getComputedStyle(jumps).position === "sticky" ? jumps.getBoundingClientRect() : null;
  const head = block.querySelector(":scope > .request-block-head"), hr = head.getBoundingClientRect();
  const sticky = getComputedStyle(head).position === "sticky";
  const ol = block.querySelector(".request-thread"), or = ol.getBoundingClientRect();
  const items = [...ol.children].filter(shown), last = items.at(-1), lr = last.getBoundingClientRect();
  const row = block.querySelector(":scope > .request-block-act") ?? block.querySelector(":scope > .request-block-foot");
  const over = (a, b) => (a && b ? Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)) : 0);
  const top = Math.max(vr.top + view.clientTop, jr ? jr.bottom : -Infinity, 0);
  const bottom = Math.min(vr.top + view.clientTop + view.clientHeight, dr ? dr.top : Infinity, innerHeight);
  const r1 = (x) => Math.round(x * 10) / 10;
  return {
    band: [r1(top), r1(bottom)], head: [r1(hr.top), r1(hr.bottom)], sticky, ol: [r1(or.top), r1(or.bottom)], last: [r1(lr.top), r1(lr.bottom)],
    seen: { last: hits(last), title: hits(head.querySelector(".request-block-title")), ol: hits(ol), row: hits(row), toggle: hits(block.querySelector('.request-block-more[data-view="thread"]')) },
    overlap: { head: sticky ? r1(over(or, hr)) : 0, bar: r1(over(or, jr)), dock: r1(over(or, dr)) },
    inBand: or.top >= top - 0.5 && or.bottom <= bottom + 0.5, lastInBand: lr.top >= top - 0.5 && lr.bottom <= bottom + 0.5,
    scrolls: ol.scrollHeight > ol.clientHeight + 1, font: parseFloat(getComputedStyle(last).fontSize), items: items.length,
    focusInThread: ol.contains(document.activeElement), view: r1(view.scrollTop),
  };
}
function seenChecks(name, f, view) {
  report.measured[name] = f;
  ok(`${name}: the newest message is seen whole`, f.seen.last === 1 && f.lastInBand, f);
  ok(`${name}: the block's title is seen`, f.seen.title >= 0.95, f.seen);
  ok(`${name}: the conversation's box is seen whole, under no head, bar or composer`, f.seen.ol >= 0.99 && f.inBand && !f.overlap.head && !f.overlap.bar && !f.overlap.dock, f);
  if (view.short) ok(`${name}: its row of ways in is seen with them, the toggle whole`, f.seen.row >= 0.95 && f.seen.toggle === 1, f.seen);
  ok(`${name}: a long conversation still scrolls in its box`, f.scrolls, f);
  ok(`${name}: the focus is on the line it landed on`, f.focusInThread, f);
}
/** The listeners a landing adds where the user can take over, on the view and on the conversation (CDP). */
async function takeOver(p) {
  const cdp = await p.context().newCDPSession(p);
  const out = {};
  try {
    for (const [name, sel] of [["view", ".home-view"], ["thread", '[data-request-block="87"] .request-thread']]) {
      const { result } = await cdp.send("Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(sel)})` });
      if (!result.objectId) { out[name] = null; continue; }
      const { listeners } = await cdp.send("DOMDebugger.getEventListeners", { objectId: result.objectId });
      out[name] = ["wheel", "touchstart", "keydown", "pointerdown"].map((t) => listeners.filter((l) => l.type === t).length).join(",");
    }
  } finally { await cdp.detach().catch(() => {}); }
  return out;
}
const shot = (p, name) => p.screenshot({ path: join(output, `${name}.png`) });
const fonts = {};

try {
  for (const viewName of Object.keys(VIEWS)) for (const reduced of [false, true]) {
    const name = `${viewName}${reduced ? "-reduced" : ""}`;
    const { context, page: p, view } = await page(viewName, reduced);
    try {
      const before = await takeOver(p);
      await openThread(p, view, "press");
      await p.waitForTimeout(1200);
      const f = await p.evaluate(seenNow);
      seenChecks(`${name} pressed`, f, view);
      fonts[name] = [f.font, f.items];
      await shot(p, `${name}-open`);
      const after = await takeOver(p);
      ok(`${name}: the landing leaves no listener on the view`, after.view === before.view, { before, after });
      await p.waitForTimeout(3600);
      const later = await takeOver(p);
      ok(`${name}: none left on the conversation 4 s on`, later.thread === "0,0,0,0", later);
      // What the first look says is kept above it: scrolled up to, it is seen.
      await p.locator('[data-request-block="87"]').evaluate((el) => el.scrollIntoView({ block: "start" }));
      await p.waitForTimeout(300);
      const look = await p.locator('[data-request-block="87"] > .request-look').evaluate((el) => {
        const r = el.getBoundingClientRect(); let hit = 0;
        for (let i = 0; i < 7; i++) for (let j = 0; j < 3; j++) { const t = document.elementFromPoint(r.x + ((i + 0.5) / 7) * r.width, r.y + ((j + 0.5) / 3) * r.height); if (t && el.contains(t)) hit++; }
        return hit / 21;
      }).catch(() => null);
      ok(`${name}: the first look is kept above it, seen when scrolled up to`, look !== null && look >= 0.9, look);
    } finally { await context.close(); }
  }
  const sizes = Object.values(fonts);
  ok("the same text size and the same lines in every window", sizes.length > 0 && sizes.every(([size, n]) => size === sizes[0][0] && n === sizes[0][1]), fonts);
  // With Enter, and with the newest message's image coming in late.
  for (const [viewName, reduced, how, late] of [["short", false, "keys", 0], ["short", true, "keys", 0], ["wide", false, "keys", 0], ["short", false, "press", 900], ["short", true, "press", 900], ["phone", false, "press", 900]]) {
    const name = `${viewName}${reduced ? "-reduced" : ""} ${late ? "late image" : "Enter"}`;
    const { context, page: p, view } = await page(viewName, reduced, { lateImages: late });
    try {
      await openThread(p, view, how);
      await p.waitForTimeout(late ? 2400 : 1200);
      if (late) ok(`${name}: the image is in`, await p.locator('[data-request-block="87"] .request-thread img').evaluateAll((all) => all.length > 0 && all.every((i) => i.complete && i.naturalWidth > 0)), null);
      seenChecks(name, await p.evaluate(seenNow), view);
      await shot(p, name.replace(/\s+/g, "-"));
    } finally { await context.close(); }
  }
  // The user's wheel in the middle of the landing: the page stays where they left it, nothing left listening.
  for (const viewName of ["short", "wide"]) {
    const { context, page: p, view } = await page(viewName, false);
    try {
      const before = await takeOver(p);
      const box = await p.locator('[data-request-block="87"]').boundingBox();
      await p.mouse.move(box.x + box.width / 2, Math.max(5, Math.min(box.y + 20, view.viewport.height / 3)));
      await openThread(p, view, "press");
      await p.waitForTimeout(70);
      await p.mouse.wheel(0, 120);
      await p.waitForTimeout(150);
      const left = await p.evaluate(() => document.querySelector(".home-view").scrollTop);
      await p.waitForTimeout(900);
      const then = await p.evaluate(() => document.querySelector(".home-view").scrollTop);
      ok(`${viewName} interrupted: the page stays where the wheel left it`, Math.abs(then - left) <= 1, { left, then });
      const after = await takeOver(p);
      ok(`${viewName} interrupted: no listener left on the view`, after.view === before.view, { before, after });
      await p.waitForTimeout(3600);
      const later = await takeOver(p);
      ok(`${viewName} interrupted: none left on the conversation`, later.thread === "0,0,0,0", later);
    } finally { await context.close(); }
  }
  // The keyboard back up from the conversation, its row of ways in scrolled under the stuck head: the control the focus
  // lands on comes out from under it, seen whole.
  for (const reduced of [false, true]) {
    const name = `short${reduced ? "-reduced" : ""} Shift+Tab`;
    const { context, page: p, view } = await page("short", reduced);
    try {
      await openThread(p, view, "press");
      await p.waitForTimeout(1200);
      await p.evaluate(() => { document.querySelector(".home-view").scrollTop += 70; });
      await p.waitForTimeout(300);
      const under = await p.evaluate(() => {
        const b = document.querySelector('[data-request-block="87"]');
        const head = b.querySelector(":scope > .request-block-head").getBoundingClientRect();
        const foot = b.querySelector(":scope > .request-block-foot").getBoundingClientRect();
        return foot.bottom <= head.bottom + 1;
      });
      await p.keyboard.press("Shift+Tab");
      await p.waitForTimeout(reduced ? 300 : 700);
      const f = await p.evaluate(() => {
        const el = document.activeElement, b = document.querySelector('[data-request-block="87"]');
        const r = el.getBoundingClientRect();
        let hit = 0;
        for (let i = 0; i < 5; i++) for (let j = 0; j < 3; j++) {
          const t = document.elementFromPoint(r.x + ((i + 0.5) / 5) * r.width, r.y + ((j + 0.5) / 3) * r.height);
          if (t && (t === el || el.contains(t))) hit++;
        }
        const head = b.querySelector(":scope > .request-block-head").getBoundingClientRect();
        return { on: el.className || el.tagName, inBlock: b.contains(el) && !b.querySelector(":scope > .request-block-head").contains(el), seen: hit / 15, top: r.top, headBottom: head.bottom };
      });
      ok(`${name}: the row was under the head before`, under, under);
      ok(`${name}: the control it lands on comes out from under the head, seen whole`, f.inBlock && f.seen === 1 && f.top >= f.headBottom, f);
    } finally { await context.close(); }
  }
  // Closed again: its head and the toggle pressed stay where they are on every frame.
  for (const [viewName, reduced] of [["short", false], ["short", true], ["wide", false]]) {
    const name = `${viewName}${reduced ? "-reduced" : ""} closed`;
    const { context, page: p, view } = await page(viewName, reduced);
    try {
      await openThread(p, view, "press");
      await p.waitForTimeout(1200);
      await p.evaluate(() => {
        const at = () => { const b = document.querySelector('[data-request-block="87"]'); return [b.querySelector(":scope > .request-block-head").getBoundingClientRect().top, b.querySelector('.request-block-more[data-view="thread"]').getBoundingClientRect().top]; };
        window.__steady = { from: at(), worst: [0, 0], frames: 0 };
        const tick = () => { const now = at(); window.__steady.worst = window.__steady.worst.map((w, i) => Math.max(w, Math.abs(now[i] - window.__steady.from[i]))); if (++window.__steady.frames < 50) requestAnimationFrame(tick); };
        document.addEventListener("click", () => requestAnimationFrame(tick), { capture: true, once: true });
      });
      await (view.phone ? toggleOf(p).tap() : toggleOf(p).click());
      await p.waitForTimeout(1100);
      const steady = await p.evaluate(() => window.__steady);
      ok(`${name}: the head and the toggle stay put on every frame`, steady.frames >= 20 && steady.worst.every((w) => w <= 2), steady);
      await shot(p, name.replace(/\s+/g, "-"));
    } finally { await context.close(); }
  }
} finally {
  await browser.close();
  ok("no page error, nothing written, nothing outside the fixture", !report.errors.length && !report.writes.length && !report.unexpected.length, { errors: report.errors, writes: report.writes, unexpected: report.unexpected });
  await writeFile(join(output, "report.json"), `${JSON.stringify(report, null, 1)}\n`);
  console.log(`${report.checks.length} passed, ${report.failures.length} failed`);
  if (report.failures.length) process.exitCode = 1;
}
