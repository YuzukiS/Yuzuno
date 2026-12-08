// R-84 (YN-270) in Chromium, every API answered here (no Core, no daily configuration), through the production build:
// what happens after the user answers an Ask.
//  ① The project page: answering a request's last open Ask takes it out of the count at once; Core's read says it is
//    answered, and the block says "Answered" in its place as it leaves Needs you for In progress, the focus going on to
//    the next block; under reduced motion it goes at once. Home's Needs you lets an answered Ask go the same way.
//  ② The answer card says what the reply's receipt says now: queued, then not confirmed (a late receipt), with its
//    conversation and Send again, which sends the same answer once; then delivered, with nothing to do.
//  ③ An open Ask whose task has ended stays the user's to answer and says its task has ended.
// In English on a desktop (1440) and in Chinese on a phone (390); a short recording of ① on the project page (WebM,
// and a GIF where YUZUNO_FFMPEG names ffmpeg). One still of the leave is taken with the page's animations slowed
// tenfold (CDP Animation.setPlaybackRate) so that "Answered" can be seen; every measurement runs at normal speed.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> [YUZUNO_BROWSER_BIN=/usr/sbin/chromium] [YUZUNO_FFMPEG=<ffmpeg>] node tools/ask-follow-through-check.mjs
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
const ORIGIN = "http://127.0.0.1:47396";
const WS = "ws-follow";
const report = { task: "YN-270", runs: [], unexpected: [], errors: [] };
const now = Date.now();
const at = (minutes) => new Date(now - minutes * 60_000).toISOString();
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" };

const base = {
  harness: "codex", model: "gpt-6", color: "sage", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0,
  lastSeq: 40, reviewedSeq: 40, goal: "", connectionState: "connected", status: "idle", cwd: "/w/atlas", projectId: "p-dev",
};
const buildTask = { id: "YN-7", title: "Package the desktop app", shortName: "Package app", status: "doing", archived: false };
const iconTask = { id: "YN-9", title: "Tidy the icons", shortName: "Icons", status: "done", archived: false };
const agents = [
  { ...base, id: "l", name: "lead-1", kind: "lead" },
  { ...base, id: "x", name: "YN-7 · Package app", kind: "executor", status: "working",
    executor: { state: "running", agentId: "x", task: { id: "YN-7", title: buildTask.title, shortName: buildTask.shortName }, dispatchedAt: at(90) } },
];
const projects = [{ id: "p-dev", name: "Atlas app", defaultDirs: {}, createdAt: "", updatedAt: "" }];
const lead = { agentId: "l", name: "lead-1", state: "active" };
const builder = { agentId: "x", name: "YN-7 · Package app", kind: "executor", state: "running" };

/** What the page says, in each language: the Ask's words are the fixture's own, in the language of the run. */
const words = {
  en: {
    question: "Install both versions side by side?", title: "Install both versions?", both: "Allow, install both", one: "Only the new one",
    colourTitle: "Which accent colour?", colour: "Blue or green for the new icons?",
    answered: "Answered", queued: "Queued for YN-7 · Package app", unknown: "Not confirmed delivered to YN-7 · Package app",
    delivered: "Delivered to YN-7 · Package app", view: "View in conversation", again: "Send again", ended: /Its task YN-9 is done/,
    refresh: "Refresh Home",
  },
  "zh-Hans": {
    question: "新旧两个版本并排安装吗？", title: "两个版本都装吗？", both: "允许，两版都装", one: "只装新版",
    colourTitle: "用哪个强调色？", colour: "新图标用蓝色还是绿色？",
    answered: "已回答", queued: "已排队，等 YN-7 · Package app 接收", unknown: "未确认送达 YN-7 · Package app",
    delivered: "已送达 YN-7 · Package app", view: "在对话中查看", again: "再发一次", ended: /所属任务 YN-9 已完成/,
    refresh: "刷新 Home",
  },
};

const ids = { spec: 21, question: 22, icons: 23, colour: 24 };
const body = (text) => ({ root: "body", elements: { body: { type: "BriefBody", props: {}, children: ["text"] }, text: { type: "Markdown", props: { text } } } });
const section = (key, kind, title, extra = {}) => ({ id: ids[key], key, kind, title, version: 1, owner: lead, updatedAt: at(20),
  updatedTurnId: null, body: body(`${title}.`), attachments: [], refs: {}, seen: { version: 1, at: at(10) }, history: false, ...extra });
const routed = (key, title, task, responsible) => ({ sectionId: ids[key], key, title, live: true, task: { id: task.id, status: task.status, archived: false }, responsible });
const request = (n, title, cards, ended) => ({
  id: `q-${n}`, n, text: `${title}, please`, textBlocks: null, images: [], files: [], title, createdAt: at(300 - n), messageId: `m-${n}`,
  delivery: "accepted", replies: [], routes: [], cards, progress: { cards: 1, ended }, lines: [], frontAgentId: "l", state: "doing",
  notes: [{ note: `${title}: on it.`, by: { agentId: "l", name: "lead-1" }, at: at(200) }],
});

/** Core's state for a run: R-1's task YN-7 goes on and asks whether to install both versions; R-2's task YN-9 is done
 * while its Ask is still open. */
function fixture(w) {
  const options = [{ id: "both", label: w.both }, { id: "one", label: w.one }];
  const question = section("question", "ask", w.title, {
    ask: { question: w.question, reply: { options }, state: "open" }, card: { task: buildTask, responsible: builder } });
  const colour = section("colour", "ask", w.colourTitle, {
    ask: { question: w.colour, reply: { freeText: true }, state: "open" }, card: { task: iconTask, responsible: null } });
  return {
    options, question,
    home: {
      generatedAt: at(0), order: ["p-dev"],
      needsYou: [
        { kind: "ask", projectId: "p-dev", agentId: "x", agentName: builder.name, sectionKey: "question", title: w.title, since: at(30) },
        { kind: "ask", projectId: "p-dev", agentId: "l", agentName: "lead-1", sectionKey: "colour", title: w.colourTitle, since: at(40) },
      ],
      projects: [{
        project: { id: "p-dev", name: "Atlas app" }, contentEditors: { version: 1, editorAgentIds: ["l"] },
        agents: { working: 1, idle: 1, waiting: 0, error: 0, offline: 0, total: 2 }, errors: [], pending: [], jobs: [], missing: [], unseen: 0,
        brief: { version: 5, sections: [
          section("spec", "status", "Packaging", { status: { asOf: at(5), validFor: 86_400, stale: false }, card: { task: buildTask, responsible: builder } }),
          question,
          section("icons", "report", "Icon notes", { card: { task: iconTask, responsible: null } }),
          colour,
        ], history: [] },
      }],
    },
    requests: [
      request(2, "Tidy the icons", [routed("icons", "Icon notes", iconTask, null)], 1),
      request(1, "Ship the desktop build", [routed("spec", "Packaging", buildTask, builder)], 0),
    ],
  };
}

/** Core has the reply: that version of the Ask is replied, as the user gave it, its receipt `delivery`; Needs you no
 * longer lists it. */
function replied(state, choice, delivery) {
  const ask = state.question.ask;
  const label = state.options.find((option) => option.id === choice).label;
  Object.assign(ask, {
    state: "replied", repliedAt: at(0), replyText: label, delivery: { status: delivery, agentId: "x" },
    replySnapshot: { format: 1, projectName: "Atlas app", sectionKind: "ask", title: state.question.title, question: ask.question,
      options: state.options.map((option) => option.label), choice: { id: choice, label }, text: null, form: null },
  });
  state.home.needsYou = state.home.needsYou.filter((item) => item.sectionKey !== "question");
}

const browser = await chromium.launch({ headless: true, executablePath: process.env.YUZUNO_BROWSER_BIN || "/usr/sbin/chromium" });
const runs = [
  { name: "en-1440", viewport: { width: 1440, height: 1000 }, phone: false, language: "en" },
  { name: "zh-phone-390", viewport: { width: 390, height: 844 }, phone: true, language: "zh-Hans" },
];
try {
  for (const run of runs) await check(run);
  await record();
} finally {
  await browser.close();
  await writeFile(join(output, "ask-follow-through-check.json"), `${JSON.stringify(report, null, 2)}\n`);
}
assert.deepEqual(report.unexpected, [], "nothing was asked of another host");
assert.deepEqual(report.errors, [], "no page errors");
console.log(`ask-follow-through-check: ${report.runs.length} runs, ${report.runs.reduce((n, run) => n + run.checks.length, 0)} checks`);

/** A page on the production build whose API this answers from `session.state`. */
async function open(run, { video = null } = {}) {
  const w = words[run.language];
  const session = { state: fixture(w), replies: [], reads: 0, delivery: "queued", console: [] };
  const context = await browser.newContext({
    viewport: run.viewport,
    locale: run.language === "en" ? "en-US" : "zh-CN",
    timezoneId: "UTC",
    ...(run.phone ? { isMobile: true, hasTouch: true } : {}),
    ...(video ? { recordVideo: { dir: video, size: run.viewport } } : {}),
  });
  await context.addInitScript(({ language, origin }) => {
    if (window !== window.top || location.origin !== origin) return;
    localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
    window.EventSource = class {
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 0);
      }
      addEventListener() {}
      close() { this.readyState = 2; }
    };
    // Each frame until what `selector` names is gone: its height and opacity, whether it takes input, and whether it
    // says it is answered.
    window.__track = (selector) => {
      const element = document.querySelector(selector);
      const frames = [];
      const start = performance.now();
      window.__frames = null;
      const tick = () => {
        const t = Math.round(performance.now() - start);
        if (!element?.isConnected || t > 6000) {
          frames.push({ t, gone: !element?.isConnected });
          window.__frames = frames;
          return;
        }
        const box = element.getBoundingClientRect();
        frames.push({ t, h: Math.round(box.height * 10) / 10, o: Math.round(Number(getComputedStyle(element).opacity) * 100) / 100,
          inert: element.inert, answered: !!element.querySelector(".request-block-answered") });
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
    if (path === "/api/home/needs") return route.fulfill({ json: { generatedAt: at(0), needsYou: state.home.needsYou } });
    if (method === "POST" && path === "/api/projects/p-dev/brief/reply") {
      const sent = req.postDataJSON();
      session.replies.push(sent);
      // As Core: the reply is accepted, marks that version of the Ask replied, and its receipt says it is queued.
      if (sent.key === "question" && sent.choice) replied(state, sent.choice, session.delivery);
      return route.fulfill({ json: { input: { ...sent, expectedTurnId: null, question: null }, status: "accepted", turnId: "t2", error: null } });
    }
    if (method === "POST" && path === "/api/collaboration/github_repositories") return route.fulfill({ json: { repositories: [], links: [] } });
    if (method === "POST" && /^\/api\/projects\/[^/]+\/brief\/(opened|seen)$/.test(path)) return route.fulfill({ json: { recorded: true } });
    if (method !== "GET") {
      if (/^\/api\/agents\/\w+\/review$/.test(path)) return route.fulfill({ json: {} });
      return route.fulfill({ status: 500, json: { error: "not answered by this fixture" } });
    }
    if (path === "/api/projects/p-dev/requests") return route.fulfill({ json: { requests: state.requests, hasMore: false } });
    if (path === "/api/projects/p-dev/front-desk") return route.fulfill({ json: { version: 1, agentId: "l", effectiveAgentId: "l" } });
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

/** What the frames say of a leave: it played (frames between whole and gone), or went at once. */
function leaveOf(frames) {
  const shown = frames.filter((f) => !f.gone && f.h !== undefined);
  const fading = shown.filter((f) => f.o < 0.99);
  const end = frames.at(-1);
  const between = fading.filter((f) => f.o > 0.01 && f.h > 0.5);
  return {
    gone: !!end.gone, frames: frames.length, fadingFrames: fading.length, betweenFrames: between.length,
    started: fading[0]?.t ?? null, lasted: fading.length ? end.t - fading[0].t : 0,
    inert: fading.length ? fading.every((f) => f.inert) : null,
    saidAnswered: fading.length ? fading.every((f) => f.answered) : null,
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
  const shot = async (name, locator = null) => {
    const file = `${run.name}-${name}.png`;
    if (locator) await locator.screenshot({ path: join(output, file) });
    else await page.screenshot({ path: join(output, file) });
    result.shots.push(file);
  };
  const blockIn = (group, n) => page.locator(`.project-home .request-group[data-group="${group}"] [data-request-block="${n}"]`);
  const groupCount = (group) => page.locator(`.project-home .request-group[data-group="${group}"] .request-group-title span`).first().textContent();
  const chip = () => page.locator(".project-home-head .home-chip.is-attention");
  const focused = () => page.evaluate(() => {
    const el = document.activeElement;
    return { block: el?.closest?.("[data-request-block]")?.dataset.requestBlock ?? null, title: el?.classList?.contains("request-block-title") ?? false,
      needsYou: el?.closest?.("[data-needs-you]")?.dataset.needsYou ?? null };
  });
  const frames = async () => {
    await page.waitForFunction(() => window.__frames !== null, null, { timeout: 10_000 });
    return page.evaluate(() => window.__frames);
  };
  /** The project page afresh, Core's state as it starts, its receipts `delivery`. */
  const project = async (delivery = "queued") => {
    session.state = fixture(w);
    session.replies = [];
    session.delivery = delivery;
    await page.goto("about:blank");
    await page.goto(`${ORIGIN}/#/home?w=${WS}&p=p-dev`);
    await blockIn("needs", 1).waitFor({ timeout: 15_000 });
    await blockIn("needs", 2).waitFor({ timeout: 5_000 });
  };
  /** Picks "install both" on R-1's Ask and sends it, by the keyboard on its button. */
  const answer = async (root) => {
    const ask = root.locator('[data-section-key="question"]');
    await ask.locator(".home-ask-decision fieldset label", { hasText: w.both }).click();
    const send = ask.locator(".home-ask-decision .home-ask-actions .primary-button, .home-ask-decision .clarification footer .primary-button").first();
    await send.focus();
    await page.keyboard.press("Enter");
  };
  const refresh = () => page.locator(`.project-home [aria-label="${w.refresh}"]`).click();
  try {
    // ① On the project page: R-1's last open Ask answered; its block leaves Needs you for In progress.
    await project();
    assert.match((await chip().textContent()) ?? "", /2/, "two need the user");
    assert.equal((await groupCount("needs")).trim(), "2");
    await shot("1-before");
    await page.evaluate(() => window.__track('.project-home .request-group[data-group="needs"] [data-request-block="1"]'));
    await answer(blockIn("needs", 1));
    const leave = leaveOf(await frames());
    assert.ok(leave.gone, JSON.stringify(leave));
    assert.ok(leave.betweenFrames >= 3, `it fades out over frames: ${JSON.stringify(leave)}`);
    assert.ok(leave.lasted >= 150 && leave.lasted <= 1500, `about --motion-medium: ${JSON.stringify(leave)}`);
    assert.equal(leave.inert, true, "it takes no input while it leaves");
    assert.equal(leave.saidAnswered, true, "it says Answered while it leaves");
    await blockIn("doing", 1).waitFor({ timeout: 5_000 });
    assert.equal(await blockIn("needs", 1).count(), 0);
    assert.equal((await groupCount("needs")).trim(), "1", "Needs you counts what still waits");
    assert.equal((await groupCount("doing")).trim(), "1");
    assert.match((await chip().textContent()) ?? "", /1/, "one needs the user");
    const after = await focused();
    assert.deepEqual([after.block, after.title], ["2", true], `the focus went on to the next block's title: ${JSON.stringify(after)}`);
    assert.deepEqual(session.replies.map((r) => [r.key, r.choice, r.askVersion]), [["question", "both", 1]], "asked once");
    pass("① project page: answered, R-1 says Answered as it leaves Needs you for In progress; counted once; focus on to R-2", leave);

    // ② The answer card in the block says the receipt: queued.
    const delivery = blockIn("doing", 1).locator(".home-reply-delivery");
    await delivery.waitFor({ timeout: 5_000 });
    assert.equal(await delivery.getAttribute("data-delivery"), "queued");
    assert.equal((await delivery.locator(".home-reply-delivery-state").textContent()).trim(), w.queued);
    assert.equal(await delivery.locator("button").count(), 0, "queued: nothing to do");
    assert.equal((await blockIn("doing", 1).locator('.request-look-line[data-look="ask"][data-inline] .request-look-label').textContent())?.trim(),
      w.answered, "its line in In progress says Answered, not Needs you");
    await blockIn("doing", 1).scrollIntoViewIfNeeded();
    await shot("2-in-progress-queued");
    pass("② queued: said on the answer card, nothing to do");

    // A late receipt: Core could not confirm it reached YN-7. Its conversation and Send again, the same answer once.
    session.state.question.ask.delivery = { status: "unknown", agentId: "x" };
    await refresh();
    await blockIn("doing", 1).locator('.home-reply-delivery[data-delivery="unknown"]').waitFor({ timeout: 5_000 });
    const unknown = blockIn("doing", 1).locator(".home-reply-delivery");
    assert.equal((await unknown.locator(".home-reply-delivery-state").textContent()).trim(), w.unknown);
    const buttons = (await unknown.locator("button").allTextContents()).map((s) => s.trim());
    assert.deepEqual(buttons, [w.view, w.again]);
    await unknown.scrollIntoViewIfNeeded();
    await shot("3-not-confirmed", blockIn("doing", 1));
    const before = session.replies.length;
    await unknown.locator("button", { hasText: w.again }).click();
    for (const end = Date.now() + 5_000; session.replies.length === before; ) {
      assert.ok(Date.now() < end, "the reply sent again");
      await page.waitForTimeout(20);
    }
    await page.waitForTimeout(300);
    assert.equal(session.replies.length, before + 1, "sent once");
    const again = session.replies.at(-1);
    assert.deepEqual([again.key, again.agentId, again.choice, again.askVersion], ["question", "x", "both", 1], "the same answer, to the same Agent and version");
    pass("② not confirmed: said, with View in conversation and Send again; Send again sends the same answer once", { buttons });

    session.state.question.ask.delivery = { status: "delivered", agentId: "x" };
    await refresh();
    const delivered = blockIn("doing", 1).locator('.home-reply-delivery[data-delivery="delivered"]');
    await delivered.waitFor({ timeout: 5_000 });
    assert.equal((await delivered.textContent()).trim(), w.delivered, "delivered, never done");
    assert.equal(await delivered.locator("button").count(), 0);
    await shot("4-delivered", blockIn("doing", 1));
    pass("② delivered: said quietly, nothing to do");

    // ③ R-2's task is done while its Ask is still open: still the user's, and it says its task has ended.
    const ended = blockIn("needs", 2).locator(".home-ask-task-ended");
    await ended.waitFor({ timeout: 5_000 });
    assert.match(await ended.textContent(), w.ended);
    await ended.scrollIntoViewIfNeeded();
    await shot("5-task-ended", blockIn("needs", 2));
    pass("③ an open Ask whose task ended says so, still answerable");

    // ① The still: the leave slowed tenfold so that "Answered" shows in the picture.
    await project();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Animation.enable");
    await cdp.send("Animation.setPlaybackRate", { playbackRate: 0.1 });
    await answer(blockIn("needs", 1));
    await blockIn("needs", 1).locator(".request-block-answered").waitFor({ timeout: 5_000 });
    await page.waitForTimeout(700);
    const pill = (await blockIn("needs", 1).locator(".request-block-answered").textContent())?.trim();
    assert.equal(pill, w.answered);
    await shot("6-answered-leaving-slowed");
    await cdp.send("Animation.setPlaybackRate", { playbackRate: 1 });
    await blockIn("doing", 1).waitFor({ timeout: 10_000 });
    await cdp.detach();
    pass("① a still of the leave (slowed tenfold): Answered in its place");

    // ① Reduced motion: it goes at once, the focus on as well.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await project();
    await page.evaluate(() => window.__track('.project-home .request-group[data-group="needs"] [data-request-block="1"]'));
    await answer(blockIn("needs", 1));
    const still = leaveOf(await frames());
    assert.ok(still.gone && still.fadingFrames === 0, `at once: ${JSON.stringify(still)}`);
    await blockIn("doing", 1).waitFor({ timeout: 5_000 });
    const moved = await focused();
    assert.deepEqual([moved.block, moved.title], ["2", true], `the focus on to R-2: ${JSON.stringify(moved)}`);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    pass("① reduced motion: it goes at once, the focus on to R-2", still);

    // ① Home's Needs you: the Ask answered there leaves it, what still waits counted.
    session.state = fixture(w);
    session.replies = [];
    session.delivery = "queued";
    await page.goto("about:blank");
    await page.goto(`${ORIGIN}/#/home?w=${WS}`);
    const needsCard = (key) => page.locator(`.home-needs-you [data-needs-you="ask:p-dev:${key}"]`);
    await needsCard("question").waitFor({ timeout: 15_000 });
    await needsCard("colour").waitFor({ timeout: 5_000 });
    await shot("7-home-before");
    await answer(needsCard("question"));
    for (const end = Date.now() + 8_000; (await needsCard("question").count()) > 0; ) {
      assert.ok(Date.now() < end, "the answered Ask leaves Home's Needs you");
      await page.waitForTimeout(30);
    }
    assert.equal(await needsCard("colour").count(), 1, "what still waits stays");
    assert.equal((await focused()).needsYou, "ask:p-dev:colour", "the focus went on to what still waits");
    await shot("8-home-after");
    pass("① Home: the answered Ask leaves Needs you, the focus on to what still waits");

    assert.deepEqual(session.console, [], "no console errors");
  } finally {
    await context.close();
  }
}

/** A short recording of ① on the project page at normal speed, English on a desktop. */
async function record() {
  const run = runs[0];
  const w = words[run.language];
  const dir = join(output, ".video");
  await rm(dir, { recursive: true, force: true });
  const { context, page } = await open(run, { video: dir });
  try {
    await page.goto(`${ORIGIN}/#/home?w=${WS}&p=p-dev`);
    const block = (group) => page.locator(`.project-home .request-group[data-group="${group}"] [data-request-block="1"]`);
    await block("needs").waitFor({ timeout: 15_000 });
    await page.waitForTimeout(900);
    const ask = block("needs").locator('[data-section-key="question"]');
    await ask.locator(".home-ask-decision fieldset label", { hasText: w.both }).click();
    await page.waitForTimeout(500);
    await ask.locator(".home-ask-decision .home-ask-actions .primary-button, .home-ask-decision .clarification footer .primary-button").first().click();
    await block("doing").waitFor({ timeout: 10_000 });
    await page.waitForTimeout(1200);
  } finally {
    await context.close();
  }
  const [file] = (await readdir(dir)).filter((name) => name.endsWith(".webm"));
  assert.ok(file, "the recording");
  const webm = join(output, "en-1440-answer-leaves.webm");
  await rename(join(dir, file), webm);
  await rm(dir, { recursive: true, force: true });
  report.recording = ["en-1440-answer-leaves.webm"];
  if (process.env.YUZUNO_FFMPEG) {
    const gif = join(output, "en-1440-answer-leaves.gif");
    execFileSync(process.env.YUZUNO_FFMPEG, ["-y", "-loglevel", "error", "-i", webm, "-vf", "fps=12,scale=960:-1:flags=lanczos", gif]);
    report.recording.push("en-1440-answer-leaves.gif");
  }
}
