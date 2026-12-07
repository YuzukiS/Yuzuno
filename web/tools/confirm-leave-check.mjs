// R-81 (YN-268) in Chromium, every API answered here (no Core, no daily configuration), through the production build:
// Confirm done, from Home's Needs you and from a request's block on its project's page, says at once that it is asking
// Core and asks once; Core's answer says Confirmed while Core's read still lists the request; once Core's read no
// longer lists it, it fades out as its box closes, what is below moving up into its place, and the focus goes on to
// the next card. Each case is measured frame by frame (height, opacity, the next card's top):
//  - fast: Core answers at once and its read leaves the card out;
//  - slow: Core answers after a while: asking all along, asked once;
//  - confirmed: Core answers but its read still lists the card: Confirmed, until a later read leaves it out;
//  - refused: Core refuses: why is said, the read after it keeps the card, Confirm done asks again;
//  - read first: Core's read leaves the card out before Core answers: it leaves all the same;
//  - refused, then followed up from another window: the refusal takes the press back, so the read that leaves the card
//    out lets it simply go: no leave played, the focus not handed on;
//  - last: the last card goes with the Needs you section;
//  - reduced motion: it goes at once, the focus on as well;
//  - the project page: the block leaves Needs you, then is in Done;
//  - back while it leaves: Core lists it again, delivered again from another window, while it closes (Home and the
//    project page): shown again at once and taking input, its Confirm done asking for the new delivery.
// In English on a desktop (1440) and in Chinese on a phone (390); a short recording of the slow case and the project
// page (WebM, and a GIF where YUZUNO_FFMPEG names ffmpeg).
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> [YUZUNO_BROWSER_BIN=/usr/sbin/chromium] [YUZUNO_FFMPEG=<ffmpeg>] node tools/confirm-leave-check.mjs
// Synthetic names and data only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { idleJobsBudget, noCiRuns, noJobs, noLiveJobs, noReviews, unmanagedUpdates } from "./browser-fixtures.mjs";

assert.ok(process.env.YUZUNO_UI_DIST, "Use an isolated build");
const dist = resolve(process.env.YUZUNO_UI_DIST);
assert.notEqual(dist, resolve("dist"));
assert.ok(process.env.YUZUNO_BROWSER_OUTPUT, "Give an output directory");
const output = resolve(process.env.YUZUNO_BROWSER_OUTPUT);
await mkdir(output, { recursive: true });
const ORIGIN = "http://127.0.0.1:47395";
const WS = "ws-leave";
const report = { task: "YN-268", runs: [], unexpected: [], errors: [] };
const now = Date.now();
const at = (minutes) => new Date(now - minutes * 60_000).toISOString();
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" };

const base = {
  harness: "codex", model: "gpt-6", color: "sage", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0,
  lastSeq: 40, reviewedSeq: 40, goal: "", connectionState: "connected", status: "idle", cwd: "/w/atlas",
};
const agents = [
  { ...base, id: "l", name: "lead-1", kind: "lead", projectId: "p-dev" },
  { ...base, id: "n", name: "notes-1", kind: "lead", projectId: "p-notes", cwd: "/w/notes" },
];
const projects = [
  { id: "p-dev", name: "Atlas app", defaultDirs: {}, createdAt: "", updatedAt: "" },
  { id: "p-notes", name: "Field notes", defaultDirs: {}, createdAt: "", updatedAt: "" },
];
const desk = (agentId, name) => ({ agentId, name });
const note = (projectId, n, text) => ({ kind: "note", text: `${text} (R-${n}, ${projectId})` });
const accept = (projectId, n, title, minutes) => ({
  kind: "request", projectId, projectName: projectId === "p-dev" ? "Atlas app" : "Field notes", agentId: projectId === "p-dev" ? "l" : "n",
  agentName: projectId === "p-dev" ? "lead-1" : "notes-1", n, title, untitled: false, result: note(projectId, n, `${title} is delivered`),
  since: at(minutes), deliveredAt: at(minutes),
});
const request = (projectId, n, title, minutes) => ({
  id: `q-${projectId}-${n}`, n, text: `${title}, please`, textBlocks: null, images: [], files: [], title, createdAt: at(300), messageId: `m-${projectId}-${n}`,
  delivery: "accepted", replies: [], routes: [], cards: [], progress: { cards: 0, ended: 0 }, lines: [], frontAgentId: projectId === "p-dev" ? "l" : "n",
  state: "answered", deliveredAt: at(minutes),
  notes: [{ note: `${title} is delivered (R-${n}, ${projectId})`, by: projectId === "p-dev" ? desk("l", "lead-1") : desk("n", "notes-1"), at: at(minutes) }],
});
const panel = (id, name, editor) => ({
  project: { id, name }, contentEditors: { version: 1, editorAgentIds: [editor] }, agents: { working: 0, idle: 1, waiting: 0, error: 0, offline: 0, total: 1 },
  errors: [], pending: [], jobs: [], missing: [], unseen: 0, brief: { version: 1, sections: [], history: [] },
});
/** A Home whose Needs you lists `items`, and each project's requests. */
const fixture = (items) => {
  const requests = { "p-dev": [], "p-notes": [] };
  for (const item of items) requests[item.projectId].push(request(item.projectId, item.n, item.title, 20));
  for (const list of Object.values(requests)) list.sort((a, b) => b.n - a.n);
  return {
    home: { generatedAt: at(0), order: ["p-dev", "p-notes"], needsYou: items, projects: [panel("p-dev", "Atlas app", "l"), panel("p-notes", "Field notes", "n")] },
    requests,
  };
};

const words = {
  en: { confirm: "Confirm done", confirmed: "Confirmed", failed: "Not confirmed: " },
  "zh-Hans": { confirm: "确认完成", confirmed: "已确认", failed: "没能确认：" },
};
const refusal = "request_changed: R-1 was delivered again since this page showed it; look at what came, then confirm. Nothing was confirmed.";

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });
const runs = [
  { name: "en-1440", viewport: { width: 1440, height: 1000 }, phone: false, language: "en", cases: "all" },
  { name: "zh-phone-390", viewport: { width: 390, height: 844 }, phone: true, language: "zh-Hans", cases: "some" },
];
try {
  for (const run of runs) await check(run);
  await record();
} finally {
  await browser.close();
  await writeFile(join(output, "confirm-leave-check.json"), `${JSON.stringify(report, null, 2)}\n`);
}
assert.deepEqual(report.unexpected, [], "nothing was asked of another host");
assert.deepEqual(report.errors, [], "no page errors");
console.log(`confirm-leave-check: ${report.runs.length} runs, ${report.runs.reduce((n, run) => n + run.checks.length, 0)} checks`);

/** A page on the production build whose API this answers from `state`; Core's answer to a confirmation from `confirmWith`. */
async function open(run, { video = null } = {}) {
  const session = { state: fixture([]), confirms: [], bodies: [], reads: 0, confirmWith: async () => ({ drop: true }), console: [] };
  const context = await browser.newContext({
    viewport: run.viewport,
    locale: run.language === "en" ? "en-US" : "zh-CN",
    timezoneId: "UTC",
    ...(run.phone ? { isMobile: true, hasTouch: true } : {}),
    ...(video ? { recordVideo: { dir: video, size: run.viewport } } : {}),
  });
  await context.addInitScript(({ language, origin }) => {
    // Only the app's own page, its top frame on its origin: not the blank page between cases, nor a framed document
    // (a card's sandboxed page), which have no storage of the app's to write.
    if (window !== window.top || location.origin !== origin) return;
    localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
    window.__sources = [];
    window.EventSource = class {
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        window.__sources.push(this);
        setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 0);
      }
      addEventListener() {}
      close() { this.readyState = 2; }
    };
    window.__emit = (event) => window.__sources.at(-1)?.onmessage?.({ data: JSON.stringify(event), lastEventId: "" });
    // Each frame from now until what `selector` names is gone: its height and opacity, whether it takes input, and the
    // top of what `follows` names, the card that takes its place.
    window.__track = (selector, follows) => {
      const element = document.querySelector(selector);
      const next = follows ? document.querySelector(follows) : null;
      const frames = [];
      const start = performance.now();
      window.__frames = null;
      const tick = () => {
        const t = Math.round(performance.now() - start);
        if (!element?.isConnected || t > 4000) {
          frames.push({ t, gone: !element?.isConnected });
          window.__frames = frames;
          return;
        }
        const box = element.getBoundingClientRect();
        frames.push({ t, h: Math.round(box.height * 10) / 10, o: Math.round(Number(getComputedStyle(element).opacity) * 100) / 100, inert: element.inert, next: next ? Math.round(next.getBoundingClientRect().top * 10) / 10 : null });
        requestAnimationFrame(tick);
      };
      tick();
    };
  }, { language: run.language, origin: ORIGIN });
  await context.route("**/*", async (route) => {
    const req = route.request(), url = new URL(req.url()), method = req.method(), path = url.pathname;
    if (url.origin !== ORIGIN) {
      report.unexpected.push(req.url());
      return route.abort();
    }
    const { state } = session;
    if (path === "/api/workspace") return route.fulfill({ json: { workspace: { id: WS }, agents, projects, runtime: { connected: true }, defaultCwd: "/w" } });
    if (path === "/api/home") {
      session.reads++;
      return route.fulfill({ json: state.home });
    }
    if (path === "/api/home/needs") {
      session.reads++;
      return route.fulfill({ json: { generatedAt: at(0), needsYou: state.home.needsYou } });
    }
    const confirm = path.match(/^\/api\/projects\/([^/]+)\/requests\/(\d+)\/confirm$/);
    if (method === "POST" && confirm) {
      const [, projectId, n] = confirm;
      session.confirms.push(`${projectId}:${n}`);
      session.bodies.push(req.postDataJSON());
      const answer = await session.confirmWith(projectId, Number(n));
      if (answer.refuse) return route.fulfill({ status: 409, json: { error: refusal } });
      const found = state.requests[projectId].find((r) => r.n === Number(n));
      if (answer.drop) leaveOut(state, projectId, Number(n));
      return route.fulfill({ json: { request: { ...found, state: "done", confirmedAt: at(0) } } });
    }
    if (method === "POST" && path === "/api/collaboration/github_repositories") return route.fulfill({ json: { repositories: [], links: [] } });
    if (method === "POST" && /^\/api\/projects\/[^/]+\/brief\/(opened|seen)$/.test(path)) return route.fulfill({ json: { recorded: true } });
    if (method !== "GET") {
      if (/^\/api\/agents\/\w+\/review$/.test(path)) return route.fulfill({ json: {} });
      return route.fulfill({ status: 500, json: { error: "not answered by this fixture" } });
    }
    const requests = path.match(/^\/api\/projects\/([^/]+)\/requests$/);
    if (requests) return route.fulfill({ json: { requests: state.requests[requests[1]] ?? [], hasMore: false } });
    const deskOf = path.match(/^\/api\/projects\/([^/]+)\/front-desk$/);
    if (deskOf) {
      const agentId = deskOf[1] === "p-dev" ? "l" : "n";
      return route.fulfill({ json: { version: 1, agentId, effectiveAgentId: agentId } });
    }
    if (/^\/api\/agents\/\w+\/(codex\/usage|codex\/mcp|conversation\/inputs)$/.test(path))
      return route.fulfill({ status: 404, json: { error: "not in the fixture" } });
    const detail = path.match(/^\/api\/agents\/(\w+)$/);
    if (detail) return route.fulfill({ json: { agent: agents.find((a) => a.id === detail[1]), pending: [], messageReceipts: [], artifacts: [], turns: [] } });
    const json = {
      "/api/machines": { machines: [] }, "/api/updates": unmanagedUpdates, "/api/jobs/budget": idleJobsBudget,
      "/api/jobs": noJobs, "/api/jobs/live": noLiveJobs, "/api/ci": noCiRuns, "/api/ci/live": noCiRuns, "/api/reviews": noReviews,
      "/api/machine-live": { machines: [] }, "/api/brief-refreshes": { total: { cards: 0, active: 0, weeklyRuns: 0 }, items: [] },
      "/api/workspace/backup/last-run": { lastRun: null },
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
  const answered404 = (message) => /\/api\/agents\/\w+\/(codex\/usage|codex\/mcp|conversation\/inputs)\b/.test(message.location()?.url ?? "");
  page.on("console", (message) => message.type() === "error" && !answered404(message) && session.console.push(message.text().slice(0, 300)));
  return { context, page, session };
}

/** Core confirmed R-n: its reads no longer list it in Needs you, and its request is done. */
function leaveOut(state, projectId, n) {
  state.home.needsYou = state.home.needsYou.filter((item) => !(item.kind === "request" && item.projectId === projectId && item.n === n));
  const found = state.requests[projectId].find((r) => r.n === n);
  if (found) Object.assign(found, { state: "done", confirmedAt: at(0) });
}

/** Until `predicate` holds, on this side (what the route counted), for at most `ms`. */
async function until(predicate, label, ms = 5_000) {
  for (const end = Date.now() + ms; !predicate(); ) {
    assert.ok(Date.now() < end, `${label} should come`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A gate the route holds Core's answer behind until it is opened. */
function gate() {
  let open;
  const held = new Promise((resolve) => (open = resolve));
  return { held, open: () => open() };
}

/** What the frames say of a leave: it played (frames between whole and gone), or went at once. */
function leaveOf(frames) {
  // The frame that ends the watch (gone, or out of time) has no box.
  const shown = frames.filter((f) => !f.gone && f.h !== undefined);
  const whole = Math.max(...shown.map((f) => f.h));
  const moving = shown.filter((f) => f.h < whole - 0.5 || f.o < 0.99);
  const end = frames.at(-1);
  const between = moving.filter((f) => f.h > 0.5 && f.h < whole - 0.5 && f.o > 0.01 && f.o < 0.99);
  const nexts = moving.map((f) => f.next).filter((top) => top !== null);
  return {
    gone: !!end.gone, whole, frames: frames.length, movingFrames: moving.length, betweenFrames: between.length,
    started: moving[0]?.t ?? null, lasted: moving.length ? end.t - moving[0].t : 0,
    inert: moving.length ? moving.every((f) => f.inert) : null,
    nextMovedUp: nexts.length > 1 ? nexts.every((top, i) => i === 0 || top <= nexts[i - 1] + 0.5) && nexts.at(-1) < nexts[0] : null,
    nextBetween: nexts.length > 2 ? nexts.filter((top) => top < nexts[0] - 0.5 && top > nexts.at(-1) + 0.5).length : 0,
  };
}

async function check(run) {
  const result = { run: run.name, checks: [], shots: [] };
  report.runs.push(result);
  const pass = (name, extra = {}) => {
    result.checks.push({ name, ...extra });
    console.log(`PASS [${run.name}] ${name}`);
  };
  const w = words[run.language];
  const { context, page, session } = await open(run);
  const shot = async (name) => {
    const file = `${run.name}-${name}.png`;
    await page.screenshot({ path: join(output, file) });
    result.shots.push(file);
  };
  const card = (projectId, n) => page.locator(`.home-needs-you [data-needs-you="request:${projectId}:${n}"]`);
  const confirmOf = (projectId, n) => card(projectId, n).locator('[data-action="confirm"]');
  const cardSelector = (projectId, n) => `.home-needs-you [data-needs-you="request:${projectId}:${n}"]`;
  /** Home afresh with Needs you listing `items`. */
  const home = async (items, project = null) => {
    session.state = fixture(items);
    session.confirms = [];
    session.bodies = [];
    session.confirmWith = async () => ({ drop: true });
    await page.goto("about:blank");
    await page.goto(`${ORIGIN}/#/home?w=${WS}${project ? `&p=${project}` : ""}`);
    if (!project) await card(items[0].projectId, items[0].n).waitFor({ timeout: 15_000 });
  };
  const frames = async () => {
    await page.waitForFunction(() => window.__frames !== null, null, { timeout: 10_000 });
    return page.evaluate(() => window.__frames);
  };
  const focused = () => page.evaluate(() => {
    const el = document.activeElement;
    return { tag: el?.tagName ?? null, needsYou: el?.dataset?.needsYou ?? null, id: el?.id ?? null, block: el?.closest?.("[data-request-block]")?.dataset.requestBlock ?? null,
      title: el?.classList?.contains("request-block-title") ?? false, project: el?.closest?.("[data-project-row]")?.dataset.projectRow ?? null };
  });
  const press = async (locator) => {
    // By the keyboard, as a keyboard user does: the focus is on Confirm done.
    await locator.focus();
    await page.keyboard.press("Enter");
  };
  const two = [accept("p-dev", 1, "Settings page layout", 25), accept("p-notes", 1, "Summarise the June visits", 15)];
  const all = run.cases === "all";
  try {
    // 1. fast: Core answers at once, its read leaves the card out; it fades out as its box closes, the next card moving
    //    up into its place; the focus goes on to the next card.
    await home(two);
    await page.evaluate((s) => window.__track(s[0], s[1]), [cardSelector("p-dev", 1), cardSelector("p-notes", 1)]);
    await press(confirmOf("p-dev", 1));
    const fast = leaveOf(await frames());
    assert.ok(fast.gone, JSON.stringify(fast));
    assert.ok(fast.betweenFrames >= 3, `it fades and closes over frames: ${JSON.stringify(fast)}`);
    assert.ok(fast.lasted >= 150 && fast.lasted <= 1500, `about --motion-medium: ${JSON.stringify(fast)}`);
    assert.equal(fast.inert, true, "it takes no input while it leaves");
    assert.equal(fast.nextMovedUp, true, `the next card moves up into its place: ${JSON.stringify(fast)}`);
    assert.ok(fast.nextBetween >= 2, `smoothly, through the places between: ${JSON.stringify(fast)}`);
    assert.deepEqual(session.confirms, ["p-dev:1"]);
    assert.equal((await focused()).needsYou, "request:p-notes:1", "the focus goes on to the next card");
    assert.equal(await card("p-notes", 1).count(), 1);
    pass("fast: Core answers, its read leaves it out; it fades out as it closes, the next card moves up, the focus on to it", fast);

    // 2. confirmed: Core answers, its read still lists the card: Confirmed, nothing to press again, until a later read.
    await home(two);
    session.confirmWith = async () => ({ drop: false });
    const reads = session.reads;
    await press(confirmOf("p-dev", 1));
    await page.locator(`${cardSelector("p-dev", 1)} [data-action="confirm"][data-confirmed]`).waitFor({ timeout: 5_000 });
    await until(() => session.reads > reads, "Core's read after its answer");
    await page.waitForTimeout(300);
    assert.equal(await card("p-dev", 1).count(), 1, "still listed: still there");
    assert.equal((await confirmOf("p-dev", 1).textContent()).trim(), w.confirmed);
    assert.equal(await confirmOf("p-dev", 1).isDisabled(), true);
    await shot("confirmed");
    const fits = await page.evaluate(() => ({ page: document.scrollingElement.scrollWidth, window: innerWidth }));
    assert.ok(fits.page <= fits.window + 1, JSON.stringify(fits));
    await confirmOf("p-dev", 1).click({ force: true, timeout: 2_000 }).catch(() => undefined);
    assert.deepEqual(session.confirms, ["p-dev:1"], "nothing asked again");
    await page.evaluate((s) => window.__track(s[0], s[1]), [cardSelector("p-dev", 1), cardSelector("p-notes", 1)]);
    leaveOut(session.state, "p-dev", 1);
    await page.evaluate(() => window.__emit({ type: "workspace.changed", scope: "requests", projectId: "p-dev" }));
    const later = leaveOf(await frames());
    assert.ok(later.gone && later.betweenFrames >= 3, JSON.stringify(later));
    pass(`confirmed: "${w.confirmed}" while Core's read lists it, nothing asked again; a later read lets it leave`, { later, fits });

    if (all) {
      // 3. slow: asking all along, once, however often it is pressed; it leaves once Core answers and its read leaves it out.
      await home(two);
      const slow = gate();
      session.confirmWith = async () => (await slow.held, { drop: true });
      await press(confirmOf("p-dev", 1));
      await confirmOf("p-dev", 1).locator(".spin").waitFor({ timeout: 2_000 });
      assert.equal(await confirmOf("p-dev", 1).isDisabled(), true);
      assert.equal(await card("p-dev", 1).getByRole("button", { name: /^Follow up/ }).isDisabled(), true);
      await shot("asking");
      await page.keyboard.press("Enter");
      await confirmOf("p-dev", 1).click({ force: true, timeout: 2_000 }).catch(() => undefined);
      await page.waitForTimeout(1200);
      assert.equal(await confirmOf("p-dev", 1).locator(".spin").count(), 1, "still asking after 1.2 s");
      assert.deepEqual(session.confirms, ["p-dev:1"], "asked once");
      await page.evaluate((s) => window.__track(s[0], s[1]), [cardSelector("p-dev", 1), cardSelector("p-notes", 1)]);
      slow.open();
      const slowly = leaveOf(await frames());
      assert.ok(slowly.gone && slowly.betweenFrames >= 3, JSON.stringify(slowly));
      pass("slow: asking all along and asked once; it leaves once Core answers", slowly);

      // 4. refused: why is said, the read after it keeps the card, Confirm done asks again and it then leaves.
      await home(two);
      let refuse = true;
      session.confirmWith = async () => (refuse ? { refuse: true } : { drop: true });
      const before = session.reads;
      await press(confirmOf("p-dev", 1));
      const alert = card("p-dev", 1).getByRole("alert");
      await alert.waitFor({ timeout: 5_000 });
      assert.equal((await alert.textContent()).trim(), `${w.failed}${refusal}`);
      await until(() => session.reads > before, "Core's read after the refusal");
      await page.waitForTimeout(300);
      assert.equal(await card("p-dev", 1).count(), 1, "still listed: still there");
      assert.equal(await confirmOf("p-dev", 1).isDisabled(), false, "to confirm again");
      await shot("refused");
      refuse = false;
      await page.evaluate((s) => window.__track(s), [cardSelector("p-dev", 1)]);
      await confirmOf("p-dev", 1).click();
      const retried = leaveOf(await frames());
      assert.ok(retried.gone && retried.betweenFrames >= 3, JSON.stringify(retried));
      assert.deepEqual(session.confirms, ["p-dev:1", "p-dev:1"]);
      pass("refused: why is said, the card stays for the read after it; confirmed again, it leaves", retried);

      // 5. read first: Core's read leaves the card out before Core answers: it leaves all the same, asking meanwhile.
      await home(two);
      const late = gate();
      session.confirmWith = async () => (await late.held, { drop: true });
      await press(confirmOf("p-dev", 1));
      await confirmOf("p-dev", 1).locator(".spin").waitFor({ timeout: 2_000 });
      await page.evaluate((s) => window.__track(s[0], s[1]), [cardSelector("p-dev", 1), cardSelector("p-notes", 1)]);
      leaveOut(session.state, "p-dev", 1);
      await page.evaluate(() => window.__emit({ type: "workspace.changed", scope: "requests", projectId: "p-dev" }));
      const first = leaveOf(await frames());
      assert.ok(first.gone && first.betweenFrames >= 3 && first.nextMovedUp, JSON.stringify(first));
      assert.equal((await focused()).needsYou, "request:p-notes:1");
      late.open();
      await page.waitForTimeout(300);
      pass("read first: Core's read leaves it out before its answer; it leaves all the same, the focus on", first);

      // 5b. refused, then followed up from another window: Core's refusal took the press back, so the read that leaves
      // the card out lets it simply go: no leave played, the focus not handed to the next card.
      await home(two);
      session.confirmWith = async () => ({ refuse: true });
      const beforeRefusal = session.reads;
      await press(confirmOf("p-dev", 1));
      await card("p-dev", 1).getByRole("alert").waitFor({ timeout: 5_000 });
      await until(() => session.reads > beforeRefusal, "Core's read after the refusal");
      await page.waitForTimeout(300);
      assert.equal(await card("p-dev", 1).count(), 1, "still listed: still there");
      await confirmOf("p-dev", 1).focus();
      await page.evaluate((s) => window.__track(s[0], s[1]), [cardSelector("p-dev", 1), cardSelector("p-notes", 1)]);
      // Followed up, not confirmed: Core's reads no longer list it in Needs you.
      session.state.home.needsYou = session.state.home.needsYou.filter((item) => !(item.projectId === "p-dev" && item.n === 1));
      await page.evaluate(() => window.__emit({ type: "workspace.changed", scope: "requests", projectId: "p-dev" }));
      const plain = leaveOf(await frames());
      assert.ok(plain.gone, JSON.stringify(plain));
      assert.equal(plain.betweenFrames, 0, `no confirmation's leave: ${JSON.stringify(plain)}`);
      const afterPlain = await focused();
      assert.notEqual(afterPlain.needsYou, "request:p-notes:1", `the focus not handed to the next card: ${JSON.stringify(afterPlain)}`);
      assert.equal(afterPlain.tag, "BODY", JSON.stringify(afterPlain));
      pass("refused, then followed up from another window: it simply goes, no leave played, the focus not handed on", plain);

      // 6. last: the last card goes with the section; Home hides Needs you's empty place, so the focus goes on to what
      // follows it, the first project.
      await home([two[0]]);
      await page.evaluate(() => window.__track(".home-needs-you"));
      await press(confirmOf("p-dev", 1));
      const last = leaveOf(await frames());
      assert.ok(last.gone && last.betweenFrames >= 3, JSON.stringify(last));
      assert.equal((await focused()).project, "p-dev", JSON.stringify(await focused()));
      pass("last: the Needs you section closes with its last card, the focus on to the first project", last);

      // 7. reduced motion: nothing plays; it goes once Core's read leaves it out, the focus on as well.
      await page.emulateMedia({ reducedMotion: "reduce" });
      await home(two);
      await page.evaluate((s) => window.__track(s[0], s[1]), [cardSelector("p-dev", 1), cardSelector("p-notes", 1)]);
      await press(confirmOf("p-dev", 1));
      const still = leaveOf(await frames());
      assert.ok(still.gone, JSON.stringify(still));
      assert.equal(still.betweenFrames, 0, `nothing between whole and gone: ${JSON.stringify(still)}`);
      assert.equal((await focused()).needsYou, "request:p-notes:1");
      await page.emulateMedia({ reducedMotion: "no-preference" });
      pass("reduced motion: it goes at once, the focus on", still);
    }

    if (all) {
      // 9. back while it leaves: Core lists it again, delivered again from another window, while it closes: shown again
      //    at once, taking input; Confirm done asks for the new delivery.
      await home(two);
      await press(confirmOf("p-dev", 1));
      await page.waitForFunction((s) => {
        const el = document.querySelector(s);
        if (el?.inert) el.__leaving = true;
        return !!el?.inert;
      }, cardSelector("p-dev", 1), { timeout: 5_000 });
      const again = accept("p-dev", 1, "Settings page layout", 1);
      session.state.home.needsYou.unshift(again);
      Object.assign(session.state.requests["p-dev"].find((r) => r.n === 1), { state: "answered", confirmedAt: null, deliveredAt: again.deliveredAt });
      await page.evaluate(() => window.__emit({ type: "workspace.changed", scope: "requests", projectId: "p-dev" }));
      const shownAgain = (s) => {
        const el = document.querySelector(s);
        const button = el?.querySelector('[data-action="confirm"]');
        return !!el && !el.inert && Number(getComputedStyle(el).opacity) === 1 && el.getBoundingClientRect().height > 40 && !!button && !button.disabled && !button.hasAttribute("data-confirmed");
      };
      await page.waitForFunction(shownAgain, cardSelector("p-dev", 1), { timeout: 5_000 });
      await page.waitForTimeout(500);
      assert.ok(await page.evaluate(shownAgain, cardSelector("p-dev", 1)), "still shown, taking input, after its leave's time");
      const reused = await page.evaluate((s) => document.querySelector(s).__leaving === true, cardSelector("p-dev", 1));
      await confirmOf("p-dev", 1).click();
      await until(() => session.confirms.length === 2, "Confirm done asks again");
      assert.equal(session.bodies[1].deliveredAt, again.deliveredAt, "for the new delivery");
      await card("p-dev", 1).waitFor({ state: "detached", timeout: 5_000 });
      pass("back while it leaves (Home): shown again at once, taking input; Confirm done asks for the new delivery", { reused });

      // 10. The same on the project page.
      await home([accept("p-dev", 2, "Export as CSV", 10), accept("p-dev", 1, "Settings page layout", 25)], "p-dev");
      const needsBlock = '[data-project-home="p-dev"] .request-group[data-group="needs"] [data-request-block="2"]';
      await page.locator(needsBlock).waitFor({ timeout: 15_000 });
      await press(page.locator(`${needsBlock} .request-block-action[data-action="confirm"]`));
      await page.waitForFunction((s) => {
        const el = document.querySelector(s);
        if (el?.inert) el.__leaving = true;
        return !!el?.inert;
      }, needsBlock, { timeout: 5_000 });
      const redelivered = at(1);
      Object.assign(session.state.requests["p-dev"].find((r) => r.n === 2), { state: "answered", confirmedAt: null, deliveredAt: redelivered });
      await page.evaluate(() => window.__emit({ type: "workspace.changed", scope: "requests", projectId: "p-dev" }));
      const blockAgain = (s) => {
        const el = document.querySelector(s);
        const button = el?.querySelector('.request-block-action[data-action="confirm"]');
        return !!el && !el.inert && Number(getComputedStyle(el).opacity) === 1 && el.getBoundingClientRect().height > 40 && !!button && !button.disabled && !button.hasAttribute("data-confirmed");
      };
      await page.waitForFunction(blockAgain, needsBlock, { timeout: 5_000 });
      await page.waitForTimeout(500);
      assert.ok(await page.evaluate(blockAgain, needsBlock), "still shown in Needs you, taking input, after its leave's time");
      const blockReused = await page.evaluate((s) => document.querySelector(s).__leaving === true, needsBlock);
      await page.locator(`${needsBlock} .request-block-action[data-action="confirm"]`).click();
      await until(() => session.confirms.length === 2, "Confirm done asks again");
      assert.equal(session.bodies[1].deliveredAt, redelivered, "for the new delivery");
      pass("back while it leaves (project page): shown again in Needs you, taking input; Confirm done asks for the new delivery", { reused: blockReused });
    }

    // 8. The project page: the block leaves Needs you as it closes, then is in Done; the focus on to the next block.
    await home([accept("p-dev", 2, "Export as CSV", 10), accept("p-dev", 1, "Settings page layout", 25)], "p-dev");
    const block = (n, group = "needs") => `[data-project-home="p-dev"] .request-group[data-group="${group}"] [data-request-block="${n}"]`;
    await page.locator(block(2)).waitFor({ timeout: 15_000 });
    await page.locator(block(1)).waitFor({ timeout: 5_000 });
    await page.evaluate((s) => window.__track(s[0], s[1]), [block(2), block(1)]);
    await press(page.locator(`${block(2)} .request-block-action[data-action="confirm"]`));
    const moved = leaveOf(await frames());
    assert.ok(moved.gone && moved.betweenFrames >= 3 && moved.nextMovedUp, JSON.stringify(moved));
    await page.locator(block(2, "done")).waitFor({ state: "attached", timeout: 5_000 });
    assert.equal(await page.locator('[data-project-home="p-dev"] [data-request-block="2"]').count(), 1, "drawn once");
    const onPage = await focused();
    assert.deepEqual([onPage.block, onPage.title], ["1", true], "the focus on to the next block's title");
    await shot("project-page-after");
    pass("project page: the block closes out of Needs you, then is in Done; the focus on to the next block", moved);
  } catch (error) {
    await page.screenshot({ path: join(output, `${run.name}-failure.png`) }).catch(() => undefined);
    result.failure = { message: String(error.message).split("\n")[0], url: page.url(), console: session.console };
    throw error;
  } finally {
    await context.close();
  }
}

/** A short recording to watch: Home's slow case, then the project page, in English at a small desktop size. */
async function record() {
  const run = { name: "recording", viewport: { width: 960, height: 640 }, phone: false, language: "en" };
  const dir = join(output, "recording-raw");
  await rm(dir, { recursive: true, force: true });
  const { context, page, session } = await open(run, { video: dir });
  try {
    session.state = fixture([accept("p-dev", 1, "Settings page layout", 25), accept("p-notes", 1, "Summarise the June visits", 15), accept("p-dev", 2, "Export as CSV", 10)]);
    const slow = gate();
    session.confirmWith = async () => (await slow.held, { drop: true });
    await page.goto(`${ORIGIN}/#/home?w=${WS}`);
    const first = page.locator('.home-needs-you [data-needs-you="request:p-dev:1"] [data-action="confirm"]');
    await first.waitFor({ timeout: 15_000 });
    await page.waitForTimeout(700);
    await first.click();
    await page.waitForTimeout(900);
    slow.open();
    await page.locator('.home-needs-you [data-needs-you="request:p-dev:1"]').waitFor({ state: "detached", timeout: 5_000 });
    await page.waitForTimeout(900);
    session.confirmWith = async () => ({ drop: true });
    await page.goto(`${ORIGIN}/#/home?w=${WS}&p=p-dev`);
    const block = page.locator('[data-project-home="p-dev"] .request-group[data-group="needs"] [data-request-block="2"] .request-block-action[data-action="confirm"]');
    await block.waitFor({ timeout: 15_000 });
    await page.waitForTimeout(700);
    await block.click();
    await page.locator('[data-project-home="p-dev"] .request-group[data-group="done"] [data-request-block="2"]').waitFor({ state: "attached", timeout: 5_000 });
    await page.waitForTimeout(900);
  } finally {
    await context.close();
  }
  const [raw] = (await readdir(dir)).filter((name) => name.endsWith(".webm"));
  assert.ok(raw, "a recording");
  await rename(join(dir, raw), join(output, "confirm-leave.webm"));
  await rm(dir, { recursive: true, force: true });
  const ffmpeg = process.env.YUZUNO_FFMPEG;
  if (ffmpeg) {
    execFileSync(ffmpeg, ["-loglevel", "error", "-y", "-i", join(output, "confirm-leave.webm"), "-vf",
      "fps=25,scale=720:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4", join(output, "confirm-leave.gif")]);
  }
  report.recording = { webm: "confirm-leave.webm", gif: ffmpeg ? "confirm-leave.gif" : null };
  console.log("PASS [recording] Home's slow case and the project page recorded");
}
