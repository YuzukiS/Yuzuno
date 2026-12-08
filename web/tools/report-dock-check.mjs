// YN-269 (R-82) in a browser, every API answered here (no Core, no daily configuration), through the production
// build: reading a report while writing to its project, at 1440, 900 and a phone (390), English and Chinese.
//  - a report of the page's project: the dock below it is live and the only input layer; the field is hit where it
//    is drawn and takes typing; the report scrolls on its own, its last block above the dock; its text can be
//    selected; scrolling it while the field has focus keeps the focus and the draft; the field lines up with the
//    report's body; nothing of the dock is drawn over the report, during its opening motion too;
//  - the report says the request it came from; Escape in the field drops the target and leaves the report; the
//    suggestion above the field sets it again; Enter sends the follow-up to R-79, and Show lands on it;
//  - a phone's keyboard (simulated as keyboard-viewport.ts marks one): the dock rides on it, the report scrolls in
//    what is left, its bar no longer sticky; controls 44 px;
//  - another project's report: that project's composer, one form only; the whole of Home: the report's project's.
//   YUZUNO_UI_DIST=<isolated build> YUZUNO_BROWSER_OUTPUT=<dir> node tools/report-dock-check.mjs
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { engine, launchBrowser } from "./browser-engine.mjs";
import { idleJobsBudget, noCiRuns, noJobs, noLiveJobs, noReviews, unmanagedUpdates } from "./browser-fixtures.mjs";

assert.ok(process.env.YUZUNO_UI_DIST, "Use an isolated build");
const dist = resolve(process.env.YUZUNO_UI_DIST);
assert.notEqual(dist, resolve("dist"));
assert.ok(process.env.YUZUNO_BROWSER_OUTPUT, "Give an output directory");
const output = resolve(process.env.YUZUNO_BROWSER_OUTPUT);
await mkdir(output, { recursive: true });
const report = { task: "YN-269", engine, runs: [], posts: [], unexpected: [], errors: [] };
const HOST = "localhost:47398";
const at = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();

const base = {
  harness: "codex", model: "gpt-6", color: "sage", createdAt: "", updatedAt: "", unreadCount: 0, pendingCount: 0,
  lastSeq: 40, reviewedSeq: 40, goal: "", connectionState: "connected", status: "idle", cwd: "/w/atlas", projectId: "p-dev",
};
// Synthetic names and words.
const agents = [{ ...base, id: "l", name: "lead-1", kind: "lead" }, { ...base, id: "m", name: "lead-2", kind: "lead", projectId: "p-two" }];
const projects = [
  { id: "p-dev", name: "Atlas dev", defaultDirs: {}, createdAt: "", updatedAt: "" },
  { id: "p-two", name: "Beta ops", defaultDirs: {}, createdAt: "", updatedAt: "" },
];
const lead = { agentId: "l", name: "lead-1", state: "active" };
const node = (type, props, children) => (children ? { type, props, children } : { type, props });
const paragraphs = Array.from({ length: 18 }, (_, i) => `第 ${i + 1} 段：独立性检查的观察与结论，用于确认报告可以滚动、选中和复制。`).join("\n\n");
const reportBody = {
  root: "body",
  elements: {
    body: node("BriefBody", { summary: { lead: "lead" } }, ["lead", "notes", "table"]),
    lead: node("Markdown", { text: "R-79 的独立性检查已完成：结论与证据如下。" }),
    notes: node("Markdown", { text: paragraphs }),
    table: node("Table", { id: "t", title: "检查结果", columns: [{ key: "k", label: "项" }, { key: "v", label: "结果" }],
      rows: Array.from({ length: 12 }, (_, i) => ({ id: `r${i}`, cells: { k: `检查项 ${i + 1}`, v: i % 3 ? "通过" : "需复核" } })) }),
  },
};
const executor = { agentId: "x", name: "YN-266 · 独立检查", kind: "executor", state: "released" };
// The screenshot's case: R-79's task ended, its report archived and no longer maintained.
const archived = {
  id: 266, key: "yn-266", kind: "report", title: "R-79 独立性检查", version: 4, owner: { agentId: "x", name: executor.name, state: "released" },
  updatedAt: at(90), updatedTurnId: "t1", body: reportBody, attachments: [], refs: {}, seen: null, history: true, historyReason: "archived",
  card: { task: { id: "YN-266", title: "独立性检查", status: "done", archived: false }, responsible: executor,
    handoffs: { requests: [{ n: 79, title: "你觉得独立吗", at: at(200), merged: false, messageId: "m79" }], events: [] } },
};
const other = { ...archived, id: 300, key: "beta-note", title: "Beta 运行报告", version: 2, history: false, historyReason: undefined, card: undefined,
  owner: { agentId: "m", name: "lead-2", state: "active" } };
const steady = { id: 401, key: "steady", kind: "status", title: "项目状态", version: 1, owner: lead, updatedAt: at(30), updatedTurnId: "t1",
  body: { root: "b", elements: { b: node("BriefBody", {}, ["a"]), a: node("Markdown", { text: "一切正常。" }) } }, attachments: [], refs: {},
  seen: null, history: false, status: { asOf: at(20), validFor: 86_400, stale: false } };
// A14 (YN-269): a report the user read at version 3, live at 5 since; an earlier follow-up to R-79 was written beside v3.
const notes = { id: 279, key: "r79-notes", kind: "report", title: "R-79 设计笔记", version: 5, owner: lead, updatedAt: at(40), updatedTurnId: "t1",
  body: steady.body, attachments: [], refs: {}, seen: null, history: false };
const notesV3 = { ...notes, title: "R-79 设计笔记（初稿）", version: 3, updatedAt: at(150), history: true, historyReason: "seen" };
const earlier = { n: 1, text: "第三版里的第二条呢？", textBlocks: null, images: [], files: [], at: at(140), messageId: "m79-1",
  deliveredTo: [{ agentId: "l", delivery: "accepted" }], about: { sectionId: 279, key: "r79-notes", version: 3, title: notesV3.title } };
const panel = (id, name, editors, sections, history) => ({
  project: { id, name }, agents: { working: 0, idle: 1, waiting: 0, error: 0, offline: 0, total: 1 },
  contentEditors: { version: 1, editorAgentIds: editors }, errors: [], pending: [], jobs: [], unseen: 0, missing: [],
  brief: { version: 9, history, sections },
});
const home = () => ({
  generatedAt: at(0), order: ["p-dev", "p-two"], needsYou: [],
  projects: [panel("p-dev", "Atlas dev", ["l"], [steady, notes], [archived, notesV3]), panel("p-two", "Beta ops", ["m"], [other], [])],
});
const desk = { agentId: "l", name: "lead-1" };
const requestRow = (n, title, replies = []) => ({
  id: `r${n}`, n, text: `第 ${n} 个需求的原话`, textBlocks: null, title, createdAt: at(200 - n), frontAgentId: "l", messageId: `m${n}`,
  delivery: "accepted", replies, notes: [{ note: "收到。", by: desk, at: at(199 - n) }], routes: [], cards: [], state: "doing",
  progress: { cards: 0, ended: 0 }, lines: [],
});
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" };
const DRAFTS = "yuzuno.project-talk-drafts.v1";
const SLOT = JSON.stringify(["ws-dock", "p-dev", "request"]);
const KEYBOARD = 336;
const reportHash = (projectId, key, version, sectionId) => `#/report?w=ws-dock&p=${projectId}&k=${key}&v=${version}&s=${sectionId}`;

const browser = await launchBrowser();
const runs = [
  { name: "en-1440", viewport: { width: 1440, height: 900 }, language: "en", motion: true },
  { name: "zh-1440", viewport: { width: 1440, height: 900 }, language: "zh-Hans" },
  { name: "en-900", viewport: { width: 900, height: 900 }, language: "en" },
  { name: "zh-900", viewport: { width: 900, height: 900 }, language: "zh-Hans" },
  { name: "en-390", viewport: { width: 390, height: 844 }, language: "en", phone: true },
  { name: "zh-390", viewport: { width: 390, height: 844 }, language: "zh-Hans", phone: true },
];
try {
  for (const run of runs) await check(run);
} finally {
  await browser.close();
  await writeFile(join(output, "report-dock-check.json"), `${JSON.stringify(report, null, 2)}\n`);
}
assert.deepEqual(report.unexpected, [], "nothing was asked of another host");
assert.deepEqual(report.errors, [], "no page errors");
// One follow-up a run; besides, only Home's record of a live report shown whole (YN-86 markOpened), never a Seen mark.
const followUps = report.posts.filter((post) => post.path === "/api/projects/p-dev/requests/79/replies");
assert.equal(followUps.length, report.runs.length, `one follow-up a run: ${JSON.stringify(report.posts)}`);
assert.ok(report.posts.every((post) => followUps.includes(post) || /^\/api\/projects\/[^/]+\/brief\/opened$/.test(post.path)),
  `only the follow-ups and opened records: ${JSON.stringify(report.posts)}`);
console.log(`report-dock-check (${engine}): ${report.runs.length} runs, ${report.runs.reduce((n, run) => n + run.checks.length, 0)} checks`);

async function check(run) {
  const result = { run: run.name, checks: [], shots: [] };
  report.runs.push(result);
  const pass = (name, extra = {}) => {
    result.checks.push({ name, ...extra });
    console.log(`PASS [${engine} ${run.name}] ${name}`);
  };
  const context = await browser.newContext({
    viewport: run.viewport,
    locale: run.language === "en" ? "en-US" : "zh-CN",
    timezoneId: "UTC",
    reducedMotion: run.motion ? "no-preference" : "reduce",
    ...(run.phone ? { isMobile: engine === "chromium", hasTouch: true } : {}),
  });
  let replies = [earlier];
  await context.addInitScript(([language, key, slot]) => {
    if (window !== window.top) return;
    window.EventSource = class { close() {} };
    localStorage.setItem("yuzuno.language", JSON.stringify({ language }));
    if (!sessionStorage.getItem("seeded")) {
      sessionStorage.setItem("seeded", "1");
      localStorage.setItem(key, JSON.stringify({ [slot]: { text: "你觉得独立", quote: 79, at: new Date().toISOString() } }));
    }
  }, [run.language, DRAFTS, SLOT]);
  await context.route("**/*", async (route) => {
    const request = route.request(), url = new URL(request.url()), method = request.method(), path = url.pathname;
    if (url.host !== HOST) {
      report.unexpected.push(request.url());
      return route.abort();
    }
    if (path === "/api/workspace") return route.fulfill({ json: { workspace: { id: "ws-dock" }, agents, projects, runtime: { connected: true }, defaultCwd: "/w" } });
    if (path === "/api/home") return route.fulfill({ json: home() });
    if (path === "/api/projects/p-dev/front-desk") return route.fulfill({ json: { version: 1, agentId: null, effectiveAgentId: "l" } });
    if (path === "/api/projects/p-two/front-desk") return route.fulfill({ json: { version: 1, agentId: null, effectiveAgentId: "m" } });
    if (path === "/api/projects/p-dev/requests" && method === "GET")
      return route.fulfill({ json: { requests: [requestRow(79, "你觉得独立吗", replies), requestRow(77, "分页")], hasMore: false, followUpAbout: true } });
    if (path === "/api/projects/p-two/requests" && method === "GET") return route.fulfill({ json: { requests: [], hasMore: false } });
    if (path === "/api/collaboration/github_repositories") return route.fulfill({ json: { repositories: [], links: [] } });
    if (method !== "GET") {
      if (/^\/api\/agents\/\w\/review$/.test(path)) return route.fulfill({ json: { ok: true } });
      report.posts.push({ run: run.name, method, path, body: request.postDataJSON?.() ?? null });
      if (path === "/api/projects/p-dev/requests/79/replies") {
        const body = request.postDataJSON();
        // As Core keeps it (YN-269): the version named, with that version's key and title.
        const about = body.about ? { ...body.about, key: "yn-266", title: archived.title } : null;
        replies = [earlier, { n: 2, text: body.text, textBlocks: null, images: [], files: [], at: at(0), messageId: body.clientMessageId, deliveredTo: [], about }];
        return route.fulfill({ json: { reply: { n: 2 }, receipts: [] } });
      }
      return route.fulfill({ status: 500, json: { error: "not answered by this fixture" } });
    }
    const detail = path.match(/^\/api\/agents\/(\w+)$/);
    if (detail) return route.fulfill({ json: { agent: agents.find((agent) => agent.id === detail[1]), pending: [], messageReceipts: [], artifacts: [], turns: [] } });
    const json = {
      "/api/machines": { machines: [] }, "/api/updates": unmanagedUpdates, "/api/jobs/budget": idleJobsBudget,
      "/api/jobs": noJobs, "/api/jobs/live": noLiveJobs, "/api/ci": noCiRuns, "/api/ci/live": noCiRuns, "/api/reviews": noReviews,
      "/api/machine-load": { at: at(0), cpu: { cores: 16, totalPct: 10, jobsPct: 4, agentsPct: null, otherPct: null },
        memory: { totalMiB: 65536, usedMiB: 16000, availableMiB: 49536, jobsMiB: 2048, agentsMiB: null }, gpus: null, jobs: [] },
      "/api/machine-live": { machines: [] },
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
  const shot = async (page, name, locator) => {
    // Its own names: project-dock-check writes to the same folder, a keyboard shot of its own too.
    const file = `report-dock-${engine}-${run.name}-${name}.png`;
    await (locator ?? page).screenshot({ path: join(output, file) });
    result.shots.push(file);
  };
  const page = await context.newPage();
  page.on("pageerror", (error) => report.errors.push(`${run.name}: ${error.message}`));
  const draft = () => page.evaluate(([key, slot]) => JSON.parse(localStorage.getItem(key) ?? "{}")[slot] ?? null, [DRAFTS, SLOT]);
  const field = () => page.locator(".home-dock [data-composer-input]").first();
  try {
    await page.goto(`http://${HOST}/#/home?w=ws-dock&p=p-dev`);
    await page.locator('[data-project-home="p-dev"]').waitFor({ timeout: 15_000 });
    await page.locator('[data-request-block="79"]').waitFor({ state: "attached", timeout: 15_000 });
    await page.locator(".home-dock .project-talk-quoting").waitFor({ timeout: 15_000 });

    // Open the report over the page; under motion, sample what is hit in the dock while it comes in (A16).
    const sampled = await page.evaluate(async (hash) => {
      location.hash = hash;
      const hits = [];
      const started = performance.now();
      while (performance.now() - started < 400) {
        await new Promise((done) => requestAnimationFrame(done));
        const report = document.querySelector(".home-report");
        const input = document.querySelector(".home-dock [data-composer-input]");
        if (!report || !input) continue;
        const box = input.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        hits.push({ t: Math.round(performance.now() - started), inField: !!hit && input.contains(hit), inReport: !!hit?.closest(".home-report") });
      }
      return hits;
    }, reportHash("p-dev", "yn-266", 4, 266));
    await page.locator(".home-report .report-head h1").waitFor({ timeout: 10_000 });
    assert.ok(sampled.length > 0 && sampled.every((hit) => hit.inField && !hit.inReport), `the field is hit where it is drawn, all along: ${JSON.stringify(sampled)}`);
    pass("opening: the field is hit where it is drawn, never the report", { frames: sampled.length });

    // One live input layer below the report; the report says where it came from (A1, A16).
    const layout = await page.evaluate(() => {
      const box = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
      const stage = document.querySelector(".home-stage");
      const reportEl = document.querySelector(".home-report");
      const dock = document.querySelector(".home-dock");
      const form = dock.querySelector(".project-dock-form");
      const main = reportEl.querySelector(".report-main");
      const rail = reportEl.querySelector(".report-rail");
      // Every point of the dock hits the dock; every point of the report's lowest band hits the report.
      const d = box(dock), r = box(reportEl);
      const grid = (b, inset) => Array.from({ length: 5 }, (_, i) => Array.from({ length: 3 }, (_, j) => [b.left + inset + (i * (b.width - 2 * inset)) / 4, b.top + inset + (j * (b.height - 2 * inset)) / 2])).flat();
      const dockHits = grid(d, 4).map(([x, y]) => document.elementFromPoint(x, y)).map((el) => !!el?.closest(".home-dock"));
      const reportHits = grid({ ...r, top: r.bottom - 60, height: 56 }, 4).map(([x, y]) => document.elementFromPoint(x, y)).map((el) => !!el?.closest(".home-report"));
      return {
        live: stage.hasAttribute("data-dock-live"), inert: dock.hasAttribute("inert"), forms: document.querySelectorAll(".project-dock-form").length,
        order: [...stage.children].map((el) => el.className.split(" ")[0]), report: r, dock: d, form: box(form), main: box(main),
        railMax: rail ? getComputedStyle(rail).maxHeight : null, railPosition: rail ? getComputedStyle(rail).position : null, reportClient: reportEl.clientHeight,
        dockHits, reportHits, source: reportEl.querySelector(".report-source")?.innerText ?? "", chip: form.querySelector(".project-talk-quoting")?.innerText ?? "",
        zIndex: getComputedStyle(reportEl).zIndex, position: getComputedStyle(reportEl).position,
      };
    });
    assert.ok(layout.live && !layout.inert && layout.forms === 1, `one live composer: ${JSON.stringify(layout)}`);
    assert.deepEqual(layout.order, ["home-view", "home-report", "home-dock"]);
    assert.ok(Math.abs(layout.report.bottom - layout.dock.top) <= 1, `the report ends where the dock begins: ${JSON.stringify(layout)}`);
    assert.ok(layout.dockHits.every(Boolean) && layout.reportHits.every(Boolean), `each area hits only itself: ${JSON.stringify(layout)}`);
    assert.deepEqual([layout.position, layout.zIndex], ["relative", "1"], "the report is a layer of its own");
    assert.match(layout.source, /R-79/);
    assert.match(layout.chip, /R-79/);
    // Lined up with the body where the report is wider than 720 px (its own width: the sidebar takes some); at most
    // that, the dock keeps its own margins, the same on both sides (R-82 §2.1).
    if (layout.report.width > 720) {
      assert.ok(Math.abs(layout.form.left - layout.main.left) <= 2, `the field starts where the body does: ${JSON.stringify(layout)}`);
      assert.ok(layout.form.width <= layout.main.width + 2, `and is no wider than it: ${JSON.stringify(layout)}`);
    } else {
      const sides = [layout.form.left - layout.dock.left, layout.dock.right - layout.form.right];
      assert.ok(Math.abs(sides[0] - sides[1]) <= 2 && sides[0] >= 8, `the dock's own margins: ${JSON.stringify(layout)}`);
    }
    if (layout.railPosition === "sticky")
      assert.ok(Math.abs(parseFloat(layout.railMax) - (layout.reportClient - 120)) <= 1, `the rail follows the report's height: ${JSON.stringify(layout)}`);
    await shot(page, "report-with-dock");
    pass("one live input layer below the report, lined up with its body; each area hits only itself", { form: layout.form, main: layout.main, railMax: layout.railMax });

    // Typing in the field, then reading on: scrolled to its end, the last block is above the dock; text selects.
    await field().click();
    await page.keyboard.press("End");
    await page.keyboard.type("，再看");
    await page.waitForFunction(([key, slot]) => JSON.parse(localStorage.getItem(key) ?? "{}")[slot]?.text === "你觉得独立，再看", [DRAFTS, SLOT], { timeout: 5000 });
    const reportBox = await page.locator(".home-report").boundingBox();
    await page.mouse.move(reportBox.x + reportBox.width / 2, reportBox.y + reportBox.height / 2);
    for (let i = 0; i < 30; i++) await page.mouse.wheel(0, 600);
    await page.waitForTimeout(250);
    const read = await page.evaluate(() => {
      const reportEl = document.querySelector(".home-report");
      const blocks = [...reportEl.querySelectorAll(".report-main > *, .report-rail > *")].filter((el) => el.getBoundingClientRect().height > 0);
      const last = blocks.reduce((a, b) => (b.getBoundingClientRect().bottom > a.getBoundingClientRect().bottom ? b : a));
      const input = document.querySelector(".home-dock [data-composer-input]");
      return { scrolled: reportEl.scrollTop, atEnd: reportEl.scrollHeight - reportEl.scrollTop - reportEl.clientHeight, last: last.getBoundingClientRect().bottom,
        dockTop: document.querySelector(".home-dock").getBoundingClientRect().top, focused: !!input && input.contains(document.activeElement) };
    });
    assert.ok(read.scrolled > 0 && read.atEnd <= 2, `the report scrolls to its end on its own: ${JSON.stringify(read)}`);
    assert.ok(read.last <= read.dockTop + 0.5, `its last block is above the dock: ${JSON.stringify(read)}`);
    assert.ok(read.focused, `scrolling the report kept the field's focus: ${JSON.stringify(read)}`);
    assert.equal((await draft()).text, "你觉得独立，再看", "and the draft");
    await shot(page, "report-end");
    pass("the report scrolls on its own to its last block above the dock; the field keeps focus and draft", read);
    if (!run.phone) {
      const target = page.locator(".home-report .report-block p").nth(2);
      await target.scrollIntoViewIfNeeded();
      const para = await target.boundingBox();
      await page.mouse.move(para.x + 4, para.y + para.height / 2);
      await page.mouse.down();
      await page.mouse.move(para.x + Math.min(para.width - 4, 260), para.y + para.height / 2, { steps: 8 });
      await page.mouse.up();
      const selected = await page.evaluate(() => getSelection()?.toString() ?? "");
      assert.ok(selected.length >= 5, `the report's text selects: ${JSON.stringify(selected)}`);
      assert.equal((await draft()).quote, 79, "selecting changed no draft");
      pass("the report's text can be selected", { selected: selected.length });
    }

    // Escape in the field drops the target only; the suggestion above sets it again (A8, A2).
    await field().click();
    await page.keyboard.press("Escape");
    await page.locator(".home-dock .project-talk-suggest [data-suggest='79']").waitFor({ timeout: 5000 });
    assert.ok(await page.locator(".home-report").isVisible(), "Escape in the field leaves the report open");
    assert.equal((await draft()).quote, undefined);
    await page.locator(".home-dock .project-talk-suggest [data-suggest='79']").click();
    await page.locator(".home-dock .project-talk-quoting").waitFor({ timeout: 5000 });
    assert.equal((await draft()).quote, 79);
    // The composer takes the focus in the frame after the tag is drawn (ProjectTalk's requestAnimationFrame).
    const focusedAfter = await page
      .waitForFunction(() => document.querySelector(".home-dock [data-composer-input]")?.contains(document.activeElement), null, { timeout: 2000 })
      .then(() => true, () => false);
    assert.ok(focusedAfter, "the field has the focus again");
    pass("Escape drops only the target; the suggestion sets it again, the focus in the field");

    // A phone's keyboard: the dock rides on it, the report scrolls in what is left, its bar not sticky (A11).
    if (run.phone) {
      await page.evaluate((keyboard) => {
        document.documentElement.style.setProperty("--visual-height", `${innerHeight - keyboard}px`);
        document.documentElement.setAttribute("data-keyboard", "");
      }, KEYBOARD);
      await page.waitForTimeout(500);
      const up = await page.evaluate(() => {
        const reportEl = document.querySelector(".home-report");
        const dock = document.querySelector(".home-dock").getBoundingClientRect();
        const send = document.querySelector(".home-dock .project-talk-send").getBoundingClientRect();
        return { dockBottom: dock.bottom, reportBottom: reportEl.getBoundingClientRect().bottom, dockTop: dock.top, bar: getComputedStyle(reportEl.querySelector(".report-bar")).position,
          scrolls: reportEl.scrollHeight > reportEl.clientHeight, client: reportEl.clientHeight, send: send.height };
      });
      assert.ok(Math.abs(up.dockBottom - (run.viewport.height - KEYBOARD)) <= 1, `the dock rides on the keyboard: ${JSON.stringify(up)}`);
      assert.ok(Math.abs(up.reportBottom - up.dockTop) <= 1 && up.scrolls && up.client > 100, `the report scrolls in what is left: ${JSON.stringify(up)}`);
      assert.equal(up.bar, "static", "the bar scrolls away with the keyboard up");
      assert.ok(Math.abs(up.send - 44) <= 1, "Send is 44 px");
      await shot(page, "keyboard");
      pass("with a keyboard: the dock on it, the report scrolls above, its bar not sticky", up);
      await page.evaluate(() => {
        document.documentElement.style.removeProperty("--visual-height");
        document.documentElement.removeAttribute("data-keyboard");
      });
      await page.waitForTimeout(200);
      assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector(".home-report .report-bar")).position), "sticky");
    }

    // Enter (Send, on a phone) sends the follow-up to R-79, naming the version on the screen; Show lands on it (A1, A13, A14, A17).
    if (!run.phone) {
      const said = await page.locator(".home-dock .project-talk-hint [data-about-hint]").innerText();
      assert.match(said, run.language === "en" ? /reading version 4/ : /第 4 版/, "the hint says the version goes");
    }
    // On a phone Return writes a new line (device-preferences.ts returnKey): Send is tapped there.
    if (run.phone) await page.locator(".home-dock .project-talk-send").tap();
    else {
      await field().click();
      await page.keyboard.press("Enter");
    }
    const notice = page.locator(".home-dock .project-talk-notice");
    // The notice says "Sending…" first, then where it went.
    await page.waitForFunction(() => /R-79/.test(document.querySelector(".home-dock .project-talk-notice")?.textContent ?? ""), null, { timeout: 5000 });
    const sent = report.posts.filter((post) => post.run === run.name);
    assert.equal(sent.length, 1, "one follow-up sent");
    assert.equal(sent[0].body.text, "你觉得独立，再看");
    assert.deepEqual(sent[0].body.about, { sectionId: 266, version: 4 }, "the version on the screen");
    await shot(page, "sent");
    await notice.locator(".talk-link").click();
    await page.locator(".home-report").waitFor({ state: "detached", timeout: 5000 });
    const landed = page.locator('[data-request-block="79"] .request-thread li[data-reply="2"]');
    await landed.waitFor({ timeout: 5000 });
    await page.waitForFunction(() => document.activeElement?.matches?.('[data-request-block="79"] .request-thread li[data-reply="2"]'), null, { timeout: 5000 });
    await shot(page, "landed");
    pass("sent to R-79; Show closes the report and lands on that follow-up", { body: sent[0].body.text });

    // Under each follow-up, the version it was written beside; v3 opens as it was, saying v5 is current (A14).
    const thread = page.locator('[data-request-block="79"] .request-thread');
    const v4 = await thread.locator('li[data-reply="2"] .request-thread-about').innerText();
    assert.match(v4, run.language === "en" ? /“R-79 独立性检查” v4/ : /读「R-79 独立性检查」第 4 版时写/);
    await thread.locator('li[data-reply="1"] .request-thread-about').click();
    await page.locator(".home-report .report-head h1").waitFor({ timeout: 10_000 });
    const opened = await page.evaluate(() => ({ hash: location.hash, title: document.querySelector(".home-report .report-head h1")?.textContent ?? "",
      notice: document.querySelector(".home-report .report-notice")?.textContent ?? "" }));
    assert.ok(opened.hash.includes("k=r79-notes") && opened.hash.includes("v=3") && opened.hash.includes("s=279"), `version 3: ${JSON.stringify(opened)}`);
    assert.equal(opened.title, "R-79 设计笔记（初稿）");
    assert.match(opened.notice, run.language === "en" ? /Version 5 is current/ : /当前是第 5 版/, "a newer version is said");
    await shot(page, "about-v3");
    await page.locator(".home-report .report-back").click();
    await page.locator(".home-report").waitFor({ state: "detached", timeout: 5000 });
    pass("each follow-up names its report version; an older one opens as it was, the newer said", { v4, opened });

    // Another project's report: that project's composer, one form only (A15).
    await page.evaluate((hash) => (location.hash = hash), reportHash("p-two", "beta-note", 2, 300));
    await page.locator(".home-report .report-head h1").waitFor({ timeout: 10_000 });
    await page.waitForTimeout(300);
    const otherProject = await page.evaluate(() => ({
      forms: document.querySelectorAll(".project-dock-form").length, live: document.querySelector(".home-stage").hasAttribute("data-dock-live"),
      placeholder: document.querySelector(".home-dock .cm-placeholder")?.textContent ?? "",
    }));
    assert.ok(otherProject.forms === 1 && otherProject.live && /Beta ops/.test(otherProject.placeholder), `Beta ops's composer: ${JSON.stringify(otherProject)}`);
    await shot(page, "other-project");
    pass("another project's report has that project's composer, one form only", otherProject);
    await page.locator(".home-report .report-back").click();
    await page.locator(".home-report").waitFor({ state: "detached", timeout: 5000 });

    // The whole of Home: the report's project's composer below it; gone with it.
    await page.goto(`http://${HOST}/#/home?w=ws-dock`);
    await page.locator(".home-layout").waitFor({ timeout: 15_000 });
    assert.equal(await page.locator(".home-dock").count(), 0, "no dock on the whole of Home");
    await page.evaluate((hash) => (location.hash = hash), reportHash("p-dev", "yn-266", 4, 266));
    await page.locator(".home-dock .project-dock-form").waitFor({ timeout: 10_000 });
    const whole = await page.evaluate(() => ({ placeholder: document.querySelector(".home-dock .cm-placeholder")?.textContent ?? "",
      text: document.querySelector(".home-dock .cm-content")?.textContent ?? "", forms: document.querySelectorAll(".project-dock-form").length }));
    assert.equal(whole.forms, 1);
    assert.ok(/Atlas dev/.test(whole.placeholder) || whole.text === "", `Atlas dev's composer: ${JSON.stringify(whole)}`);
    await shot(page, "whole-home");
    await page.locator(".home-report .report-back").click();
    await page.locator(".home-report").waitFor({ state: "detached", timeout: 5000 });
    assert.equal(await page.locator(".home-dock").count(), 0, "the dock went with the report");
    pass("the whole of Home: the report's project's composer below it, gone with it", whole);
  } catch (error) {
    await page.screenshot({ path: join(output, `report-dock-${engine}-${run.name}-failed.png`) }).catch(() => {});
    throw error;
  } finally {
    await page.close();
    await context.close();
  }
}
